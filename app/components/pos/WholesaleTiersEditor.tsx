'use client';

import React, { useState } from 'react';
import { ChevronDown, ChevronUp, Plus, Trash2 } from 'lucide-react';
import { sanitizeNumericFieldInput } from '@/lib/pos/product-input-validation';

export interface DraftWholesaleTier {
  name: string;
  min_qty: string;
  tier_price: string;
  permanent: boolean;
  starts_at: string;
  expires_at: string;
}

interface WholesaleTiersEditorProps {
  tiers: DraftWholesaleTier[];
  onChange: (next: DraftWholesaleTier[]) => void;
  defaultOpen?: boolean;
  onWarningsChange?: (hasWarnings: boolean) => void;
  label?: string;
}

export function serializeDraftTiers(tiers: readonly DraftWholesaleTier[]): {
  ok: true;
  payload: Array<{
    name: string;
    min_qty: number;
    tier_price: number;
    starts_at: string | null;
    expires_at: string | null;
  }>;
} | { ok: false; error: string } {
  const seen = new Set<number>();
  const payload: Array<{
    name: string;
    min_qty: number;
    tier_price: number;
    starts_at: string | null;
    expires_at: string | null;
  }> = [];

  for (let i = 0; i < tiers.length; i++) {
    const t = tiers[i];
    const minTrim = t.min_qty.trim();
    const priceTrim = t.tier_price.trim();
    if (!minTrim && !priceTrim && !t.name.trim()) continue;
    const minQty = Number(minTrim);
    const tierPrice = Number(priceTrim.replace(/\./g, ''));
    if (!Number.isInteger(minQty) || minQty < 2) {
      return { ok: false, error: `Minim Grosir baris #${i + 1} harus bilangan bulat minimal 2.` };
    }
    if (seen.has(minQty)) {
      return { ok: false, error: `Minim Grosir (${minQty}) tidak boleh duplikat.` };
    }
    seen.add(minQty);
    if (!Number.isFinite(tierPrice) || tierPrice <= 0) {
      return { ok: false, error: `Harga Grosir baris #${i + 1} harus lebih dari Rp 0.` };
    }
    const name = t.name.trim() || `Grosir ${minQty}+`;
    if (name.length > 50) {
      return { ok: false, error: `Nama skema grosir baris #${i + 1} maksimal 50 karakter.` };
    }
    let startsIso: string | null = null;
    let expiresIso: string | null = null;
    if (!t.permanent) {
      if (!t.starts_at && !t.expires_at) {
        return {
          ok: false,
          error: 'Isi minimal tanggal mulai atau tanggal berakhir untuk skema grosir berjangka waktu, atau pilih Permanen.',
        };
      }
      if (t.starts_at) startsIso = new Date(`${t.starts_at}T00:00:00+07:00`).toISOString();
      if (t.expires_at) expiresIso = new Date(`${t.expires_at}T23:59:59+07:00`).toISOString();
      if (startsIso && expiresIso && new Date(expiresIso).getTime() < new Date(startsIso).getTime()) {
        return { ok: false, error: `Tanggal berakhir grosir baris #${i + 1} tidak boleh sebelum tanggal mulai.` };
      }
    }
    payload.push({
      name,
      min_qty: minQty,
      tier_price: Math.round(tierPrice),
      starts_at: startsIso,
      expires_at: expiresIso,
    });
  }
  return { ok: true, payload };
}

/**
 * Reusable collapsible editor for wholesale pricing tiers supporting permanent or scheduled
 * validity windows and strict non-negative / integer validation warnings (`QA-06`, `QA-08`, `QA-15`).
 */
