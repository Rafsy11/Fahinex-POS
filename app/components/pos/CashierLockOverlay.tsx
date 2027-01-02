'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Delete, Lock, LogOut, ShieldCheck, UserCog } from 'lucide-react';
import { extractHttpResponseError } from '@/lib/api/client';

interface CashierLockOverlayProps {
  open: boolean;
  userName: string;
  userRoleLabel: string;
  isOffline: boolean;
  canForceLogout?: boolean;
  onUnlock: (unlockedBy: 'self' | 'owner_override' | 'admin_override') => void;
  onForceLogout: () => void;
}

const KEYPAD_DIGITS = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];
const MAX_PIN_LENGTH = 32;
const DOT_DISPLAY_COUNT = 6;

/**
 * Full-screen native `<dialog>` PIN/password lock overlay shown when a cashier screen
 * is manually locked or hits the store's configured idle auto-lock timeout (`15–30` min).
 * Preserves active cart and shift state behind the modal.
 *
 * @example
 * <CashierLockOverlay open={isLocked} userName="Budi" userRoleLabel="Kasir" isOffline={false} onUnlock={...} onForceLogout={...} />
 */
export default function CashierLockOverlay({
  open,
  userName,
  userRoleLabel,
  isOffline,
  canForceLogout = true,
  onUnlock,
  onForceLogout,
}: CashierLockOverlayProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const [pin, setPin] = useState('');
  const [overrideMode, setOverrideMode] = useState(false);
  const [overrideUsername, setOverrideUsername] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmLogout, setConfirmLogout] = useState(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) {
        dialog.showModal();
      }
      const timer = window.setTimeout(() => {
        setPin('');
        setError(null);
        setConfirmLogout(false);
        inputRef.current?.focus();
      }, 0);
      return () => window.clearTimeout(timer);
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open]);

  const handleSubmit = useCallback(
    async (e?: React.FormEvent) => {
      e?.preventDefault();
      if (busy) return;
      if (isOffline) {
        setError('Koneksi offline — verifikasi PIN memerlukan server. Tunggu koneksi pulih.');
        return;
      }
      if (overrideMode && !overrideUsername.trim()) {
        setError('Masukkan username owner atau admin cabang.');
        return;
      }
      if (pin.length < 4) {
        setError('Masukkan minimal 4 karakter PIN atau password.');
        return;
      }

      setBusy(true);
      setError(null);
      try {
        const res = await fetch('/api/auth/verify-pin', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            pin,
            ...(overrideMode ? { override_username: overrideUsername.trim() } : {}),
          }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          unlocked_by?: 'self' | 'owner_override' | 'admin_override';
          error?: { message?: string };
        };
        if (!res.ok || !data.ok) {
          setPin('');
          setError(
            extractHttpResponseError(res, data, 'PIN atau password salah.').message
          );
          return;
        }
        setPin('');
        setOverrideMode(false);
        setOverrideUsername('');
        onUnlock(data.unlocked_by ?? 'self');
      } catch {
        setError('Tidak dapat terhubung ke server untuk verifikasi PIN.');
      } finally {
        setBusy(false);
      }
    },
    [busy, isOffline, onUnlock, overrideMode, overrideUsername, pin]
  );

  const appendDigit = (digit: string) => {
    setError(null);
    setPin(prev => (prev.length >= MAX_PIN_LENGTH ? prev : prev + digit));
  };

  const backspace = () => {
    setError(null);
    setPin(prev => prev.slice(0, -1));
  };

  return (
    <dialog
      ref={dialogRef}
      id="cashier-lock-dialog"
      aria-labelledby="cashier-lock-title"
      onCancel={e => e.preventDefault()}
      {...({ closedby: 'none' } as React.DialogHTMLAttributes<HTMLDialogElement>)}
      className="m-auto w-full max-w-sm rounded-2xl border border-outline-variant bg-surface-container p-6 text-on-surface shadow-2xl overscroll-contain backdrop:bg-black/80 backdrop:backdrop-blur-md"
    >
      <div className="flex flex-col items-center gap-4">
        <div className="flex flex-col items-center gap-1 text-center">
          <span className="h-12 w-12 rounded-2xl bg-primary-container text-on-primary-container flex items-center justify-center mb-1">
            <Lock size={22} aria-hidden="true" />
          </span>
          <h2 id="cashier-lock-title" className="font-heading text-lg font-semibold text-on-surface">
            Layar Kasir Terkunci
          </h2>
          <p className="text-xs text-on-surface-variant">
            {overrideMode
              ? 'Masukkan kredensial Owner / Admin Cabang'
              : `${userName} (${userRoleLabel}) · Keranjang & shift tetap aman`}
          </p>
        </div>

        {/* Dot indicator */}
        <div className="flex items-center gap-2.5" aria-hidden="true">
          {Array.from({ length: DOT_DISPLAY_COUNT }).map((_, idx) => (
            <span
              key={idx}
              className={`h-3 w-3 rounded-full border transition-colors ${
                idx < pin.length
                  ? 'bg-primary border-primary'
                  : 'bg-surface-dim border-outline-variant'
              }`}
            />
          ))}
          {pin.length > DOT_DISPLAY_COUNT && (
            <span className="text-[11px] font-mono text-on-surface-variant">
              +{pin.length - DOT_DISPLAY_COUNT}
            </span>
          )}
        </div>

        <form onSubmit={handleSubmit} className="w-full flex flex-col gap-3">
          {overrideMode && (
            <div className="flex flex-col gap-1">
              <label htmlFor="lock-override-username" className="text-xs font-medium text-on-surface-variant">
                Username Owner / Admin Cabang
              </label>
              <input
                id="lock-override-username"
                type="text"
                autoComplete="username"
                value={overrideUsername}
                onChange={e => {
                  setOverrideUsername(e.target.value);
                  setError(null);
                }}
                disabled={busy}
                placeholder="owner / admin"
                className="min-h-[42px] rounded-lg border border-outline-variant bg-surface-dim px-3 py-2 text-sm text-on-surface focus:border-primary outline-none"
              />
            </div>
          )}

          <div className="flex flex-col gap-1">
            <label htmlFor="lock-pin-input" className="sr-only">
              PIN atau password
            </label>
            <input
              ref={inputRef}
              id="lock-pin-input"
              type="password"
              autoComplete="current-password"
              value={pin}
              onChange={e => {
                setPin(e.target.value.slice(0, MAX_PIN_LENGTH));
                setError(null);
              }}
              disabled={busy}
              placeholder={overrideMode ? 'Password / PIN Owner' : 'Masukkan PIN / Password'}
              className="min-h-[44px] w-full rounded-lg border border-outline-variant bg-surface-dim px-3.5 py-2 text-center font-mono text-base tracking-widest text-on-surface focus:border-primary outline-none"
            />
          </div>

          {error && (
            <div
              role="alert"
              className="rounded-lg border border-error/30 bg-error-container px-3 py-2 text-xs text-on-error-container text-center"
            >
              {error}
            </div>
          )}

          {/* Touch-friendly 3×4 Keypad */}
          <div className="grid grid-cols-3 gap-2 pt-1" role="group" aria-label="Keypad PIN">
            {KEYPAD_DIGITS.map(digit => (
              <button
                key={digit}
                type="button"
                disabled={busy}
                onClick={() => appendDigit(digit)}
                className="min-h-[48px] rounded-xl border border-outline-variant bg-surface-container-low hover:bg-surface-container-high font-mono text-base font-semibold text-on-surface active:scale-95 transition cursor-pointer"
              >
                {digit}
              </button>
            ))}
            <button
              type="button"
              disabled={busy || pin.length === 0}
              onClick={() => {
                setPin('');
                setError(null);
              }}
              className="min-h-[48px] rounded-xl border border-outline-variant bg-surface-dim hover:bg-surface-container-high text-xs font-semibold text-on-surface-variant disabled:opacity-40 cursor-pointer"
            >
              C
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => appendDigit('0')}
              className="min-h-[48px] rounded-xl border border-outline-variant bg-surface-container-low hover:bg-surface-container-high font-mono text-base font-semibold text-on-surface active:scale-95 transition cursor-pointer"
            >
              0
            </button>
            <button
              type="button"
              disabled={busy || pin.length === 0}
              onClick={backspace}
              aria-label="Hapus satu angka"
              className="min-h-[48px] rounded-xl border border-outline-variant bg-surface-dim hover:bg-surface-container-high flex items-center justify-center text-on-surface-variant disabled:opacity-40 cursor-pointer"
            >
              <Delete size={18} aria-hidden="true" />
            </button>
          </div>

          <button
            type="submit"
            disabled={busy || pin.length < 4}
            className="min-h-[46px] w-full rounded-xl bg-primary hover:bg-primary-hover text-on-primary text-sm font-semibold inline-flex items-center justify-center gap-2 disabled:opacity-50 cursor-pointer transition-colors mt-1"
          >
            <ShieldCheck size={16} aria-hidden="true" />
            <span>{busy ? 'Memverifikasi…' : 'Buka Kunci'}</span>
          </button>
        </form>

        <div className="w-full flex items-center justify-between gap-2 pt-2 border-t border-outline-variant text-xs">
          <button
            type="button"
            onClick={() => {
              setOverrideMode(prev => !prev);
              setError(null);
              setPin('');
            }}
            className="inline-flex items-center gap-1 text-on-surface-variant hover:text-on-surface cursor-pointer"
          >
            <UserCog size={14} aria-hidden="true" />
            <span>{overrideMode ? 'Gunakan PIN Saya' : 'Override Owner'}</span>
          </button>

          {canForceLogout && (
            confirmLogout ? (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={onForceLogout}
                  className="text-error font-semibold hover:underline cursor-pointer"
                >
                  Ya, Keluar
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmLogout(false)}
                  className="text-on-surface-variant hover:text-on-surface cursor-pointer"
                >
                  Batal
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmLogout(true)}
                className="inline-flex items-center gap-1 text-error hover:underline cursor-pointer"
              >
                <LogOut size={14} aria-hidden="true" />
                <span>Ganti Akun</span>
              </button>
            )
          )}
        </div>
        {!canForceLogout && (
          <p className="w-full rounded-lg border border-warning/30 bg-warning-container/40 px-3 py-2 text-[0.6875rem] text-on-warning-container text-center leading-snug">
            Shift kasir masih aktif — buka layar dengan PIN kasir atau PIN Pemilik/Admin untuk menutup shift terlebih dahulu.
          </p>
        )}
      </div>
    </dialog>
  );
}
