"use client";

import React, { useState, useCallback, useMemo } from 'react';
import {
  ClipboardCheck,
  Search,
  Loader2,
  CheckCircle2,
  AlertTriangle,
  RefreshCw,
  History,
  Eye,
} from 'lucide-react';
import ModalDialog from '@/components/ui/ModalDialog';
import { useDeferredEffect } from '@/lib/useDeferredEffect';
import { extractApiError } from '@/lib/api/client';
import { sanitizeNumericFieldInput } from '@/lib/pos/product-input-validation';

const OPNAME_PRODUCTS_LIMIT = 500;

interface OpnameProductRow {
  id: string;
  barcode: string;
  name: string;
  category: string;
  unit: string;
  cost_price: string | number;
  stock_qty: string | number;
}

interface OpnameSessionSummary {
  id: string;
  code: string;
  note: string;
  total_items_counted: number;
  total_variance_items: number;
  total_variance_qty: number;
  total_variance_value: number;
  created_at: string;
  created_by_name: string;
}

interface OpnameSessionItemDetail {
  id: number | string;
  product_id: string;
  product_name_snapshot: string;
  product_barcode_snapshot: string;
  system_qty: number;
  physical_qty: number;
  variance_qty: number;
  cost_price_snapshot: number;
  variance_value: number;
}

interface BulkStockOpnamePanelProps {
  onToast: (msg: string, type: 'success' | 'error' | 'info') => void;
  onCommitted?: () => void;
}

function formatRp(amount: number): string {
  const rounded = Math.round(amount || 0);
  if (rounded < 0) return `-Rp ${Math.abs(rounded).toLocaleString('id-ID')}`;
  return `Rp ${rounded.toLocaleString('id-ID')}`;
}

function formatDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.toLocaleDateString('id-ID', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'Asia/Jakarta',
  })} ${d.toLocaleTimeString('id-ID', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Jakarta',
  })}`;
}

/**
 * Structured bulk physical stock opname workflow supporting category filtering,
 * barcode/name search, real-time variance preview, confirmation modal, and session history.
 *
 * @param props.onToast Toast callback
 * @param props.onCommitted Optional callback fired after an opname session is committed
 * @example <BulkStockOpnamePanel onToast={showToast} onCommitted={fetchProducts} />
 */
export default function BulkStockOpnamePanel({ onToast, onCommitted }: BulkStockOpnamePanelProps) {
  const [products, setProducts] = useState<OpnameProductRow[]>([]);
  const [loadingProducts, setLoadingProducts] = useState(true);
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [physicalInputs, setPhysicalInputs] = useState<Record<string, string>>({});
  const [opnameNote, setOpnameNote] = useState('');

  const [confirmOpen, setConfirmOpen] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [submitError, setSubmitError] = useState('');

  const [sessions, setSessions] = useState<OpnameSessionSummary[]>([]);
  const [loadingSessions, setLoadingSessions] = useState(false);
  const [detailModal, setDetailModal] = useState<{
    session: OpnameSessionSummary;
    items: OpnameSessionItemDetail[];
  } | null>(null);
  const [loadingDetailId, setLoadingDetailId] = useState<string | null>(null);

  const loadProducts = useCallback(async () => {
    setLoadingProducts(true);
    try {
      const res = await fetch(`/api/products?sort=id&limit=${OPNAME_PRODUCTS_LIMIT}`);
      if (!res.ok) {
        onToast('Gagal memuat daftar produk untuk stock opname.', 'error');
        return;
      }
      const data = await res.json();
      setProducts(Array.isArray(data.items) ? data.items : []);
    } catch {
      onToast('Koneksi bermasalah saat memuat produk opname.', 'error');
    } finally {
      setLoadingProducts(false);
    }
  }, [onToast]);

  const loadSessions = useCallback(async () => {
    setLoadingSessions(true);
    try {
      const res = await fetch('/api/products/stock-opname');
      if (res.ok) {
        const data = await res.json();
        setSessions(Array.isArray(data.sessions) ? data.sessions : []);
      }
    } catch {
      // non-fatal history load
    } finally {
      setLoadingSessions(false);
    }
  }, []);

  useDeferredEffect(() => {
    void loadProducts();
    void loadSessions();
  }, [loadProducts, loadSessions]);

  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const p of products) {
      if (p.category) set.add(p.category);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'id'));
  }, [products]);

  const filteredProducts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return products.filter(p => {
      if (categoryFilter !== 'all' && p.category !== categoryFilter) return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        (p.barcode || '').toLowerCase().includes(q)
      );
    });
  }, [products, categoryFilter, search]);

  const computedSummary = useMemo(() => {
    const countedEntries: Array<{
      product: OpnameProductRow;
      systemQty: number;
      physicalQty: number;
      varianceQty: number;
      varianceValue: number;
    }> = [];
    let varianceItems = 0;
    let totalVarianceValue = 0;

    for (const p of products) {
      const raw = physicalInputs[p.id];
      if (raw === undefined || raw.trim() === '') continue;
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 0) continue;
      const systemQty = Math.round(Number(p.stock_qty || 0));
      const varianceQty = parsed - systemQty;
      const costPrice = Number(p.cost_price || 0);
      const varianceValue = varianceQty * costPrice;
      if (varianceQty !== 0) {
        varianceItems += 1;
        totalVarianceValue += varianceValue;
      }
      countedEntries.push({
        product: p,
        systemQty,
        physicalQty: parsed,
        varianceQty,
        varianceValue,
      });
    }

    return { countedEntries, varianceItems, totalVarianceValue };
  }, [products, physicalInputs]);

  const handleFillMatchingVisible = () => {
    setPhysicalInputs(prev => {
      const next = { ...prev };
      for (const p of filteredProducts) {
        if (next[p.id] === undefined || next[p.id].trim() === '') {
          next[p.id] = String(Math.max(0, Math.round(Number(p.stock_qty || 0))));
        }
      }
      return next;
    });
  };

  const handleCommit = async () => {
    if (computedSummary.countedEntries.length === 0) return;
    setCommitting(true);
    setSubmitError('');
    try {
      const res = await fetch('/api/products/stock-opname', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          note: opnameNote.trim(),
          items: computedSummary.countedEntries.map(e => ({
            product_id: e.product.id,
            physical_qty: e.physicalQty,
          })),
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setSubmitError(extractApiError(body, 'Gagal menyimpan sesi stock opname.').message);
        return;
      }
      onToast(
        `Stock Opname ${body.session?.code || ''} tersimpan (${computedSummary.countedEntries.length} dihitung, ${computedSummary.varianceItems} berselisih).`,
        'success'
      );
      setConfirmOpen(false);
      setPhysicalInputs({});
      setOpnameNote('');
      await Promise.all([loadProducts(), loadSessions()]);
      onCommitted?.();
    } catch {
      setSubmitError('Koneksi bermasalah saat menyimpan stock opname.');
    } finally {
      setCommitting(false);
    }
  };

  const handleOpenSessionDetail = async (sessionId: string) => {
    setLoadingDetailId(sessionId);
    try {
      const res = await fetch(`/api/products/stock-opname?sessionId=${encodeURIComponent(sessionId)}`);
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        onToast(extractApiError(body, 'Gagal memuat detail opname.').message, 'error');
        return;
      }
      setDetailModal({ session: body.session, items: Array.isArray(body.items) ? body.items : [] });
    } catch {
      onToast('Koneksi bermasalah saat memuat detail opname.', 'error');
    } finally {
      setLoadingDetailId(null);
    }
  };

  const varianceOnlyEntries = computedSummary.countedEntries.filter(e => e.varianceQty !== 0);

  return (
    <div id="bulk-stock-opname-panel" className="flex flex-col gap-4">
      <div className="bg-surface-container border border-outline-variant rounded-xl p-4 flex flex-col gap-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-2.5 min-w-0">
            <ClipboardCheck size={18} className="text-signal-teal shrink-0 mt-0.5" aria-hidden="true" />
            <div>
              <h3 className="text-sm font-heading font-semibold text-on-surface">
                Stock Opname Massal (Hitung Fisik Multi-SKU)
              </h3>
              <p className="text-xs text-on-surface-variant mt-0.5">
                Isi jumlah stok fisik hanya pada produk yang Anda hitung. Baris kosong tidak akan diubah.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleFillMatchingVisible}
              disabled={loadingProducts || filteredProducts.length === 0}
              className="px-3 py-2 rounded-lg border border-outline-variant bg-surface-dim text-on-surface text-xs font-medium hover:bg-surface-container-high cursor-pointer disabled:opacity-50"
            >
              Isi Kosong Sesuai Sistem
            </button>
            <button
              type="button"
              onClick={() => void loadProducts()}
              disabled={loadingProducts}
              aria-label="Muat ulang produk opname"
              className="min-w-[var(--target-size)] min-h-[var(--target-size)] p-2 inline-flex items-center justify-center rounded-lg border border-outline-variant bg-surface-dim text-on-surface-variant hover:text-on-surface cursor-pointer"
            >
              <RefreshCw size={14} className={loadingProducts ? 'animate-spin' : ''} aria-hidden="true" />
            </button>
          </div>
        </div>

        <search className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 pt-2 border-t border-outline-variant/60">
          <div className="sm:col-span-6 relative">
            <label htmlFor="opname-search-input" className="sr-only">
              Cari produk atau barcode
            </label>
            <Search
              size={14}
              className="absolute left-3 top-1/2 -translate-y-1/2 text-on-surface-variant pointer-events-none"
              aria-hidden="true"
            />
            <input
              id="opname-search-input"
              type="search"
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Cari nama produk atau scan barcode..."
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              className="w-full bg-surface-dim border border-outline-variant rounded-lg pl-8 pr-3 py-2 text-xs text-on-surface focus:border-primary outline-none"
            />
          </div>
          <div className="sm:col-span-3">
            <label htmlFor="opname-category-select" className="sr-only">
              Filter kategori
            </label>
            <select
              id="opname-category-select"
              value={categoryFilter}
              onChange={e => setCategoryFilter(e.target.value)}
              className="w-full bg-surface-dim border border-outline-variant rounded-lg px-3 py-2 text-xs text-on-surface focus:border-primary outline-none"
            >
              <option value="all">Semua Kategori</option>
              {categories.map(cat => (
                <option key={cat} value={cat}>
                  {cat}
                </option>
              ))}
            </select>
          </div>
          <div className="sm:col-span-3">
            <label htmlFor="opname-note-input" className="sr-only">
              Catatan sesi opname
            </label>
            <input
              id="opname-note-input"
              type="text"
              maxLength={250}
              value={opnameNote}
              onChange={e => setOpnameNote(e.target.value)}
              placeholder="Catatan (mis. Opname Akhir Bulan)"
              className="w-full bg-surface-dim border border-outline-variant rounded-lg px-3 py-2 text-xs text-on-surface focus:border-primary outline-none"
            />
          </div>
        </search>

        {/* Live Summary KPI Bar */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1">
          <div className="bg-surface-dim border border-outline-variant rounded-lg px-3 py-2 flex items-center justify-between">
            <span className="text-[0.6875rem] text-on-surface-variant">Item dihitung</span>
            <span className="font-mono text-sm font-bold text-on-surface tabular-nums">
              {computedSummary.countedEntries.length}
            </span>
          </div>
          <div className="bg-surface-dim border border-outline-variant rounded-lg px-3 py-2 flex items-center justify-between">
            <span className="text-[0.6875rem] text-on-surface-variant">Item berselisih</span>
            <span
              className={`font-mono text-sm font-bold tabular-nums ${
                computedSummary.varianceItems > 0 ? 'text-warning' : 'text-on-surface'
              }`}
            >
              {computedSummary.varianceItems}
            </span>
          </div>
          <div className="bg-surface-dim border border-outline-variant rounded-lg px-3 py-2 flex items-center justify-between">
            <span className="text-[0.6875rem] text-on-surface-variant">Selisih nilai modal</span>
            <span
              className={`font-mono text-sm font-bold tabular-nums ${
                computedSummary.totalVarianceValue < 0
                  ? 'text-error'
                  : computedSummary.totalVarianceValue > 0
                    ? 'text-success'
                    : 'text-on-surface'
              }`}
            >
              {formatRp(computedSummary.totalVarianceValue)}
            </span>
          </div>
        </div>
      </div>

      <div className="bg-surface-container-lowest border border-outline-variant rounded-xl overflow-hidden flex flex-col">
        <div
          tabIndex={0}
          role="region"
          aria-label="Tabel hitung fisik stock opname"
          className="max-h-[420px] overflow-auto @container"
        >
          <table className="block @xl:table w-full text-left text-xs border-collapse">
            <thead className="sticky top-0 z-10 bg-surface-container text-on-surface-variant border-b border-outline-variant hidden @xl:table-header-group">
              <tr>
                <th scope="col" className="py-2.5 px-3 font-semibold">Produk &amp; Barcode</th>
                <th scope="col" className="py-2.5 px-3 font-semibold text-right">Stok Sistem</th>
                <th scope="col" className="py-2.5 px-3 font-semibold text-right w-36">Stok Fisik</th>
                <th scope="col" className="py-2.5 px-3 font-semibold text-right">Selisih</th>
                <th scope="col" className="py-2.5 px-3 font-semibold text-right">Varians Modal</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-outline-variant/60 block @xl:table-row-group">
              {loadingProducts ? (
                <tr className="block @xl:table-row">
                  <td colSpan={5} className="block @xl:table-cell py-10 text-center text-on-surface-variant">
                    <Loader2 size={16} className="animate-spin inline-block mr-2 align-middle" aria-hidden="true" />
                    Memuat katalog produk...
                  </td>
                </tr>
              ) : filteredProducts.length === 0 ? (
                <tr className="block @xl:table-row">
                  <td colSpan={5} className="block @xl:table-cell py-10 text-center text-on-surface-variant">
                    Tidak ada produk yang cocok dengan pencarian.
                  </td>
                </tr>
              ) : (
                filteredProducts.map(p => {
                  const sysQty = Math.round(Number(p.stock_qty || 0));
                  const raw = physicalInputs[p.id] ?? '';
                  const hasVal = raw.trim() !== '' && /^\d+$/.test(raw.trim());
                  const physQty = hasVal ? Number(raw.trim()) : null;
                  const diff = physQty !== null ? physQty - sysQty : null;
                  const valDiff = diff !== null ? diff * Number(p.cost_price || 0) : null;

                  return (
                    <tr
                      key={p.id}
                      className={`block @xl:table-row p-3 @xl:p-0 ${
                        diff !== null && diff !== 0 ? 'bg-warning-container/15' : ''
                      }`}
                    >
                      <td className="block @xl:table-cell @xl:py-2 @xl:px-3 min-w-0 max-w-full">
                        <div className="font-semibold text-on-surface break-words @xl:truncate" title={p.name}>
                          {p.name}
                        </div>
                        <div className="text-[0.6875rem] text-on-surface-variant font-mono">
                          {p.barcode || '-'} · {p.category}
                        </div>
                      </td>
                      <td className="flex @xl:table-cell justify-between @xl:text-right @xl:py-2 @xl:px-3 mt-1.5 @xl:mt-0 font-mono tabular-nums text-on-surface-variant">
                        <span className="@xl:hidden">Stok Sistem</span>
                        <span>
                          {sysQty.toLocaleString('id-ID')} {p.unit}
                        </span>
                      </td>
                      <td className="flex @xl:table-cell justify-between items-center @xl:text-right @xl:py-2 @xl:px-3 mt-1.5 @xl:mt-0">
                        <label htmlFor={`opname-qty-${p.id}`} className="text-on-surface-variant @xl:hidden">
                          Stok Fisik ({p.unit})
                        </label>
                        <input
                          id={`opname-qty-${p.id}`}
                          type="text"
                          inputMode="numeric"
                          aria-label={`Stok fisik ${p.name}`}
                          value={raw}
                          onChange={e => {
                            const res = sanitizeNumericFieldInput(e.target.value, {
                              kind: 'quantity',
                              previousValue: raw,
                            });
                            setPhysicalInputs(prev => ({ ...prev, [p.id]: res.digits }));
                            if (res.warning) {
                              onToast(res.warning, 'info');
                            }
                          }}
                          placeholder="—"
                          className="w-24 @xl:w-28 bg-surface-dim border border-outline-variant rounded-md px-2.5 py-1.5 text-right font-mono text-xs text-on-surface focus:border-primary outline-none"
                        />
                      </td>
                      <td className="flex @xl:table-cell justify-between @xl:text-right @xl:py-2 @xl:px-3 mt-1.5 @xl:mt-0 font-mono font-semibold tabular-nums">
                        <span className="font-normal text-on-surface-variant @xl:hidden">Selisih</span>
                        {diff === null ? (
                          <span className="text-on-surface-variant/50">—</span>
                        ) : diff === 0 ? (
                          <span className="text-success inline-flex items-center gap-1 justify-end">
                            <CheckCircle2 size={12} aria-hidden="true" /> 0
                          </span>
                        ) : (
                          <span className={diff < 0 ? 'text-error' : 'text-success'}>
                            {diff > 0 ? `+${diff}` : diff}
                          </span>
                        )}
                      </td>
                      <td className="flex @xl:table-cell justify-between @xl:text-right @xl:py-2 @xl:px-3 mt-1 @xl:mt-0 font-mono text-[0.6875rem] tabular-nums">
                        <span className="text-on-surface-variant @xl:hidden">Varians Modal</span>
                        <span
                          className={
                            valDiff === null || valDiff === 0
                              ? 'text-on-surface-variant'
                              : valDiff < 0
                                ? 'text-error font-semibold'
                                : 'text-success font-semibold'
                          }
                        >
                          {valDiff === null ? '—' : formatRp(valDiff)}
                        </span>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        <div className="px-4 py-3 border-t border-outline-variant bg-surface-container flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <span className="text-xs text-on-surface-variant">
            {computedSummary.countedEntries.length > 0
              ? `${computedSummary.countedEntries.length} produk siap disimpan (${computedSummary.varianceItems} berubah stok).`
              : 'Masukkan stok fisik minimal 1 produk untuk memulai penyimpanan.'}
          </span>
          <button
            id="btn-open-opname-confirm"
            type="button"
            disabled={computedSummary.countedEntries.length === 0}
            onClick={() => {
              setSubmitError('');
              setConfirmOpen(true);
            }}
            className="px-4 py-2 rounded-lg bg-primary hover:bg-primary-hover text-on-primary text-xs font-semibold cursor-pointer disabled:opacity-40 shrink-0"
          >
            Simpan &amp; Terapkan Opname
          </button>
        </div>
      </div>

      {/* Recent Opname Sessions */}
      <div className="bg-surface-container border border-outline-variant rounded-xl p-4 flex flex-col gap-3">
        <div className="flex items-center gap-2">
          <History size={15} className="text-on-surface-variant" aria-hidden="true" />
          <h4 className="text-xs font-semibold text-on-surface">Riwayat Sesi Stock Opname Terakhir</h4>
        </div>

        {loadingSessions ? (
          <div className="text-xs text-on-surface-variant py-3">Memuat riwayat opname...</div>
        ) : sessions.length === 0 ? (
          <div className="text-xs text-on-surface-variant py-3">Belum ada sesi stock opname tersimpan.</div>
        ) : (
          <div className="flex flex-col divide-y divide-outline-variant/60">
            {sessions.slice(0, 8).map(s => (
              <div key={s.id} className="py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="min-w-0">
                  <div className="font-semibold text-on-surface flex items-center gap-2">
                    <span className="font-mono">{s.code}</span>
                    {s.note && <span className="text-on-surface-variant font-normal truncate">· {s.note}</span>}
                  </div>
                  <div className="text-[0.6875rem] text-on-surface-variant">
                    {formatDateTime(s.created_at)} · {s.created_by_name} · {s.total_items_counted} dihitung ({s.total_variance_items} selisih)
                  </div>
                </div>
                <div className="flex items-center gap-3 shrink-0">
                  <span
                    className={`font-mono font-semibold tabular-nums ${
                      s.total_variance_value < 0
                        ? 'text-error'
                        : s.total_variance_value > 0
                          ? 'text-success'
                          : 'text-on-surface-variant'
                    }`}
                  >
                    {formatRp(s.total_variance_value)}
                  </span>
                  <button
                    type="button"
                    disabled={loadingDetailId === s.id}
                    onClick={() => void handleOpenSessionDetail(s.id)}
                    className="px-2 py-1 rounded-md border border-outline-variant bg-surface-dim hover:bg-surface-container-high text-on-surface inline-flex items-center gap-1 cursor-pointer"
                  >
                    {loadingDetailId === s.id ? (
                      <Loader2 size={12} className="animate-spin" aria-hidden="true" />
                    ) : (
                      <Eye size={12} aria-hidden="true" />
                    )}
                    <span>Detail</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Confirmation Modal */}
      <ModalDialog
        id="opname-confirm-dialog"
        open={confirmOpen}
        onClose={() => { if (!committing) setConfirmOpen(false); }}
        title="Konfirmasi Simpan Stock Opname"
        icon={<AlertTriangle size={18} className="text-warning" aria-hidden="true" />}
        dismissible={!committing}
        maxWidth="36rem"
        footer={
          <>
            <button
              type="button"
              disabled={committing}
              onClick={() => setConfirmOpen(false)}
              className="px-4 py-2 rounded-lg border border-outline-variant bg-surface-container-highest text-on-surface text-xs font-semibold cursor-pointer"
            >
              Batal
            </button>
            <button
              id="btn-confirm-opname-commit"
              type="button"
              disabled={committing}
              onClick={() => void handleCommit()}
              className="px-4 py-2 rounded-lg bg-primary hover:bg-primary-hover text-on-primary text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {committing ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : null}
              <span>{committing ? 'Menyimpan...' : 'Ya, Terapkan Stok'}</span>
            </button>
          </>
        }
      >
        <div className="flex flex-col gap-3 text-xs">
          {submitError && (
            <div role="alert" className="p-2.5 rounded-lg bg-error-container text-on-error-container border border-error/25">
              {submitError}
            </div>
          )}
          <p className="text-on-surface-variant">
            Anda akan menyimpan hasil hitung fisik untuk <strong>{computedSummary.countedEntries.length} produk</strong>.{' '}
            <strong>{varianceOnlyEntries.length} produk</strong> memiliki selisih dan stoknya akan diperbarui otomatis dengan total estimasi selisih modal{' '}
            <strong className="font-mono">{formatRp(computedSummary.totalVarianceValue)}</strong>.
          </p>
          {varianceOnlyEntries.length > 0 && (
            <div className="max-h-56 overflow-y-auto border border-outline-variant rounded-lg divide-y divide-outline-variant/60 bg-surface-dim">
              {varianceOnlyEntries.slice(0, 40).map(e => (
                <div key={e.product.id} className="px-3 py-2 flex items-center justify-between gap-2">
                  <span className="truncate font-medium text-on-surface">{e.product.name}</span>
                  <span className="font-mono tabular-nums shrink-0">
                    {e.systemQty} → {e.physicalQty}{' '}
                    <span className={e.varianceQty < 0 ? 'text-error font-semibold' : 'text-success font-semibold'}>
                      ({e.varianceQty > 0 ? `+${e.varianceQty}` : e.varianceQty})
                    </span>
                  </span>
                </div>
              ))}
              {varianceOnlyEntries.length > 40 && (
                <div className="px-3 py-2 text-center text-on-surface-variant">
                  ... dan {varianceOnlyEntries.length - 40} produk berselisih lainnya.
                </div>
              )}
            </div>
          )}
        </div>
      </ModalDialog>

      {/* Session Detail Modal */}
      <ModalDialog
        id="opname-detail-dialog"
        open={Boolean(detailModal)}
        onClose={() => setDetailModal(null)}
        title={detailModal ? `Detail Opname ${detailModal.session.code}` : 'Detail Opname'}
        icon={<ClipboardCheck size={18} aria-hidden="true" />}
        maxWidth="38rem"
      >
        {detailModal && (
          <div className="flex flex-col gap-3 text-xs">
            <div className="text-on-surface-variant">
              {formatDateTime(detailModal.session.created_at)} · Oleh {detailModal.session.created_by_name}
              {detailModal.session.note ? ` · "${detailModal.session.note}"` : ''}
            </div>
            <div className="max-h-72 overflow-auto border border-outline-variant rounded-lg">
              <table className="w-full text-left border-collapse">
                <thead className="sticky top-0 bg-surface-container border-b border-outline-variant text-on-surface-variant">
                  <tr>
                    <th className="py-2 px-3 font-semibold">Produk</th>
                    <th className="py-2 px-3 font-semibold text-right">Sistem</th>
                    <th className="py-2 px-3 font-semibold text-right">Fisik</th>
                    <th className="py-2 px-3 font-semibold text-right">Selisih</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-outline-variant/60">
                  {detailModal.items.map(item => (
                    <tr key={item.id}>
                      <td className="py-2 px-3">
                        <div className="font-medium text-on-surface">{item.product_name_snapshot}</div>
                        <div className="text-[0.6875rem] font-mono text-on-surface-variant">{item.product_barcode_snapshot}</div>
                      </td>
                      <td className="py-2 px-3 text-right font-mono tabular-nums">{item.system_qty}</td>
                      <td className="py-2 px-3 text-right font-mono tabular-nums">{item.physical_qty}</td>
                      <td className={`py-2 px-3 text-right font-mono font-semibold tabular-nums ${item.variance_qty < 0 ? 'text-error' : item.variance_qty > 0 ? 'text-success' : 'text-on-surface-variant'}`}>
                        {item.variance_qty > 0 ? `+${item.variance_qty}` : item.variance_qty}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </ModalDialog>
    </div>
  );
}
