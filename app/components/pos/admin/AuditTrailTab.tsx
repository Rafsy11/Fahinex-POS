"use client";

import React, { useState, useCallback, useEffect } from 'react';
import {
  ShieldCheck,
  Search,
  RefreshCw,
  Download,
  CheckCircle2,
  XCircle,
  ChevronLeft,
  ChevronRight,
  Loader2,
  Eye,
} from 'lucide-react';
import ModalDialog from '@/components/ui/ModalDialog';
import { useDeferredEffect } from '@/lib/useDeferredEffect';
import { jakartaDate } from '@/lib/date';
import { downloadServerFile } from '@/lib/download-file';
import { extractApiError } from '@/lib/api/client';

const PAGE_SIZE = 30;
const SEARCH_DEBOUNCE_MS = 350;

const ACTION_LABELS: Record<string, string> = {
  login_success: 'Login Berhasil',
  login_failed: 'Login Gagal',
  logout: 'Logout',
  product_create: 'Tambah Produk',
  product_update: 'Ubah Produk',
  product_image_update: 'Ubah Gambar Produk',
  product_image_delete: 'Hapus Gambar Produk',
  product_delete: 'Nonaktifkan Produk',
  sale_create: 'Transaksi Kasir',
  sale_cancel: 'Batal Transaksi Pending',
  sale_void: 'Void / Retur Transaksi',
  cash_movement_create: 'Kas Masuk/Keluar Shift',
  stock_adjust: 'Penyesuaian Stok',
  stock_opname_commit: 'Stock Opname Massal',
  float_adjust: 'Ubah Modal Shift',
  transaction_create: 'Transaksi Digital',
  transaction_manual_confirm: 'Konfirmasi Manual',
  closing_perform: 'Tutup Shift',
  store_settings_update: 'Ubah Pengaturan Toko',
  staff_create: 'Tambah Karyawan',
  staff_update: 'Ubah Karyawan',
  products_csv_import: 'Impor Katalog Produk',
  tenant_signup: 'Daftar Toko',
  outlet_create: 'Tambah Cabang',
  outlet_update: 'Ubah Cabang',
  outlet_switch: 'Pindah Cabang',
  tenant_data_export: 'Ekspor Data Toko',
  tenant_close_account: 'Tutup Akun Toko',
  loyalty_customer_create: 'Tambah Member',
  loyalty_customer_update: 'Ubah Member',
  loyalty_customer_deactivate: 'Nonaktifkan Member',
  loyalty_program_update: 'Ubah Program Stempel',
  opex_create: 'Catat Biaya Operasional',
  opex_delete: 'Hapus Biaya Operasional',
  password_reset_request: 'Minta Reset Password',
  password_reset_complete: 'Reset Password Selesai',
  platform_tenant_update: 'Update Paket SaaS',
  platform_reset_link_created: 'Buat Link Reset Admin',
  plan_quota_blocked: 'Batas Kuota Paket',
  desktop_grant_issued: 'Pairing Desktop Dibuat',
  desktop_grant_exchanged: 'Pairing Desktop Berhasil',
  desktop_grant_exchange_failed: 'Pairing Desktop Gagal',
  warehouse_restock: 'Barang Masuk Gudang',
  warehouse_product_create: 'Produk Baru Gudang',
  discount_proposal_create: 'Ajukan Diskon Gudang',
  discount_proposal_approve: 'Setujui Diskon Gudang',
  discount_proposal_reject: 'Tolak Diskon Gudang',
  session_revoked_single_device: 'Sesi Lama Dicabut',
  logout_blocked_open_shift: 'Logout Ditolak (Shift Aktif)',
  support_report_submitted: 'Laporan Dukungan Dikirim',
};

const CATEGORY_OPTIONS = [
  { id: 'all', label: 'Semua Aktivitas' },
  { id: 'security', label: 'Keamanan & Akses' },
  { id: 'sales', label: 'Transaksi & Void' },
  { id: 'stock', label: 'Produk & Stok' },
  { id: 'finance', label: 'Shift & Keuangan' },
  { id: 'settings', label: 'Pengaturan & Cabang' },
] as const;

