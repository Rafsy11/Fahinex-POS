'use client';

import React, { Suspense, useState, useCallback, useRef, useEffect } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Eye, EyeOff, AlertCircle, ArrowLeft } from 'lucide-react';
import { ResetPasswordSkeleton } from '@/components/auth/AuthSkeletons';

const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 64;
const PASSWORD_COMPLEXITY_PATTERN = /^(?=.*[A-Za-z])(?=.*\d).+$/;
const SHAKE_DURATION_MS = 450;
const LIVE_ANNOUNCE_DELAY_MS = 450;
const DEFAULT_LOCKOUT_SECONDS = 60;
const LOCKOUT_TICK_MS = 1000;
const REISSUE_TOKEN_ERROR_CODES = new Set([
  'invalid_reset_token',
  'reset_token_used',
  'reset_token_expired',
]);

function getResetErrorFallback(status: number): string {
  if (status >= 500) return 'Terjadi kesalahan pada server. Coba beberapa saat lagi.';
  if (status === 429) {
    return 'Terlalu banyak percobaan reset password. Tunggu beberapa saat lalu coba lagi.';
  }
  if (status === 403) return 'Akun Anda dinonaktifkan. Hubungi pemilik atau admin toko.';
  if (status === 400) return 'Tautan reset tidak valid atau sudah kedaluwarsa.';
  return 'Gagal memperbarui password. Silakan coba kembali.';
}

function getPasswordError(value: string): string {
  if (!value) return 'Password baru wajib diisi.';
  if (value.length < MIN_PASSWORD_LENGTH) {
    return `Password baru minimal ${MIN_PASSWORD_LENGTH} karakter.`;
  }
  if (!PASSWORD_COMPLEXITY_PATTERN.test(value)) {
    return 'Gunakan kombinasi minimal 1 huruf dan 1 angka.';
  }
  return '';
}

function ResetPasswordFormInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const token = (searchParams.get('token') ?? '').trim();

  const passwordRef = useRef<HTMLInputElement>(null);
  const announceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [newPassword, setNewPassword] = useState('');
  const [showPwd, setShowPwd] = useState(false);
  const [capsLockOn, setCapsLockOn] = useState(false);
  const [loading, setLoading] = useState(false);
  const [serverError, setServerError] = useState('');
  const [errorCode, setErrorCode] = useState('');
  const [lockoutSeconds, setLockoutSeconds] = useState(0);
  const [lockoutTotal, setLockoutTotal] = useState(0);
  const [shake, setShake] = useState(false);
  const [touched, setTouched] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [liveAnnouncement, setLiveAnnouncement] = useState('');

  const passwordError = touched || submitted ? getPasswordError(newPassword) : '';

  const announcePolite = useCallback((message: string) => {
    if (announceTimerRef.current) clearTimeout(announceTimerRef.current);
    setLiveAnnouncement('');
    if (!message) return;
    announceTimerRef.current = setTimeout(() => {
      setLiveAnnouncement(message);
    }, LIVE_ANNOUNCE_DELAY_MS);
  }, []);

  useEffect(() => {
    if (token && window.matchMedia('(pointer: fine)').matches) {
      passwordRef.current?.focus();
    }
    return () => {
      if (announceTimerRef.current) clearTimeout(announceTimerRef.current);
    };
  }, [token]);

  useEffect(() => {
    if (lockoutSeconds <= 0) return;
    const timer = setInterval(() => {
      setLockoutSeconds(prev => {
        if (prev <= 1) {
          setServerError('');
          setLockoutTotal(0);
          return 0;
        }
        return prev - 1;
      });
    }, LOCKOUT_TICK_MS);
    return () => clearInterval(timer);
  }, [lockoutSeconds]);

  const triggerShake = useCallback(() => {
    setShake(false);
    requestAnimationFrame(() => {
      setShake(true);
      setTimeout(() => setShake(false), SHAKE_DURATION_MS);
    });
  }, []);

  const handleKeyState = useCallback((e: React.KeyboardEvent<HTMLInputElement>) => {
    if (typeof e.getModifierState === 'function') {
      setCapsLockOn(e.getModifierState('CapsLock'));
    }
  }, []);

  const handleBlur = useCallback(() => {
    setCapsLockOn(false);
    if (!newPassword && !submitted) return;
    setTouched(true);
    const err = getPasswordError(newPassword);
    if (err) announcePolite(`Password baru: ${err}`);
  }, [newPassword, submitted, announcePolite]);

  const handleSubmit = useCallback(
    async (e: React.FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      if (loading || !token || lockoutSeconds > 0) return;

      setSubmitted(true);
      setTouched(true);
      setServerError('');
      setErrorCode('');

      const nextErr = getPasswordError(newPassword);
      if (nextErr) {
        passwordRef.current?.focus();
        triggerShake();
        return;
      }

      setLoading(true);
      try {
        const res = await fetch('/api/auth/reset-password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token, newPassword }),
        });

        let data: { ok?: boolean; error?: { code?: string; message?: string } | string } = {};
        try {
          data = await res.json();
        } catch {
          // Non-JSON response handled below
        }

        if (!res.ok) {
          const retryAfter = res.headers.get('Retry-After');
          if (res.status === 429) {
            const parsed = retryAfter ? parseInt(retryAfter, 10) : NaN;
            const lockout = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_LOCKOUT_SECONDS;
            setLockoutSeconds(lockout);
            setLockoutTotal(lockout);
          }

          const nextCode = typeof data.error === 'object' ? (data.error?.code ?? '') : '';
          const message =
            typeof data.error === 'string'
              ? data.error
              : data.error?.message || getResetErrorFallback(res.status);
          setErrorCode(nextCode);
          setServerError(message);
          triggerShake();
          return;
        }

        router.push('/login?reset=1');
        router.refresh();
      } catch {
        setServerError('Koneksi ke server terputus. Periksa jaringan.');
        triggerShake();
      } finally {
        setLoading(false);
      }
    },
    [token, newPassword, loading, lockoutSeconds, router, triggerShake]
  );

  const lockoutProgressPct =
    lockoutTotal > 0 ? Math.max(0, Math.min(100, Math.round((lockoutSeconds / lockoutTotal) * 100))) : 0;
  const shouldOfferReissue = Boolean(errorCode && REISSUE_TOKEN_ERROR_CODES.has(errorCode));

  const describedBy = [
    'reset-password-hint',
    capsLockOn ? 'reset-caps-lock-hint' : '',
    passwordError ? 'reset-password-error' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <>
      <div className="login-form-stage auth-form-stage--login">
        <div className={`login-form-inner ${shake ? 'login-shake' : ''}`}>
          <h1
            id="reset-password-heading"
            className="login-heading-fluid font-heading font-bold text-on-surface"
          >
            Buat password baru
          </h1>
          <p className="text-sm sm:text-base text-on-surface-variant mt-2.5">
            Masukkan password baru untuk mengamankan akun Fahinex POS Anda.
          </p>

          {!token ? (
            <div className="login-form-stack">
              <div
                role="alert"
                className="flex items-start gap-2 rounded-lg px-3.5 py-3 text-sm bg-error-container text-on-error-container border border-error/25"
              >
                <AlertCircle size={16} className="shrink-0 mt-0.5" aria-hidden="true" />
                <span>
                  Tautan reset tidak lengkap atau tidak ditemukan. Silakan minta tautan reset baru.
                </span>
              </div>

              <Link
                href="/forgot-password"
                className="w-full h-12 bg-primary hover:bg-primary-hover text-on-primary font-semibold text-sm sm:text-base rounded-lg px-4 flex items-center justify-center transition-colors"
              >
                Minta Tautan Reset Baru
              </Link>

              <p className="text-center text-sm text-on-surface-variant">
                <Link
                  href="/login"
                  prefetch={true}
                  className="inline-flex items-center gap-1.5 min-h-[max(2rem,var(--target-size))] px-2 rounded-md font-medium text-primary dark:text-signal-teal hover:underline underline-offset-4"
                >
                  <ArrowLeft size={15} aria-hidden="true" />
                  <span>Kembali ke halaman masuk</span>
                </Link>
              </p>
            </div>
          ) : (
            <form
              onSubmit={handleSubmit}
              noValidate
              aria-labelledby="reset-password-heading"
              className="login-form-stack"
            >
              <div className="flex flex-col gap-2">
                <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
                  <label
                    htmlFor="reset-new-password"
                    className="text-sm font-medium text-on-surface"
                  >
                    Password baru
                  </label>
                  <span id="reset-password-hint" className="text-xs text-on-surface-variant">
                    Min. 8 karakter (huruf &amp; angka)
                  </span>
                </div>

                {capsLockOn && (
                  <span id="reset-caps-lock-hint" className="font-mono text-xs text-warning">
                    CAPS LOCK AKTIF
                  </span>
                )}

                <div className="relative">
                  <input
                    ref={passwordRef}
                    id="reset-new-password"
                    name="new-password"
                    type={showPwd ? 'text' : 'password'}
                    autoComplete="new-password"
                    enterKeyHint="done"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    required
                    minLength={MIN_PASSWORD_LENGTH}
                    maxLength={MAX_PASSWORD_LENGTH}
                    pattern="(?=.*[A-Za-z])(?=.*\d).{8,64}"
                    aria-invalid={passwordError ? 'true' : 'false'}
                    aria-describedby={describedBy}
                    value={newPassword}
                    onChange={e => {
                      setNewPassword(e.target.value);
                      if (serverError) setServerError('');
                      if (errorCode) setErrorCode('');
                    }}
                    onKeyDown={handleKeyState}
                    onKeyUp={handleKeyState}
                    onBlur={handleBlur}
                    placeholder="Masukkan password baru"
                    disabled={loading || lockoutSeconds > 0}
                    className="login-field-input w-full h-12 rounded-lg bg-transparent dark:bg-[#0D0E12] px-4 pr-12 text-base text-on-surface disabled:opacity-50"
                  />
                  <button
                    id="btn-reset-toggle-password"
                    type="button"
                    onClick={() => setShowPwd(v => !v)}
                    aria-pressed={showPwd}
                    aria-label={showPwd ? 'Sembunyikan password' : 'Tampilkan password'}
                    className="absolute right-1 top-1/2 -translate-y-1/2 inline-flex items-center justify-center min-w-[max(2.25rem,var(--target-size))] min-h-[max(2.25rem,var(--target-size))] text-on-surface-variant hover:text-on-surface rounded-md transition-colors cursor-pointer"
                  >
                    {showPwd ? <EyeOff size={18} aria-hidden="true" /> : <Eye size={18} aria-hidden="true" />}
                  </button>
                </div>

                {passwordError && (
                  <p id="reset-password-error" className="flex items-start gap-1.5 text-xs text-error">
                    <AlertCircle size={13} className="shrink-0 mt-0.5" aria-hidden="true" />
                    <span>{passwordError}</span>
                  </p>
                )}
              </div>

              {lockoutSeconds > 0 && (
                <div
                  role="alert"
                  className="flex flex-col gap-2 rounded-lg px-3.5 py-2.5 text-xs bg-warning-container/80 text-on-warning-container border border-warning/30"
                >
                  <div className="flex items-center justify-between gap-2 font-medium">
                    <span>Terlalu banyak percobaan</span>
                    <span className="font-mono tabular-nums">{lockoutSeconds} detik</span>
                  </div>
                  {serverError && <p className="text-xs leading-relaxed">{serverError}</p>}
                  <div
                    role="progressbar"
                    aria-valuenow={lockoutSeconds}
                    aria-valuemin={0}
                    aria-valuemax={lockoutTotal || lockoutSeconds}
                    aria-label="Sisa waktu tunggu reset password"
                    className="h-1 w-full rounded-full bg-black/20 overflow-hidden"
                  >
                    <div
                      className="h-full bg-warning transition-[width] duration-700 ease-linear"
                      style={{ width: `${lockoutProgressPct}%` }}
                    />
                  </div>
                </div>
              )}

              {serverError && lockoutSeconds <= 0 && (
                <div
                  role="alert"
                  className="flex flex-col gap-2 rounded-lg px-3.5 py-2.5 text-xs bg-error-container text-on-error-container border border-error/25"
                >
                  <div className="flex items-start gap-2">
                    <AlertCircle size={14} className="shrink-0 mt-0.5" aria-hidden="true" />
                    <span>{serverError}</span>
                  </div>
                  {shouldOfferReissue && (
                    <Link
                      href="/forgot-password"
                      className="self-start inline-flex items-center min-h-[max(2rem,var(--target-size))] px-1 -mx-1 rounded-md font-semibold text-primary dark:text-signal-teal hover:underline underline-offset-4"
                    >
                      Minta tautan reset baru
                    </Link>
                  )}
                </div>
              )}

              <button
                id="btn-reset-submit"
                type="submit"
                disabled={loading || lockoutSeconds > 0}
                aria-busy={loading}
                className="mt-1 w-full h-12 bg-primary hover:bg-primary-hover text-on-primary font-semibold text-sm sm:text-base rounded-lg px-4 flex items-center justify-center gap-2 transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
              >
                {lockoutSeconds > 0 ? (
                  <span className="font-mono tabular-nums">Tunggu {lockoutSeconds} detik</span>
                ) : loading ? (
                  <>
                    <progress aria-label="Menyimpan password baru" className="login-spinner" />
                    <span>Menyimpan...</span>
                  </>
                ) : (
                  'Simpan Password Baru'
                )}
              </button>

              <p className="text-center text-sm text-on-surface-variant pt-1">
                <Link
                  href="/login"
                  prefetch={true}
                  className="inline-flex items-center gap-1.5 min-h-[max(2rem,var(--target-size))] px-2 rounded-md font-medium text-primary dark:text-signal-teal hover:underline underline-offset-4"
                >
                  <ArrowLeft size={15} aria-hidden="true" />
                  <span>Kembali ke halaman masuk</span>
                </Link>
              </p>
            </form>
          )}
        </div>
      </div>

      <div className="visually-hidden" aria-live="polite" aria-atomic="true">
        {liveAnnouncement}
      </div>
    </>
  );
}

/**
 * Password reset completion view rendered inside `AuthSplitShell`.
 * Wraps `useSearchParams()` in `<Suspense>` so static prerendering stays clean.
 *
 * @example
 * <ResetPasswordFormView />
 */
export default function ResetPasswordFormView() {
  return (
    <Suspense fallback={<ResetPasswordSkeleton />}>
      <ResetPasswordFormInner />
    </Suspense>
  );
}
