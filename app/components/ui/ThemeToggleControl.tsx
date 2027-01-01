'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Monitor, Moon, Sun } from 'lucide-react';
import { resolveThemePreference, type ThemePreference } from '@/lib/device/environment';

const STORAGE_KEY = 'theme';

function readStoredPreference(): ThemePreference {
  if (typeof window === 'undefined') return 'dark';
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === 'light' || raw === 'dark' || raw === 'system') return raw;
  } catch {
    // Ignore storage read restrictions
  }
  return 'dark';
}

function applyThemeToDom(pref: ThemePreference, persist: boolean): 'light' | 'dark' {
  const systemPrefersDark =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches;
  const themeState = resolveThemePreference(pref, systemPrefersDark);

  if (typeof document !== 'undefined') {
    document.documentElement.classList.toggle('dark', themeState.resolved === 'dark');
    const meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) {
      meta.setAttribute('content', themeState.colorSchemeMeta);
    }
  }

  if (persist && typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(STORAGE_KEY, pref);
    } catch {
      // Ignore storage write restrictions
    }
  }

  return themeState.resolved;
}

export interface ThemeToggleControlProps {
  /** Compact icon-only toggle vs full 3-state selector (`Terang` / `Gelap` / `Sistem`). */
  variant?: 'segmented' | 'compact';
  className?: string;
}

/**
 * Shared light/dark/system theme control synchronized via `localStorage`, `<meta name="color-scheme">`,
 * cross-tab `storage` events, and OS `prefers-color-scheme` changes (Modern Web Guidance `dark-mode-toggle`).
 *
 * @param props.variant - Display mode (`'segmented'` for standalone consoles, `'compact'` for tight headers).
 * @example
 * <ThemeToggleControl variant="segmented" />
 */
export default function ThemeToggleControl({
  variant = 'segmented',
  className = '',
}: ThemeToggleControlProps) {
  const [preference, setPreference] = useState<ThemePreference>('dark');
  const [resolved, setResolved] = useState<'light' | 'dark'>('dark');

  const sync = useCallback((pref: ThemePreference, persist: boolean) => {
    setPreference(pref);
    setResolved(applyThemeToDom(pref, persist));
  }, []);

  useEffect(() => {
    const initial = readStoredPreference();
    const timer = window.setTimeout(() => {
      sync(initial, false);
    }, 0);

    const media =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: dark)')
        : null;

    const handleMediaChange = () => {
      if (readStoredPreference() === 'system') {
        sync('system', false);
      }
    };

    const handleStorage = (e: StorageEvent) => {
      if (e.key === STORAGE_KEY) {
        sync(readStoredPreference(), false);
      }
    };

    media?.addEventListener('change', handleMediaChange);
    window.addEventListener('storage', handleStorage);
    return () => {
      window.clearTimeout(timer);
      media?.removeEventListener('change', handleMediaChange);
      window.removeEventListener('storage', handleStorage);
    };
  }, [sync]);

  if (variant === 'compact') {
    const nextPref: ThemePreference = resolved === 'dark' ? 'light' : 'dark';
    return (
      <button
        type="button"
        onClick={() => sync(nextPref, true)}
        aria-label={resolved === 'dark' ? 'Ganti ke mode terang' : 'Ganti ke mode gelap'}
        title={resolved === 'dark' ? 'Ganti ke mode terang' : 'Ganti ke mode gelap'}
        className={`inline-flex items-center justify-center rounded-lg border border-[var(--outline-variant)] bg-[var(--surface-container)] p-2 text-[var(--on-surface)] hover:bg-[var(--surface-container-low)] cursor-pointer transition-colors ${className}`}
      >
        {resolved === 'dark' ? (
          <Sun className="h-4 w-4" aria-hidden="true" />
        ) : (
          <Moon className="h-4 w-4" aria-hidden="true" />
        )}
      </button>
    );
  }

  const options: Array<{ value: ThemePreference; label: string; icon: React.ReactNode }> = [
    { value: 'light', label: 'Terang', icon: <Sun className="h-3.5 w-3.5" aria-hidden="true" /> },
    { value: 'dark', label: 'Gelap', icon: <Moon className="h-3.5 w-3.5" aria-hidden="true" /> },
    { value: 'system', label: 'Sistem', icon: <Monitor className="h-3.5 w-3.5" aria-hidden="true" /> },
  ];

  return (
    <div
      role="group"
      aria-label="Pengaturan tema tampilan"
      className={`inline-flex items-center rounded-lg border border-[var(--outline-variant)] bg-[var(--surface-container)] p-0.5 ${className}`}
    >
      {options.map(opt => {
        const active = preference === opt.value;
        return (
          <button
            key={opt.value}
            type="button"
            aria-pressed={active}
            title={`Tema ${opt.label}`}
            onClick={() => sync(opt.value, true)}
            className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
              active
                ? 'bg-[var(--primary)] text-[var(--on-primary)]'
                : 'text-[var(--on-surface-variant)] hover:text-[var(--on-surface)] hover:bg-[var(--surface-container-low)]'
            }`}
          >
            {opt.icon}
            <span className="hidden sm:inline">{opt.label}</span>
          </button>
        );
      })}
    </div>
  );
}