interface AuditLogRow {
  id: number | string;
  action: string;
  status: 'success' | 'failed';
  resource_type: string | null;
  resource_id: string | null;
  ip_address: string | null;
  user_agent: string | null;
  metadata: Record<string, unknown> | null;
  error_message: string | null;
  created_at: string;
  actor_name: string | null;
  actor_username: string | null;
  actor_role: string | null;
}

interface AuditTrailTabProps {
  onToast: (msg: string, type: 'success' | 'error' | 'info') => void;
}

function formatActionLabel(action: string): string {
  return ACTION_LABELS[action] ?? action.replaceAll('_', ' ');
}

function formatTimestamp(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  return `${dt.toLocaleDateString('id-ID', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'Asia/Jakarta',
  })} ${dt.toLocaleTimeString('id-ID', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Jakarta',
  })}`;
}

function buildMetadataHighlights(row: AuditLogRow): Array<{ label: string; value: string }> {
  const meta = row.metadata;
  if (!meta || typeof meta !== 'object') return [];
  const highlights: Array<{ label: string; value: string }> = [];
  const pushNum = (key: string, label: string, prefix = 'Rp ') => {
    const val = meta[key];
    if (typeof val === 'number' && Number.isFinite(val)) {
      highlights.push({
        label,
        value: prefix ? `${prefix}${Math.round(val).toLocaleString('id-ID')}` : val.toLocaleString('id-ID'),
      });
    }
  };
  const pushStr = (key: string, label: string) => {
    const val = meta[key];
    if (typeof val === 'string' && val.trim()) {
      highlights.push({ label, value: val.trim() });
    }
  };

  pushStr('name', 'Nama');
  pushStr('product_name', 'Produk');
  pushStr('barcode', 'Barcode');
  pushStr('tenant_slug', 'Toko');
  pushStr('outlet_name', 'Cabang');
  pushStr('ticket_ref', 'Tiket');
  pushStr('username', 'Akun');
  pushStr('transaction_code', 'Kode Transaksi');
  pushNum('total_amount', 'Total Transaksi');
  pushNum('expectedCash', 'Kas Sistem');
  pushNum('actualCash', 'Kas Fisik');
  pushNum('cashDifference', 'Selisih Kas');
  pushStr('reason', 'Alasan');
  pushStr('code', 'Kode Sesi');
  pushNum('total_items_counted', 'Item Dihitung', '');
  pushNum('total_variance_items', 'Item Selisih', '');
  pushNum('created', 'Produk Baru', '');
  pushNum('updated', 'Produk Diperbarui', '');
  return highlights;
}

/**
 * Owner-only operational & security Audit Trail viewer backed by `core.audit_logs` under PostgreSQL RLS.
 *
 * @param props.onToast Toast notification callback
 * @example <AuditTrailTab onToast={showToast} />
 */