export default function WholesaleTiersEditor({
  tiers,
  onChange,
  defaultOpen = false,
  onWarningsChange,
  label = 'Skema Harga Grosir (Opsional)',
}: WholesaleTiersEditorProps) {
  const [open, setOpen] = useState(defaultOpen || tiers.length > 0);
  const [rowWarnings, setRowWarnings] = useState<Record<string, string>>({});

  const setWarning = (key: string, msg: string | null) => {
    setRowWarnings(prev => {
      const next = { ...prev };
      if (msg) next[key] = msg;
      else delete next[key];
      onWarningsChange?.(Object.keys(next).length > 0);
      return next;
    });
  };

  const addRow = () => {
    setOpen(true);
    onChange([
      ...tiers,
      { name: '', min_qty: '', tier_price: '', permanent: true, starts_at: '', expires_at: '' },
    ]);
  };

  const updateRow = (idx: number, patch: Partial<DraftWholesaleTier>) => {
    onChange(tiers.map((t, i) => (i === idx ? { ...t, ...patch } : t)));
  };

  const removeRow = (idx: number) => {
    setRowWarnings(prev => {
      const next: Record<string, string> = {};
      Object.entries(prev).forEach(([k, v]) => {
        const dashIdx = k.indexOf('-');
        if (dashIdx <= 0) return;
        const rowIndex = Number(k.slice(0, dashIdx));
        const suffix = k.slice(dashIdx + 1);
        if (!Number.isInteger(rowIndex) || rowIndex === idx) return;
        const targetIndex = rowIndex > idx ? rowIndex - 1 : rowIndex;
        next[`${targetIndex}-${suffix}`] = v;
      });
      onWarningsChange?.(Object.keys(next).length > 0);
      return next;
    });
    onChange(tiers.filter((_, i) => i !== idx));
  };

  return (
    <div className="rounded-xl border border-outline-variant bg-surface-dim">
      <button
        type="button"
        onClick={() => setOpen(prev => !prev)}
        aria-expanded={open}
        className="w-full flex items-center justify-between gap-2 px-3.5 py-2.5 text-left text-xs font-semibold text-on-surface cursor-pointer"
      >
        <span>
          {label}
          {tiers.length > 0 ? ` · ${tiers.length} tingkat` : ''}
        </span>
        {open ? <ChevronUp size={15} aria-hidden="true" /> : <ChevronDown size={15} aria-hidden="true" />}
      </button>

      {open && (
        <div className="px-3.5 pb-3.5 pt-1 flex flex-col gap-2.5 border-t border-outline-variant">
          {tiers.map((tier, idx) => (
            <div
              key={idx}
              className="rounded-lg border border-outline-variant bg-surface-container-lowest p-2.5 flex flex-col gap-2"
            >
              <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-start">
                <div className="sm:col-span-4 flex flex-col gap-0.5">
                  <label className="text-[0.6875rem] text-on-surface-variant">Nama Skema</label>
                  <input
                    type="text"
                    maxLength={50}
                    value={tier.name}
                    onChange={e => updateRow(idx, { name: e.target.value })}
                    placeholder="Grosir Lusin"
                    className="min-h-[36px] rounded-md border border-outline-variant bg-surface-dim px-2.5 py-1 text-xs"
                  />
                </div>
                <div className="sm:col-span-3 flex flex-col gap-0.5">
                  <label className="text-[0.6875rem] text-on-surface-variant">Minim Grosir (≥ 2)</label>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={tier.min_qty}
                    onChange={e => {
                      const res = sanitizeNumericFieldInput(e.target.value, {
                        kind: 'quantity',
                        previousValue: tier.min_qty,
                      });
                      updateRow(idx, { min_qty: res.digits });
                      setWarning(`${idx}-min`, res.warning);
                    }}
                    placeholder="12"
                    className="min-h-[36px] rounded-md border border-outline-variant bg-surface-dim px-2.5 py-1 font-mono text-xs tabular-nums"
                  />
                  {rowWarnings[`${idx}-min`] && (
                    <span role="alert" className="text-[0.625rem] text-error font-medium">
                      {rowWarnings[`${idx}-min`]}
                    </span>
                  )}
                </div>
                <div className="sm:col-span-4 flex flex-col gap-0.5">
                  <label className="text-[0.6875rem] text-on-surface-variant">Harga Grosir / Unit (Rp)</label>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={tier.tier_price}
                    onChange={e => {
                      const res = sanitizeNumericFieldInput(e.target.value, {
                        kind: 'currency',
                        previousValue: tier.tier_price,
                      });
                      updateRow(idx, { tier_price: res.digits });
                      setWarning(`${idx}-price`, res.warning);
                    }}
                    placeholder="2500"
                    className="min-h-[36px] rounded-md border border-outline-variant bg-surface-dim px-2.5 py-1 font-mono text-xs tabular-nums"
                  />
                  {rowWarnings[`${idx}-price`] && (
                    <span role="alert" className="text-[0.625rem] text-error font-medium">
                      {rowWarnings[`${idx}-price`]}
                    </span>
                  )}
                </div>
                <div className="sm:col-span-1 flex sm:justify-end sm:pt-5">
                  <button
                    type="button"
                    onClick={() => removeRow(idx)}
                    aria-label={`Hapus skema grosir #${idx + 1}`}
                    className="p-1.5 rounded-md text-error hover:bg-error-container cursor-pointer"
                  >
                    <Trash2 size={14} aria-hidden="true" />
                  </button>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-3 text-[0.6875rem]">
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="radio"
                    name={`tier-period-${idx}`}
                    checked={tier.permanent}
                    onChange={() => updateRow(idx, { permanent: true, starts_at: '', expires_at: '' })}
                    className="accent-primary"
                  />
                  Permanen (tanpa batas)
                </label>
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="radio"
                    name={`tier-period-${idx}`}
                    checked={!tier.permanent}
                    onChange={() => updateRow(idx, { permanent: false })}
                    className="accent-primary"
                  />
                  Jangka waktu tertentu
                </label>
              </div>

              {!tier.permanent && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-0.5">
                  <div className="flex flex-col gap-0.5">
                    <label className="text-[0.6875rem] text-on-surface-variant">Berlaku Mulai</label>
                    <input
                      type="date"
                      value={tier.starts_at}
                      onChange={e => updateRow(idx, { starts_at: e.target.value })}
                      className="min-h-[34px] rounded-md border border-outline-variant bg-surface-dim px-2 py-1 text-xs"
                    />
                  </div>
                  <div className="flex flex-col gap-0.5">
                    <label className="text-[0.6875rem] text-on-surface-variant">Berakhir Tanggal</label>
                    <input
                      type="date"
                      value={tier.expires_at}
                      onChange={e => updateRow(idx, { expires_at: e.target.value })}
                      className="min-h-[34px] rounded-md border border-outline-variant bg-surface-dim px-2 py-1 text-xs"
                    />
                  </div>
                </div>
              )}
            </div>
          ))}

          <button
            type="button"
            onClick={addRow}
            className="self-start inline-flex items-center gap-1.5 rounded-lg border border-outline-variant bg-surface-container-high hover:bg-surface-container-highest px-3 py-1.5 text-xs font-semibold text-on-surface cursor-pointer"
          >
            <Plus size={13} aria-hidden="true" />
            <span>Tambah Tingkat Grosir</span>
          </button>
        </div>
      )}
    </div>
  );
}