export default function AuditTrailTab({ onToast }: AuditTrailTabProps) {
  const todayStr = jakartaDate();
  const [category, setCategory] = useState<string>('all');
  const [status, setStatus] = useState<string>('all');
  const [startDate, setStartDate] = useState<string>('');
  const [endDate, setEndDate] = useState<string>('');
  const [searchInput, setSearchInput] = useState<string>('');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [offset, setOffset] = useState<number>(0);

  const [items, setItems] = useState<AuditLogRow[]>([]);
  const [total, setTotal] = useState<number>(0);
  const [loading, setLoading] = useState<boolean>(true);
  const [exporting, setExporting] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [selectedRow, setSelectedRow] = useState<AuditLogRow | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => {
      setSearchQuery(searchInput.trim());
      setOffset(0);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const buildQueryParams = useCallback(
    (includePaging: boolean) => {
      const qs = new URLSearchParams();
      if (category !== 'all') qs.set('category', category);
      if (status !== 'all') qs.set('status', status);
      if (startDate) qs.set('startDate', startDate);
      if (endDate) qs.set('endDate', endDate);
      if (searchQuery) qs.set('search', searchQuery);
      if (includePaging) {
        qs.set('limit', String(PAGE_SIZE));
        qs.set('offset', String(offset));
      }
      return qs;
    },
    [category, status, startDate, endDate, searchQuery, offset]
  );

  const fetchLogs = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setErrorMsg('');
      try {
        const qs = buildQueryParams(true);
        const res = await fetch(`/api/audit-logs?${qs.toString()}`, { signal });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) {
          setErrorMsg(extractApiError(body, 'Gagal memuat log audit.').message);
          return;
        }
        setItems(Array.isArray(body.items) ? body.items : []);
        setTotal(Number(body.total || 0));
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setErrorMsg('Koneksi bermasalah saat memuat log audit.');
      } finally {
        setLoading(false);
      }
    },
    [buildQueryParams]
  );

  useDeferredEffect(() => {
    const controller = new AbortController();
    void fetchLogs(controller.signal);
    return () => controller.abort();
  }, [fetchLogs]);

  const handleExportCsv = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const qs = buildQueryParams(false);
      qs.set('format', 'csv');
      const result = await downloadServerFile(
        `/api/audit-logs?${qs.toString()}`,
        `Log_Audit_Fahinex_${jakartaDate()}.csv`
      );
      if (!result.ok) {
        onToast(result.error, 'error');
      } else {
        onToast('Log audit CSV berhasil diunduh.', 'success');
      }
    } finally {
      setExporting(false);
    }
  };

  const pageStart = total === 0 ? 0 : offset + 1;
  const pageEnd = Math.min(total, offset + items.length);
  const canPrev = offset > 0;
  const canNext = offset + PAGE_SIZE < total;

  return (
    <section
      id="audit-trail-tab"
      aria-labelledby="audit-trail-heading"
      className="flex-1 min-w-0 flex flex-col gap-4 h-full overflow-hidden"
    >
      <div className="bg-surface-container border border-outline-variant rounded-xl p-4 flex flex-col gap-3 shrink-0">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-2.5 min-w-0">
            <ShieldCheck size={18} className="text-signal-teal shrink-0 mt-0.5" aria-hidden="true" />
            <div className="min-w-0">
              <h2 id="audit-trail-heading" className="text-base font-heading font-semibold text-on-surface">
                Log Audit &amp; Aktivitas Toko
              </h2>
              <p className="text-xs text-on-surface-variant mt-0.5">
                Rekaman keamanan login, tutup shift, selisih kas, void transaksi, dan perubahan stok (Owner).
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void fetchLogs()}
              disabled={loading}
              aria-label="Muat ulang log audit"
              className="min-w-[var(--target-size)] min-h-[var(--target-size)] p-2 inline-flex items-center justify-center rounded-lg border border-outline-variant bg-surface-dim text-on-surface-variant hover:text-on-surface cursor-pointer transition-colors"
            >
              <RefreshCw size={15} className={loading ? 'animate-spin' : ''} aria-hidden="true" />
            </button>
            <button
              id="btn-export-audit-csv"
              type="button"
              onClick={() => void handleExportCsv()}
              disabled={exporting || total === 0}
              className="px-3 py-2 rounded-lg bg-primary hover:bg-primary-hover text-on-primary text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {exporting ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <Download size={14} aria-hidden="true" />}
              <span>Ekspor CSV</span>
            </button>
          </div>
        </div>

        <search className="pt-3 border-t border-outline-variant/60">
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-12 gap-2.5">
            <div className="xl:col-span-4 relative">
              <label htmlFor="audit-search-input" className="sr-only">
                Cari log audit
              </label>
              <Search
                size={14}
                className="absolute left-3 top-1/2 -translate-y-1/2 text-on-surface-variant pointer-events-none"
                aria-hidden="true"
              />
              <input
                id="audit-search-input"
                type="search"
                value={searchInput}
                onChange={e => setSearchInput(e.target.value)}
                placeholder="Cari pelaku, kode transaksi, atau keterangan..."
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                className="w-full bg-surface-dim border border-outline-variant rounded-lg pl-8 pr-3 py-2 text-xs text-on-surface focus:border-primary outline-none"
              />
            </div>

            <div className="xl:col-span-3">
              <label htmlFor="audit-category-select" className="sr-only">
                Filter kategori
              </label>
              <select
                id="audit-category-select"
                value={category}
                onChange={e => {
                  setCategory(e.target.value);
                  setOffset(0);
                }}
                className="w-full bg-surface-dim border border-outline-variant rounded-lg px-3 py-2 text-xs text-on-surface focus:border-primary outline-none"
              >
                {CATEGORY_OPTIONS.map(opt => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="xl:col-span-2">
              <label htmlFor="audit-status-select" className="sr-only">
                Filter status
              </label>
              <select
                id="audit-status-select"
                value={status}
                onChange={e => {
                  setStatus(e.target.value);
                  setOffset(0);
                }}
                className="w-full bg-surface-dim border border-outline-variant rounded-lg px-3 py-2 text-xs text-on-surface focus:border-primary outline-none"
              >
                <option value="all">Semua Status</option>
                <option value="success">Berhasil</option>
                <option value="failed">Gagal</option>
              </select>
            </div>

            <div className="xl:col-span-3 flex items-center gap-1.5 bg-surface-dim border border-outline-variant rounded-lg px-2 py-1.5">
              <input
                id="audit-start-date"
                type="date"
                aria-label="Tanggal mulai audit"
                max={endDate || todayStr}
                value={startDate}
                onChange={e => {
                  setStartDate(e.target.value);
                  setOffset(0);
                }}
                className="min-w-0 flex-1 bg-transparent text-xs font-mono text-on-surface outline-none"
              />
              <span className="text-on-surface-variant text-xs">–</span>
              <input
                id="audit-end-date"
                type="date"
                aria-label="Tanggal akhir audit"
                min={startDate || undefined}
                max={todayStr}
                value={endDate}
                onChange={e => {
                  setEndDate(e.target.value);
                  setOffset(0);
                }}
                className="min-w-0 flex-1 bg-transparent text-xs font-mono text-on-surface outline-none"
              />
            </div>
          </div>
        </search>
      </div>

      {errorMsg && (
        <div role="alert" className="bg-error-container text-on-error-container border border-error/25 rounded-lg p-3 text-xs shrink-0">
          {errorMsg}
        </div>
      )}

      <div className="flex-1 min-h-0 flex flex-col bg-surface-container-lowest border border-outline-variant rounded-xl overflow-hidden">
        <div
          tabIndex={0}
          role="region"
          aria-labelledby="audit-trail-heading"
          className="flex-1 overflow-auto @container"
        >
          <table className="block @2xl:table w-full text-left text-xs border-collapse">
            <thead className="sticky top-0 z-10 bg-surface-container text-on-surface-variant border-b border-outline-variant hidden @2xl:table-header-group">
              <tr>
                <th scope="col" className="py-2.5 px-3 font-semibold whitespace-nowrap">Waktu (WIB)</th>
                <th scope="col" className="py-2.5 px-3 font-semibold">Aktivitas</th>
                <th scope="col" className="py-2.5 px-3 font-semibold">Pelaku</th>
                <th scope="col" className="py-2.5 px-3 font-semibold">Status</th>
                <th scope="col" className="py-2.5 px-3 font-semibold">Ringkasan</th>
                <th scope="col" className="py-2.5 px-3 font-semibold text-right">Detail</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-outline-variant/60 block @2xl:table-row-group">
              {loading && items.length === 0 ? (
                <tr className="block @2xl:table-row">
                  <td colSpan={6} className="block @2xl:table-cell py-10 text-center text-on-surface-variant">
                    <Loader2 size={18} className="animate-spin inline-block mr-2 align-middle" aria-hidden="true" />
                    Memuat log audit...
                  </td>
                </tr>
              ) : items.length === 0 ? (
                <tr className="block @2xl:table-row">
                  <td colSpan={6} className="block @2xl:table-cell py-10 text-center text-on-surface-variant">
                    Tidak ada log audit yang cocok dengan filter saat ini.
                  </td>
                </tr>
              ) : (
                items.map(row => {
                  const highlights = buildMetadataHighlights(row);
                  const summary =
                    highlights.length > 0
                      ? highlights
                          .slice(0, 2)
                          .map(h => `${h.label}: ${h.value}`)
                          .join(' · ')
                      : row.error_message || row.resource_id || '-';
                  return (
                    <tr
                      key={row.id}
                      onClick={() => setSelectedRow(row)}
                      className="block @2xl:table-row p-3 @2xl:p-0 hover:bg-surface-container-high/40 transition-colors cursor-pointer"
                    >
                      <td className="flex @2xl:table-cell justify-between @2xl:py-2.5 @2xl:px-3 font-mono text-[0.6875rem] text-on-surface-variant whitespace-nowrap">
                        <span className="font-semibold text-on-surface @2xl:hidden">Waktu</span>
                        <span>{formatTimestamp(row.created_at)}</span>
                      </td>
                      <td className="flex @2xl:table-cell justify-between @2xl:py-2.5 @2xl:px-3 mt-1 @2xl:mt-0 font-semibold text-on-surface">
                        <span className="font-normal text-on-surface-variant @2xl:hidden">Aktivitas</span>
                        <span>{formatActionLabel(row.action)}</span>
                      </td>
                      <td className="flex @2xl:table-cell justify-between @2xl:py-2.5 @2xl:px-3 mt-1 @2xl:mt-0 text-on-surface">
                        <span className="text-on-surface-variant @2xl:hidden">Pelaku</span>
                        <span>
                          {row.actor_name || row.actor_username || 'Sistem'}
                          {row.actor_role ? (
                            <span className="ml-1.5 text-[0.625rem] uppercase text-on-surface-variant font-mono">
                              {row.actor_role}
                            </span>
                          ) : null}
                        </span>
                      </td>
                      <td className="flex @2xl:table-cell justify-between items-center @2xl:py-2.5 @2xl:px-3 mt-1 @2xl:mt-0">
                        <span className="text-on-surface-variant @2xl:hidden">Status</span>
                        {row.status === 'success' ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[0.6875rem] font-semibold bg-success-container text-on-success-container border-success/25">
                            <CheckCircle2 size={11} aria-hidden="true" /> Berhasil
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[0.6875rem] font-semibold bg-error-container text-on-error-container border-error/25">
                            <XCircle size={11} aria-hidden="true" /> Gagal
                          </span>
                        )}
                      </td>
                      <td className="flex @2xl:table-cell justify-between gap-3 @2xl:py-2.5 @2xl:px-3 mt-1 @2xl:mt-0 text-on-surface-variant max-w-full @2xl:max-w-[260px]">
                        <span className="@2xl:hidden shrink-0">Ringkasan</span>
                        <span className="truncate font-mono text-[0.6875rem]" title={summary}>
                          {summary}
                        </span>
                      </td>
                      <td className="hidden @2xl:table-cell py-2.5 px-3 text-right">
                        <button
                          type="button"
                          onClick={e => {
                            e.stopPropagation();
                            setSelectedRow(row);
                          }}
                          aria-label="Lihat detail log audit"
                          className="p-1.5 rounded-md hover:bg-surface-container-high text-on-surface-variant hover:text-on-surface cursor-pointer"
                        >
                          <Eye size={14} aria-hidden="true" />
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        <footer className="px-4 py-2.5 border-t border-outline-variant bg-surface-container flex items-center justify-between gap-3 text-xs text-on-surface-variant shrink-0">
          <span className="font-mono tabular-nums">
            {total === 0 ? '0 entri' : `Menampilkan ${pageStart}–${pageEnd} dari ${total.toLocaleString('id-ID')}`}
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={!canPrev || loading}
              onClick={() => setOffset(prev => Math.max(0, prev - PAGE_SIZE))}
              aria-label="Halaman sebelumnya"
              className="p-1.5 rounded-lg border border-outline-variant bg-surface-dim text-on-surface disabled:opacity-40 cursor-pointer"
            >
              <ChevronLeft size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              disabled={!canNext || loading}
              onClick={() => setOffset(prev => prev + PAGE_SIZE)}
              aria-label="Halaman berikutnya"
              className="p-1.5 rounded-lg border border-outline-variant bg-surface-dim text-on-surface disabled:opacity-40 cursor-pointer"
            >
              <ChevronRight size={14} aria-hidden="true" />
            </button>
          </div>
        </footer>
      </div>

      <ModalDialog
        id="audit-log-detail-dialog"
        open={Boolean(selectedRow)}
        onClose={() => setSelectedRow(null)}
        title={selectedRow ? formatActionLabel(selectedRow.action) : 'Detail Audit'}
        icon={<ShieldCheck size={18} aria-hidden="true" />}
        maxWidth="36rem"
      >
        {selectedRow && (
          <div className="flex flex-col gap-3 text-xs">
            <dl className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 bg-surface-dim border border-outline-variant rounded-lg p-3">
              <div>
                <dt className="text-on-surface-variant text-[0.6875rem]">Waktu (WIB)</dt>
                <dd className="font-mono text-on-surface mt-0.5">{formatTimestamp(selectedRow.created_at)}</dd>
              </div>
              <div>
                <dt className="text-on-surface-variant text-[0.6875rem]">Pelaku</dt>
                <dd className="text-on-surface font-medium mt-0.5">
                  {selectedRow.actor_name || selectedRow.actor_username || 'Sistem'}
                  {selectedRow.actor_role ? ` (${selectedRow.actor_role})` : ''}
                </dd>
              </div>
              <div>
                <dt className="text-on-surface-variant text-[0.6875rem]">Kode Aksi</dt>
                <dd className="font-mono text-on-surface mt-0.5">{selectedRow.action}</dd>
              </div>
              <div>
                <dt className="text-on-surface-variant text-[0.6875rem]">Alamat IP</dt>
                <dd className="font-mono text-on-surface mt-0.5">{selectedRow.ip_address || '-'}</dd>
              </div>
              {selectedRow.resource_id && (
                <div className="sm:col-span-2">
                  <dt className="text-on-surface-variant text-[0.6875rem]">Resource</dt>
                  <dd className="font-mono text-on-surface mt-0.5 break-all">
                    {selectedRow.resource_type ? `${selectedRow.resource_type}: ` : ''}
                    {selectedRow.resource_id}
                  </dd>
                </div>
              )}
            </dl>

            {selectedRow.error_message && (
              <div className="p-3 rounded-lg bg-error-container text-on-error-container border border-error/25">
                <span className="font-semibold block mb-0.5">Pesan Error</span>
                <span>{selectedRow.error_message}</span>
              </div>
            )}

            {buildMetadataHighlights(selectedRow).length > 0 && (
              <div className="grid grid-cols-2 gap-2">
                {buildMetadataHighlights(selectedRow).map(item => (
                  <div key={item.label} className="p-2.5 rounded-lg bg-surface-container border border-outline-variant">
                    <span className="text-[0.6875rem] text-on-surface-variant block">{item.label}</span>
                    <span className="font-mono font-semibold text-on-surface">{item.value}</span>
                  </div>
                ))}
              </div>
            )}

            {selectedRow.metadata && (
              <div>
                <span className="text-[0.6875rem] font-semibold text-on-surface-variant block mb-1">
                  Metadata Lengkap
                </span>
                <pre className="p-3 rounded-lg bg-surface-dim border border-outline-variant font-mono text-[0.6875rem] text-on-surface overflow-x-auto max-h-56">
                  {JSON.stringify(selectedRow.metadata, null, 2)}
                </pre>
              </div>
            )}
          </div>
        )}
      </ModalDialog>
    </section>
  );
}
