"use client";

import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Award,
  Banknote,
  CalendarClock,
  Edit2,
  Gift,
  Globe,
  History,
  Loader2,
  Package,
  Percent,
  Plus,
  RefreshCw,
  Save,
  Search,
  Settings2,
  Tag,
  Trash2,
} from 'lucide-react';
import ModalDialog from '@/components/ui/ModalDialog';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import ProductSearchCombobox from '@/components/ui/ProductSearchCombobox';
import { SkeletonTableRows } from '@/components/ui/Skeleton';
import { useDeferredEffect } from '@/lib/useDeferredEffect';
import { extractApiError } from '@/lib/api/client';
import { jakartaDate } from '@/lib/date';
import { sanitizeNumericFieldInput } from '@/lib/pos/product-input-validation';
import {
  type MemberBenefitRecord,
  type MemberBenefitScope,
  type MemberBenefitType,
  type MemberBenefitValueType,
} from '@/lib/loyalty/benefits';
import {
  DEFAULT_LOYALTY_PROGRAM,
  LOYALTY_SETTINGS_EVENT,
  LOYALTY_SETTINGS_STORAGE_KEY,
  formatPhoneDisplay,
  type LoyaltyCustomerRecord,
  type LoyaltyProgramConfig,
} from '@/lib/loyalty/whatsapp-receipt';

export const MEMBER_BENEFITS_EVENT = 'fahinex-member-benefits-updated';
const VALIDITY_PRESET_DAYS = [3, 7, 14, 30] as const;

interface CashbackLedgerRow {
  id: number;
  entry_type: 'earn' | 'redeem' | 'void_reversal' | 'manual_adjust';
  amount_delta: number;
  balance_after: number;
  note: string | null;
  actor_name: string;
  transaction_code: string | null;
  created_at: string;
}

interface CatalogProductOption {
  id: string;
  name: string;
  barcode?: string | null;
  category?: string | null;
  unit?: string | null;
  stock_qty?: string | number;
  sell_price?: string | number;
}

type BenefitRow = MemberBenefitRecord & {
  product_name?: string | null;
  created_at?: string;
};

function toDateInputValue(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return jakartaDate(d);
}

function formatValidityShort(startsAt?: string | null, expiresAt?: string | null): string {
  if (!startsAt && !expiresAt) return 'Tanpa batas';
  const fmt = (iso: string) =>
    new Date(iso).toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: '2-digit' });
  if (startsAt && expiresAt) return `${fmt(startsAt)} – ${fmt(expiresAt)}`;
  if (expiresAt) return `s/d ${fmt(expiresAt)}`;
  return `Mulai ${fmt(startsAt!)}`;
}

function isBenefitExpired(expiresAt?: string | null): boolean {
  if (!expiresAt) return false;
  const t = new Date(expiresAt).getTime();
  return Number.isFinite(t) && t < Date.now();
}

function benefitTypeLabel(t: MemberBenefitType): string {
  switch (t) {
    case 'member_discount':
      return 'Diskon Member';
    case 'cashback':
      return 'Cashback';
    case 'free_item':
      return 'Gratis Item';
  }
}

interface StampLedgerRow {
  id: number;
  entry_type: 'earn' | 'redeem' | 'void_reversal' | 'manual_adjust';
  stamps_delta: number;
  balance_after: number;
  note: string | null;
  actor_name: string;
  transaction_code: string | null;
  created_at: string;
}

interface LoyaltyMembersTabProps {
  onToast: (msg: string, type: 'success' | 'error' | 'info') => void;
  canEditProgram?: boolean;
}

const SEARCH_DEBOUNCE_MS = 300;

function formatLedgerType(type: StampLedgerRow['entry_type']): string {
  switch (type) {
    case 'earn':
      return 'Transaksi';
    case 'redeem':
      return 'Tukar Hadiah';
    case 'void_reversal':
      return 'Pembatalan';
    case 'manual_adjust':
      return 'Penyesuaian';
    default:
      return type;
  }
}

/**
 * Owner back-office tab for managing non-debt Loyalty Stamp members,
 * viewing append-only stamp audit ledgers, and configuring store stamp rules.
 *
 * @param props.onToast - App-level toast handler.
 * @example
 * <LoyaltyMembersTab onToast={showToast} />
 */
export default function LoyaltyMembersTab({
  onToast,
  canEditProgram = true,
}: LoyaltyMembersTabProps) {
  const [activeSubTab, setActiveSubTab] = useState<'members' | 'benefits'>('members');
  const [program, setProgram] = useState<LoyaltyProgramConfig>(DEFAULT_LOYALTY_PROGRAM);
  const [programDraft, setProgramDraft] = useState<LoyaltyProgramConfig>(DEFAULT_LOYALTY_PROGRAM);
  const [programTargetStr, setProgramTargetStr] = useState(String(DEFAULT_LOYALTY_PROGRAM.stamps_target));
  const [programTargetWarn, setProgramTargetWarn] = useState<string | null>(null);
  const [programRewardWarn, setProgramRewardWarn] = useState<string | null>(null);
  const [programMinSpendWarn, setProgramMinSpendWarn] = useState<string | null>(null);
  const [programError, setProgramError] = useState('');
  const [savingProgram, setSavingProgram] = useState(false);
  const [showProgramModal, setShowProgramModal] = useState(false);

  const [customers, setCustomers] = useState<LoyaltyCustomerRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [search, setSearch] = useState('');

  // Benefit Member state (QA-05 — adopts DiscountsTab UX)
  const [benefits, setBenefits] = useState<BenefitRow[]>([]);
  const [loadingBenefits, setLoadingBenefits] = useState(false);
  const [catalogProducts, setCatalogProducts] = useState<CatalogProductOption[]>([]);
  const [showBenefitModal, setShowBenefitModal] = useState(false);
  const [editingBenefit, setEditingBenefit] = useState<BenefitRow | null>(null);
  const [benefitName, setBenefitName] = useState('');
  const [benefitType, setBenefitType] = useState<MemberBenefitType>('member_discount');
  const [benefitScope, setBenefitScope] = useState<MemberBenefitScope>('global');
  const [benefitValueType, setBenefitValueType] = useState<MemberBenefitValueType>('percentage');
  const [benefitValueStr, setBenefitValueStr] = useState('');
  const [benefitValueWarn, setBenefitValueWarn] = useState<string | null>(null);
  const [benefitMaxCashbackStr, setBenefitMaxCashbackStr] = useState('');
  const [benefitMaxCashbackWarn, setBenefitMaxCashbackWarn] = useState<string | null>(null);
  const [benefitMinPurchaseStr, setBenefitMinPurchaseStr] = useState('0');
  const [benefitMinPurchaseWarn, setBenefitMinPurchaseWarn] = useState<string | null>(null);
  const [benefitTargetProduct, setBenefitTargetProduct] = useState<CatalogProductOption | null>(null);
  const [benefitTargetCategory, setBenefitTargetCategory] = useState('');
  const [benefitFreeProduct, setBenefitFreeProduct] = useState<CatalogProductOption | null>(null);
  const [benefitFreeQtyStr, setBenefitFreeQtyStr] = useState('1');
  const [benefitFreeQtyWarn, setBenefitFreeQtyWarn] = useState<string | null>(null);
  const [benefitStampsCostStr, setBenefitStampsCostStr] = useState('0');
  const [benefitStampsCostWarn, setBenefitStampsCostWarn] = useState<string | null>(null);
  const [benefitStartsDate, setBenefitStartsDate] = useState('');
  const [benefitExpiresDate, setBenefitExpiresDate] = useState('');
  const [benefitIsActive, setBenefitIsActive] = useState(true);
  const [benefitFormError, setBenefitFormError] = useState('');
  const [savingBenefit, setSavingBenefit] = useState(false);
  const [benefitDeleteTarget, setBenefitDeleteTarget] = useState<BenefitRow | null>(null);
  const [deletingBenefit, setDeletingBenefit] = useState(false);

  // Add Member modal
  const [showAddModal, setShowAddModal] = useState(false);
  const [newName, setNewName] = useState('');
  const [newPhone, setNewPhone] = useState('');
  const [addingMember, setAddingMember] = useState(false);
  const [addError, setAddError] = useState('');

  // Detail & manual stamp adjust modal
  const [detailMember, setDetailMember] = useState<LoyaltyCustomerRecord | null>(null);
  const [detailLedger, setDetailLedger] = useState<StampLedgerRow[]>([]);
  const [detailCashbackLedger, setDetailCashbackLedger] = useState<CashbackLedgerRow[]>([]);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [adjustDelta, setAdjustDelta] = useState('1');
  const [adjustDeltaWarn, setAdjustDeltaWarn] = useState<string | null>(null);
  const [adjustNote, setAdjustNote] = useState('');
  const [adjusting, setAdjusting] = useState(false);

  // Deactivate confirm
  const [deleteTarget, setDeleteTarget] = useState<LoyaltyCustomerRecord | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [pendingToggleBenefit, setPendingToggleBenefit] = useState<BenefitRow | null>(null);
  const [togglingBenefit, setTogglingBenefit] = useState(false);
  const [pendingSaveProgram, setPendingSaveProgram] = useState(false);
  const [pendingManualAdjust, setPendingManualAdjust] = useState<{
    delta: number;
    note: string;
  } | null>(null);

  const availableCategories = React.useMemo(() => {
    const set = new Set<string>();
    for (const p of catalogProducts) {
      if (p.category && p.category.trim()) set.add(p.category.trim());
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'id'));
  }, [catalogProducts]);

  const fetchProgram = useCallback(async () => {
    setProgramError('');
    try {
      const res = await fetch('/api/loyalty/settings', { cache: 'no-store' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setProgramError(extractApiError(data, 'Gagal memuat aturan program stempel.').message);
        return;
      }
      if (data.program) {
        setProgram(data.program);
        setProgramDraft(data.program);
      }
    } catch {
      setProgramError('Koneksi bermasalah saat memuat aturan stempel.');
    }
  }, []);

  const fetchCustomers = useCallback(async (q = '') => {
    setLoading(true);
    setLoadError('');
    try {
      const url = q.trim()
        ? `/api/customers?search=${encodeURIComponent(q.trim())}&limit=100`
        : '/api/customers?limit=100';
      const res = await fetch(url, { cache: 'no-store' });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setCustomers(Array.isArray(data.items) ? data.items : []);
      } else {
        const msg = extractApiError(data, 'Gagal memuat data member.').message;
        setLoadError(msg);
        onToast(msg, 'error');
      }
    } catch {
      const msg = 'Koneksi bermasalah saat memuat member.';
      setLoadError(msg);
      onToast(msg, 'error');
    } finally {
      setLoading(false);
    }
  }, [onToast]);

  const fetchBenefits = useCallback(async () => {
    setLoadingBenefits(true);
    try {
      const res = await fetch('/api/loyalty/benefits', { cache: 'no-store' });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setBenefits(Array.isArray(data.items) ? data.items : []);
      } else {
        onToast(extractApiError(data, 'Gagal memuat benefit member.').message, 'error');
      }
    } catch {
      onToast('Koneksi bermasalah saat memuat benefit member.', 'error');
    } finally {
      setLoadingBenefits(false);
    }
  }, [onToast]);

  const fetchCatalogProducts = useCallback(async () => {
    try {
      const res = await fetch('/api/products?limit=1000', { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        setCatalogProducts(Array.isArray(data.items) ? data.items : []);
      }
    } catch {
      // non-fatal fallback
    }
  }, []);

  useDeferredEffect(() => {
    void fetchProgram();
    void fetchCustomers('');
    void fetchBenefits();
    void fetchCatalogProducts();
  }, [fetchProgram, fetchCustomers, fetchBenefits, fetchCatalogProducts]);

  const notifyBenefitsUpdated = useCallback(() => {
    window.dispatchEvent(new CustomEvent(MEMBER_BENEFITS_EVENT));
  }, []);

  const applyBenefitValidityPreset = (days: number | null) => {
    if (days === null) {
      setBenefitStartsDate('');
      setBenefitExpiresDate('');
      return;
    }
    const start = new Date();
    const end = new Date(start.getTime() + days * 86_400_000);
    setBenefitStartsDate(jakartaDate(start));
    setBenefitExpiresDate(jakartaDate(end));
  };

  const resetBenefitWarnings = () => {
    setBenefitValueWarn(null);
    setBenefitMaxCashbackWarn(null);
    setBenefitMinPurchaseWarn(null);
    setBenefitFreeQtyWarn(null);
    setBenefitStampsCostWarn(null);
    setBenefitFormError('');
  };

  const handleOpenAddBenefit = () => {
    setEditingBenefit(null);
    setBenefitName('');
    setBenefitType('member_discount');
    setBenefitScope('global');
    setBenefitValueType('percentage');
    setBenefitValueStr('');
    setBenefitMaxCashbackStr('');
    setBenefitMinPurchaseStr('0');
    setBenefitTargetProduct(null);
    setBenefitTargetCategory('');
    setBenefitFreeProduct(null);
    setBenefitFreeQtyStr('1');
    setBenefitStampsCostStr('0');
    setBenefitStartsDate('');
    setBenefitExpiresDate('');
    setBenefitIsActive(true);
    resetBenefitWarnings();
    setShowBenefitModal(true);
  };

  const handleOpenEditBenefit = (b: BenefitRow) => {
    setEditingBenefit(b);
    setBenefitName(b.name);
    setBenefitType(b.benefit_type);
    setBenefitScope(b.target_scope);
    setBenefitValueType(b.value_type);
    setBenefitValueStr(b.benefit_value > 0 ? String(b.benefit_value) : '');
    setBenefitMaxCashbackStr(
      b.max_cashback_amount !== null && b.max_cashback_amount !== undefined
        ? String(Math.round(Number(b.max_cashback_amount)))
        : ''
    );
    setBenefitMinPurchaseStr(String(Math.round(Number(b.min_purchase_amount || 0))));
    if (b.target_scope === 'product' && b.product_id) {
      setBenefitTargetProduct(
        catalogProducts.find(p => p.id === b.product_id) ?? {
          id: b.product_id,
          name: b.product_name || 'Produk dipilih',
        }
      );
    } else {
      setBenefitTargetProduct(null);
    }
    setBenefitTargetCategory(b.target_category || '');
    if (b.benefit_type === 'free_item' && b.free_product_id) {
      setBenefitFreeProduct(
        catalogProducts.find(p => p.id === b.free_product_id) ?? {
          id: b.free_product_id,
          name: b.free_product_name || 'Produk gratis',
        }
      );
    } else {
      setBenefitFreeProduct(null);
    }
    setBenefitFreeQtyStr(String(b.free_qty || 1));
    setBenefitStampsCostStr(String(b.stamps_cost || 0));
    setBenefitStartsDate(toDateInputValue(b.starts_at));
    setBenefitExpiresDate(toDateInputValue(b.expires_at));
    setBenefitIsActive(b.is_active);
    resetBenefitWarnings();
    setShowBenefitModal(true);
  };

  const handleSubmitBenefit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBenefitFormError('');
    if (
      benefitValueWarn ||
      benefitMaxCashbackWarn ||
      benefitMinPurchaseWarn ||
      benefitFreeQtyWarn ||
      benefitStampsCostWarn
    ) {
      setBenefitFormError('Perbaiki peringatan input angka terlebih dahulu.');
      return;
    }
    if (benefitName.trim().length < 2) {
      setBenefitFormError('Nama benefit minimal 2 karakter.');
      return;
    }
    if (benefitScope === 'product' && !benefitTargetProduct) {
      setBenefitFormError('Pilih produk target untuk scope produk.');
      return;
    }
    if (benefitScope === 'category' && !benefitTargetCategory.trim()) {
      setBenefitFormError('Pilih atau ketik kategori target.');
      return;
    }
    const parsedVal = Number(benefitValueStr.replace(',', '.')) || 0;
    if (benefitType !== 'free_item') {
      if (parsedVal <= 0) {
        setBenefitFormError('Nilai diskon / cashback harus lebih dari 0.');
        return;
      }
      if (benefitValueType === 'percentage' && parsedVal > 100) {
        setBenefitFormError('Persentase maksimal 100%.');
        return;
      }
    }
    if (benefitType === 'free_item' && !benefitFreeProduct) {
      setBenefitFormError('Pilih produk gratis untuk benefit item gratis.');
      return;
    }
    const startsIso = benefitStartsDate
      ? new Date(`${benefitStartsDate}T00:00:00+07:00`).toISOString()
      : null;
    const expiresIso = benefitExpiresDate
      ? new Date(`${benefitExpiresDate}T23:59:59+07:00`).toISOString()
      : null;
    if (startsIso && expiresIso && new Date(expiresIso).getTime() < new Date(startsIso).getTime()) {
      setBenefitFormError('Tanggal berakhir tidak boleh sebelum tanggal mulai.');
      return;
    }
    const payload = {
      name: benefitName.trim(),
      benefit_type: benefitType,
      target_scope: benefitScope,
      product_id: benefitScope === 'product' ? benefitTargetProduct?.id ?? null : null,
      target_category: benefitScope === 'category' ? benefitTargetCategory.trim() : null,
      value_type: benefitValueType,
      benefit_value: benefitType === 'free_item' ? 0 : parsedVal,
      max_cashback_amount:
        benefitType === 'cashback' && benefitMaxCashbackStr.trim() !== ''
          ? Math.max(0, Number(benefitMaxCashbackStr) || 0)
          : null,
      min_purchase_amount: Math.max(0, Number(benefitMinPurchaseStr) || 0),
      free_product_id: benefitType === 'free_item' ? benefitFreeProduct?.id ?? null : null,
      free_qty: benefitType === 'free_item' ? Math.max(1, parseInt(benefitFreeQtyStr, 10) || 1) : 1,
      stamps_cost: benefitType === 'free_item' ? Math.max(0, parseInt(benefitStampsCostStr, 10) || 0) : 0,
      is_active: benefitIsActive,
      starts_at: startsIso,
      expires_at: expiresIso,
    };

    setSavingBenefit(true);
    try {
      const url = editingBenefit
        ? `/api/loyalty/benefits/${editingBenefit.id}`
        : '/api/loyalty/benefits';
      const method = editingBenefit ? 'PATCH' : 'POST';
      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setBenefitFormError(extractApiError(data, 'Gagal menyimpan benefit member.').message);
        return;
      }
      setShowBenefitModal(false);
      onToast(
        editingBenefit ? 'Benefit member diperbarui.' : 'Benefit member berhasil ditambahkan.',
        'success'
      );
      notifyBenefitsUpdated();
      void fetchBenefits();
    } catch {
      setBenefitFormError('Koneksi bermasalah saat menyimpan benefit.');
    } finally {
      setSavingBenefit(false);
    }
  };

  const executeToggleBenefitActive = async (b: BenefitRow) => {
    setTogglingBenefit(true);
    try {
      const res = await fetch(`/api/loyalty/benefits/${b.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ is_active: !b.is_active }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        onToast(
          !b.is_active ? `"${b.name}" diaktifkan.` : `"${b.name}" dinonaktifkan.`,
          'success'
        );
        notifyBenefitsUpdated();
        void fetchBenefits();
      } else {
        onToast(extractApiError(data, 'Gagal mengubah status benefit.').message, 'error');
      }
    } catch {
      onToast('Koneksi bermasalah saat mengubah status benefit.', 'error');
    } finally {
      setTogglingBenefit(false);
      setPendingToggleBenefit(null);
    }
  };

  const handleConfirmDeleteBenefit = async () => {
    if (!benefitDeleteTarget) return;
    setDeletingBenefit(true);
    try {
      const res = await fetch(`/api/loyalty/benefits/${benefitDeleteTarget.id}`, {
        method: 'DELETE',
      });
      if (res.ok) {
        onToast(`Benefit "${benefitDeleteTarget.name}" dihapus.`, 'success');
        notifyBenefitsUpdated();
        void fetchBenefits();
      } else {
        onToast('Gagal menghapus benefit member.', 'error');
      }
    } catch {
      onToast('Koneksi bermasalah saat menghapus benefit.', 'error');
    } finally {
      setDeletingBenefit(false);
      setBenefitDeleteTarget(null);
    }
  };

  useEffect(() => {
    if (!search.trim()) return;
    const timer = setTimeout(() => {
      void fetchCustomers(search);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [search, fetchCustomers]);

  const executeSaveProgram = async () => {
    const targetNum = parseInt(programTargetStr, 10);
    setSavingProgram(true);
    try {
      const payload = { ...programDraft, stamps_target: targetNum };
      const res = await fetch('/api/loyalty/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.program) {
        const saved = data.program as LoyaltyProgramConfig;
        setProgram(saved);
        setProgramDraft(saved);
        setShowProgramModal(false);
        window.dispatchEvent(new CustomEvent<LoyaltyProgramConfig>(LOYALTY_SETTINGS_EVENT, { detail: saved }));
        try {
          localStorage.setItem(LOYALTY_SETTINGS_STORAGE_KEY, String(Date.now()));
        } catch {
          // Ignore storage write restrictions
        }
        onToast('Aturan program stempel berhasil disimpan.', 'success');
      } else {
        onToast(extractApiError(data, 'Gagal menyimpan aturan program stempel.').message, 'error');
      }
    } catch {
      onToast('Koneksi bermasalah saat menyimpan pengaturan.', 'error');
    } finally {
      setSavingProgram(false);
      setPendingSaveProgram(false);
    }
  };

  const handleSaveProgram = (e: React.FormEvent) => {
    e.preventDefault();
    if (programTargetWarn || programRewardWarn || programMinSpendWarn) {
      onToast('Perbaiki peringatan input angka pada aturan stempel terlebih dahulu.', 'error');
      return;
    }
    const targetNum = parseInt(programTargetStr, 10);
    if (!Number.isInteger(targetNum) || targetNum < 2 || targetNum > 50) {
      setProgramTargetWarn('Target stempel harus bilangan bulat antara 2 sampai 50.');
      return;
    }
    setPendingSaveProgram(true);
  };

  const handleCreateMember = async (e: React.FormEvent) => {
    e.preventDefault();
    setAddError('');
    setAddingMember(true);
    try {
      const res = await fetch('/api/customers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: newName.trim() || undefined,
          phone: newPhone.trim(),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.customer) {
        setShowAddModal(false);
        setNewName('');
        setNewPhone('');
        onToast(`Member "${data.customer.name}" berhasil didaftarkan.`, 'success');
        void fetchCustomers(search);
      } else {
        setAddError(extractApiError(data, 'Gagal mendaftarkan member baru.').message);
      }
    } catch {
      setAddError('Koneksi bermasalah saat menyimpan member.');
    } finally {
      setAddingMember(false);
    }
  };

  const openMemberDetail = async (member: LoyaltyCustomerRecord) => {
    setDetailMember(member);
    setDetailLedger([]);
    setDetailCashbackLedger([]);
    setAdjustDelta('1');
    setAdjustDeltaWarn(null);
    setAdjustNote('');
    setLoadingDetail(true);
    try {
      const res = await fetch(`/api/customers/${member.id}`, { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        if (data.customer) setDetailMember(data.customer);
        setDetailLedger(Array.isArray(data.ledger) ? data.ledger : []);
        setDetailCashbackLedger(Array.isArray(data.cashback_ledger) ? data.cashback_ledger : []);
      }
    } catch {
      onToast('Gagal memuat riwayat stempel member.', 'error');
    } finally {
      setLoadingDetail(false);
    }
  };

  const executeManualAdjust = async (delta: number, note: string) => {
    if (!detailMember) return;
    setAdjusting(true);
    try {
      const res = await fetch(`/api/customers/${detailMember.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          stamp_delta: delta,
          stamp_note: note || 'Penyesuaian manual pemilik',
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.customer) {
        onToast('Saldo stempel member diperbarui.', 'success');
        await openMemberDetail(data.customer);
        void fetchCustomers(search);
      } else {
        onToast(extractApiError(data, 'Gagal menyesuaikan stempel.').message, 'error');
      }
    } catch {
      onToast('Koneksi bermasalah saat menyesuaikan stempel.', 'error');
    } finally {
      setAdjusting(false);
      setPendingManualAdjust(null);
    }
  };

  const handleManualAdjust = (e: React.FormEvent) => {
    e.preventDefault();
    if (!detailMember) return;
    if (!/^-?\d+$/.test(adjustDelta.trim())) {
      setAdjustDeltaWarn('Masukkan bilangan bulat positif atau negatif (contoh: 1 atau -1).');
      return;
    }
    const delta = parseInt(adjustDelta.trim(), 10);
    if (!Number.isInteger(delta) || delta === 0 || delta < -50 || delta > 50) {
      setAdjustDeltaWarn('Perubahan stempel harus antara -50 sampai 50 dan selain 0.');
      return;
    }
    setAdjustDeltaWarn(null);
    setPendingManualAdjust({
      delta,
      note: adjustNote.trim() || 'Penyesuaian manual pemilik',
    });
  };

  const confirmDeactivate = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      const res = await fetch(`/api/customers/${deleteTarget.id}`, { method: 'DELETE' });
      if (res.ok) {
        onToast(`Member "${deleteTarget.name}" dinonaktifkan.`, 'success');
        void fetchCustomers(search);
      } else {
        onToast('Gagal menonaktifkan member.', 'error');
      }
    } catch {
      onToast('Koneksi bermasalah saat menonaktifkan member.', 'error');
    } finally {
      setDeleting(false);
      setDeleteTarget(null);
    }
  };

  const readyToRedeemCount = customers.filter(c => c.stamp_balance >= program.stamps_target).length;
  const totalActiveStamps = customers.reduce((acc, c) => acc + c.stamp_balance, 0);
  const activeBenefitsCount = benefits.filter(b => b.is_active && !isBenefitExpired(b.expires_at)).length;

  return (
    <section id="loyalty-members-tab" className="flex flex-col gap-4">
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 bg-surface-container border border-outline-variant p-4 rounded-xl">
        <div className="min-w-0">
          <h2 className="text-base sm:text-lg font-heading font-semibold tracking-tight text-on-surface">
            Member, Benefit &amp; Kartu Stempel
          </h2>
          <p className="text-xs text-on-surface-variant mt-0.5">
            Kelola direktori member, diskon khusus, cashback, item gratis, dan stempel belanja tanpa hutang/bon.
          </p>
        </div>

        <div className="flex flex-wrap sm:flex-nowrap items-center gap-2 shrink-0">
          {canEditProgram && (
            <button
              type="button"
              onClick={() => {
                setProgramDraft(program);
                setProgramTargetStr(String(program.stamps_target));
                setProgramTargetWarn(null);
                setProgramRewardWarn(null);
                setProgramMinSpendWarn(null);
                setShowProgramModal(true);
              }}
              className="px-3 py-2 rounded-lg bg-surface-container-low hover:bg-surface-container-high border border-outline-variant text-xs font-semibold text-on-surface inline-flex items-center gap-1.5 cursor-pointer transition-colors whitespace-nowrap shrink-0"
            >
              <Settings2 size={14} aria-hidden="true" />
              <span>Aturan Stempel</span>
            </button>
          )}
          {activeSubTab === 'members' ? (
            <button
              type="button"
              onClick={() => {
                setAddError('');
                setNewName('');
                setNewPhone('');
                setShowAddModal(true);
              }}
              className="px-3.5 py-2 rounded-lg bg-primary hover:bg-primary-hover text-on-primary text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-colors whitespace-nowrap shrink-0"
            >
              <Plus size={14} aria-hidden="true" />
              <span>Tambah Member</span>
            </button>
          ) : canEditProgram ? (
            <button
              type="button"
              onClick={handleOpenAddBenefit}
              className="px-3.5 py-2 rounded-lg bg-primary hover:bg-primary-hover text-on-primary text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-colors whitespace-nowrap shrink-0"
            >
              <Plus size={14} aria-hidden="true" />
              <span>Tambah Benefit</span>
            </button>
          ) : null}
        </div>
      </div>

      {/* Sub-Tabs */}
      <div
        role="tablist"
        aria-label="Navigasi member dan benefit"
        className="inline-flex w-fit items-center gap-1 rounded-xl border border-outline-variant bg-surface-container p-1"
      >
        <button
          id="loyalty-subtab-members"
          type="button"
          role="tab"
          aria-selected={activeSubTab === 'members'}
          onClick={() => setActiveSubTab('members')}
          className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold cursor-pointer transition-colors inline-flex items-center gap-1.5 ${
            activeSubTab === 'members'
              ? 'bg-surface-container-highest text-on-surface border border-outline'
              : 'text-on-surface-variant hover:text-on-surface border border-transparent'
          }`}
        >
          <Award size={14} aria-hidden="true" />
          <span>Daftar Member ({customers.length})</span>
        </button>
        <button
          id="loyalty-subtab-benefits"
          type="button"
          role="tab"
          aria-selected={activeSubTab === 'benefits'}
          onClick={() => setActiveSubTab('benefits')}
          className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold cursor-pointer transition-colors inline-flex items-center gap-1.5 ${
            activeSubTab === 'benefits'
              ? 'bg-surface-container-highest text-on-surface border border-outline'
              : 'text-on-surface-variant hover:text-on-surface border border-transparent'
          }`}
        >
          <Gift size={14} aria-hidden="true" />
          <span>Benefit Member ({activeBenefitsCount})</span>
        </button>
      </div>

      {/* KPI Strip + Active Rule Summary */}
      <div className="grid grid-cols-1 md:grid-cols-3 bg-surface-container border border-outline-variant rounded-xl divide-y md:divide-y-0 md:divide-x divide-outline-variant">
        <div className="p-4 flex flex-col gap-1">
          <span className="text-xs font-medium text-on-surface-variant">Total member aktif</span>
          <span className="font-mono text-xl font-bold text-on-surface tabular-nums">
            {customers.length.toLocaleString('id-ID')}
          </span>
          <span className="text-xs text-on-surface-variant">
            {readyToRedeemCount} member siap tukar hadiah
          </span>
        </div>

        <div className="p-4 flex flex-col gap-1">
          <span className="text-xs font-medium text-on-surface-variant">Stempel beredar</span>
          <span className="font-mono text-xl font-bold text-on-surface tabular-nums">
            {totalActiveStamps.toLocaleString('id-ID')}
          </span>
          <span className="text-xs text-on-surface-variant">
            Target tukar: {program.stamps_target} stempel
          </span>
        </div>

        <div className="p-4 flex flex-col gap-1">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-on-surface-variant">Aturan aktif</span>
            {programError ? (
              <span className="px-2 py-0.5 rounded text-[0.6875rem] font-semibold border bg-error-container text-on-error-container border-error/30">
                Gagal memuat
              </span>
            ) : (
              <span
                className={`px-2 py-0.5 rounded text-[0.6875rem] font-semibold border ${
                  program.enabled
                    ? 'bg-success-container text-on-success-container border-success/30'
                    : 'bg-surface-container-high text-on-surface-variant border-outline-variant'
                }`}
              >
                {program.enabled ? 'Aktif' : 'Nonaktif'}
              </span>
            )}
          </div>
          {programError ? (
            <>
              <span className="text-sm font-semibold text-error">Aturan belum dimuat</span>
              <span className="text-xs text-on-surface-variant break-words">{programError}</span>
            </>
          ) : (
            <>
              <span className="font-mono text-sm font-bold text-on-surface tabular-nums">
                {program.stamps_target} stempel = Rp {program.reward_discount_amount.toLocaleString('id-ID')}
              </span>
              <span className="text-xs text-on-surface-variant">
                Min. belanja Rp {program.min_spend_per_stamp.toLocaleString('id-ID')} / stempel
              </span>
            </>
          )}
        </div>
      </div>

      {/* Search & Directory Table OR Benefit Member Rules (adopting DiscountsTab layout) */}
      {activeSubTab === 'benefits' ? (
        <div className="bg-surface-container border border-outline-variant rounded-xl p-4 flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-on-surface">Aturan Benefit Member</h3>
              <p className="text-xs text-on-surface-variant">
                Berlaku otomatis di kasir saat member dipilih. Cashback dihitung dari nilai bersih setelah diskon &amp; pemakaian saldo.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void fetchBenefits()}
              className="p-2 rounded-lg bg-surface-container-low hover:bg-surface-container-high border border-outline-variant text-on-surface-variant hover:text-on-surface cursor-pointer"
              aria-label="Muat ulang daftar benefit"
              title="Muat ulang"
            >
              <RefreshCw size={15} className={loadingBenefits ? 'animate-spin' : ''} aria-hidden="true" />
            </button>
          </div>

          {loadingBenefits ? (
            <div className="border border-outline-variant rounded-lg bg-surface-dim p-2">
              <SkeletonTableRows rows={4} label="Memuat benefit member..." />
            </div>
          ) : benefits.length === 0 ? (
            <div className="border border-outline-variant rounded-lg bg-surface-dim py-12 px-4 text-center flex flex-col items-center gap-2">
              <Gift size={24} className="text-on-surface-variant" aria-hidden="true" />
              <p className="text-xs text-on-surface-variant max-w-md">
                Belum ada benefit member. Tambahkan Diskon Khusus Member, Cashback Saldo, atau Gratis Item Tertentu untuk meningkatkan retensi pelanggan.
              </p>
              {canEditProgram && (
                <button
                  type="button"
                  onClick={handleOpenAddBenefit}
                  className="mt-1 px-3.5 py-2 rounded-lg bg-primary hover:bg-primary-hover text-on-primary text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Plus size={14} aria-hidden="true" />
                  <span>Buat Benefit Pertama</span>
                </button>
              )}
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
              {benefits.map(b => {
                const expired = isBenefitExpired(b.expires_at);
                const scopeLabel =
                  b.target_scope === 'global'
                    ? 'Semua transaksi'
                    : b.target_scope === 'product'
                    ? b.product_name || 'Produk tertentu'
                    : `Kategori: ${b.target_category || '-'}`;
                return (
                  <article
                    key={b.id}
                    className={`rounded-xl border p-3.5 flex flex-col justify-between gap-3 bg-surface-dim ${
                      b.is_active && !expired ? 'border-outline-variant' : 'border-outline-variant/60 opacity-80'
                    }`}
                  >
                    <div className="flex flex-col gap-2">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[0.6875rem] font-semibold border border-outline-variant bg-surface-container-high text-on-surface">
                            {b.benefit_type === 'member_discount' && <Percent size={11} aria-hidden="true" />}
                            {b.benefit_type === 'cashback' && <Banknote size={11} aria-hidden="true" />}
                            {b.benefit_type === 'free_item' && <Gift size={11} aria-hidden="true" />}
                            <span>{benefitTypeLabel(b.benefit_type)}</span>
                          </span>
                          <h4 className="text-sm font-semibold text-on-surface mt-1.5 truncate" title={b.name}>
                            {b.name}
                          </h4>
                        </div>
                        <span
                          className={`px-2 py-0.5 rounded text-[0.6875rem] font-semibold border shrink-0 ${
                            expired
                              ? 'bg-error-container text-on-error-container border-error/30'
                              : b.is_active
                              ? 'bg-success-container text-on-success-container border-success/30'
                              : 'bg-surface-container-high text-on-surface-variant border-outline-variant'
                          }`}
                        >
                          {expired ? 'Kedaluwarsa' : b.is_active ? 'Aktif' : 'Nonaktif'}
                        </span>
                      </div>

                      <div className="font-mono text-base font-bold text-primary tabular-nums">
                        {b.benefit_type === 'free_item'
                          ? `Gratis ${b.free_qty}x ${b.free_product_name || 'Item'}`
                          : b.value_type === 'percentage'
                          ? `${b.benefit_value}%`
                          : `Rp ${Math.round(b.benefit_value).toLocaleString('id-ID')}`}
                        {b.benefit_type === 'cashback' && b.max_cashback_amount ? (
                          <span className="ml-1.5 text-[0.6875rem] font-normal text-on-surface-variant">
                            (maks. Rp {Math.round(b.max_cashback_amount).toLocaleString('id-ID')})
                          </span>
                        ) : null}
                      </div>

                      <div className="text-xs text-on-surface-variant flex flex-col gap-1">
                        <span className="inline-flex items-center gap-1.5 min-w-0">
                          {b.target_scope === 'global' && <Globe size={12} aria-hidden="true" />}
                          {b.target_scope === 'product' && <Package size={12} aria-hidden="true" />}
                          {b.target_scope === 'category' && <Tag size={12} aria-hidden="true" />}
                          <span className="truncate">{scopeLabel}</span>
                        </span>
                        <span>
                          Min. belanja: <strong className="font-mono text-on-surface">Rp {Math.round(b.min_purchase_amount || 0).toLocaleString('id-ID')}</strong>
                        </span>
                        {b.benefit_type === 'free_item' && (
                          <span>
                            Biaya stempel:{' '}
                            <strong className="font-mono text-on-surface">
                              {b.stamps_cost > 0 ? `${b.stamps_cost} stempel` : 'Bonus otomatis (0)'}
                            </strong>
                          </span>
                        )}
                        <span className="inline-flex items-center gap-1.5">
                          <CalendarClock size={12} aria-hidden="true" />
                          <span>{formatValidityShort(b.starts_at, b.expires_at)}</span>
                        </span>
                      </div>
                    </div>

                    {canEditProgram && (
                      <div className="pt-2.5 border-t border-outline-variant/60 flex items-center justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => setPendingToggleBenefit(b)}
                          className="px-2.5 py-1 rounded-md border border-outline-variant bg-surface-container-low hover:bg-surface-container-high text-xs font-medium text-on-surface cursor-pointer"
                        >
                          {b.is_active ? 'Nonaktifkan' : 'Aktifkan'}
                        </button>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => handleOpenEditBenefit(b)}
                            aria-label={`Ubah benefit ${b.name}`}
                            className="p-1.5 rounded-md text-on-surface-variant hover:text-on-surface hover:bg-surface-container-high cursor-pointer"
                            title="Ubah benefit"
                          >
                            <Edit2 size={13} aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setBenefitDeleteTarget(b)}
                            aria-label={`Hapus benefit ${b.name}`}
                            className="p-1.5 rounded-md text-on-surface-variant hover:bg-error-container hover:text-on-error-container cursor-pointer"
                            title="Hapus benefit"
                          >
                            <Trash2 size={13} aria-hidden="true" />
                          </button>
                        </div>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </div>
      ) : (
      <div className="bg-surface-container border border-outline-variant rounded-xl p-4 flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="relative flex-1 min-w-[220px] max-w-md">
            <Search
              size={14}
              className="absolute left-3 top-1/2 -translate-y-1/2 text-on-surface-variant pointer-events-none"
              aria-hidden="true"
            />
            <input
              id="loyalty-member-search-admin"
              name="loyalty_member_search_admin"
              type="text"
              value={search}
              onChange={e => {
                const v = e.target.value;
                setSearch(v);
                if (!v.trim()) void fetchCustomers('');
              }}
              placeholder="Cari nama atau nomor HP member..."
              aria-label="Cari member"
              className="w-full bg-surface-dim border border-outline-variant rounded-lg pl-9 pr-3 py-2 text-xs text-on-surface focus:border-primary outline-none"
            />
          </div>
          <button
            type="button"
            onClick={() => void fetchCustomers(search)}
            className="p-2 rounded-lg bg-surface-container-low hover:bg-surface-container-high border border-outline-variant text-on-surface-variant hover:text-on-surface cursor-pointer"
            aria-label="Muat ulang daftar member"
            title="Muat ulang"
          >
            <RefreshCw size={15} className={loading ? 'animate-spin' : ''} aria-hidden="true" />
          </button>
        </div>

        <div tabIndex={0} role="region" aria-label="Tabel daftar member stempel" className="responsive-table-region max-h-[58dvh] border border-outline-variant rounded-lg bg-surface-dim">
          {loading ? (
            <SkeletonTableRows rows={5} label="Memuat daftar member..." />
          ) : loadError ? (
            <div role="alert" className="py-10 px-4 flex flex-col items-center justify-center gap-3 text-center">
              <AlertTriangle size={20} className="text-error" aria-hidden="true" />
              <div className="flex flex-col gap-0.5">
                <p className="text-sm font-semibold text-on-surface">Gagal memuat daftar member</p>
                <p className="text-xs text-on-surface-variant max-w-md">{loadError}</p>
              </div>
              <button
                type="button"
                onClick={() => {
                  void fetchProgram();
                  void fetchCustomers(search);
                }}
                className="px-3.5 py-2 rounded-lg bg-surface-container-high hover:bg-surface-container-highest border border-outline-variant text-xs font-semibold text-on-surface inline-flex items-center gap-1.5 cursor-pointer"
              >
                <RefreshCw size={13} aria-hidden="true" />
                <span>Muat Ulang</span>
              </button>
            </div>
          ) : customers.length === 0 ? (
            <div className="py-12 text-center text-xs text-on-surface-variant">
              Belum ada member terdaftar. Daftarkan langsung saat transaksi kasir atau klik &ldquo;Tambah Member&rdquo;.
            </div>
          ) : (
            <table className="w-full text-left border-collapse text-xs sm:text-sm min-w-[700px]">
              <thead>
                <tr className="bg-surface-container border-b border-outline-variant text-xs font-medium text-on-surface-variant">
                  <th className="p-3 pl-4">Member</th>
                  <th className="p-3">Nomor WA / HP</th>
                  <th className="p-3 text-center">Progres Stempel</th>
                  <th className="p-3 text-right">Saldo Cashback</th>
                  <th className="p-3 text-center">Kunjungan</th>
                  <th className="p-3 text-right pr-4">Aksi</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-outline-variant/40">
                {customers.map(c => {
                  const eligible = c.stamp_balance >= program.stamps_target;
                  return (
                    <tr key={c.id} className="hover:bg-surface-container-high/50 transition-colors">
                      <td className="p-3 pl-4">
                        <div className="max-w-[15rem] truncate font-semibold text-on-surface" title={c.name}>{c.name}</div>
                        <div className="text-[0.6875rem] text-on-surface-variant">
                          Total seumur hidup: {c.lifetime_stamps} stempel
                        </div>
                      </td>
                      <td className="p-3 font-mono text-xs text-on-surface-variant">
                        {formatPhoneDisplay(c.phone_normalized || c.phone)}
                      </td>
                      <td className="p-3 text-center">
                        <span
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full font-mono text-xs font-semibold border tabular-nums ${
                            eligible
                              ? 'bg-success-container text-on-success-container border-success/30'
                              : 'bg-surface-container-high text-on-surface border-outline-variant'
                          }`}
                        >
                          {eligible && <Gift size={11} aria-hidden="true" />}
                          {c.stamp_balance}/{program.stamps_target}
                        </span>
                      </td>
                      <td className="p-3 text-right font-mono text-xs font-semibold text-on-surface tabular-nums">
                        Rp {Math.round(c.cashback_balance ?? 0).toLocaleString('id-ID')}
                      </td>
                      <td className="p-3 text-center font-mono text-xs text-on-surface-variant tabular-nums">
                        {c.total_visits}x
                      </td>
                      <td className="p-3 pr-4">
                        <div className="flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => void openMemberDetail(c)}
                            className="px-2.5 py-1.5 rounded-md bg-surface-container-low hover:bg-surface-container-high border border-outline-variant text-xs font-medium text-on-surface inline-flex items-center gap-1 cursor-pointer"
                          >
                            <History size={12} aria-hidden="true" />
                            <span>Riwayat</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => setDeleteTarget(c)}
                            aria-label={`Nonaktifkan member ${c.name}`}
                            className="p-1.5 rounded-md text-on-surface-variant hover:bg-error-container hover:text-on-error-container cursor-pointer transition-colors"
                            title="Nonaktifkan member"
                          >
                            <Trash2 size={13} aria-hidden="true" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>
      )}

      {/* Modal: Tambah Member */}
      <ModalDialog
        id="loyalty-add-member-dialog"
        open={showAddModal}
        onClose={() => setShowAddModal(false)}
        title="Tambah Member Stempel"
        subtitle="Nomor HP/WA menjadi identitas unik member untuk stempel dan kirim struk digital."
        icon={<Award size={18} aria-hidden="true" />}
        maxWidth="28rem"
      >
        <form onSubmit={handleCreateMember} className="flex flex-col gap-3.5">
          <div className="flex flex-col gap-1">
            <label htmlFor="loyalty-new-phone" className="text-xs font-medium text-on-surface-variant">
              Nomor HP / WhatsApp *
            </label>
            <input
              id="loyalty-new-phone"
              name="phone"
              type="tel"
              required
              autoFocus
              value={newPhone}
              onChange={e => setNewPhone(e.target.value)}
              placeholder="Contoh: 081234567890"
              className="w-full bg-surface-dim border border-outline-variant rounded-lg px-3 py-2 text-sm font-mono text-on-surface focus:border-primary outline-none"
            />
          </div>

          <div className="flex flex-col gap-1">
            <label htmlFor="loyalty-new-name" className="text-xs font-medium text-on-surface-variant">
              Nama member (opsional)
            </label>
            <input
              id="loyalty-new-name"
              name="name"
              type="text"
              value={newName}
              onChange={e => setNewName(e.target.value)}
              placeholder="Contoh: Ibu Rina"
              className="w-full bg-surface-dim border border-outline-variant rounded-lg px-3 py-2 text-sm text-on-surface focus:border-primary outline-none"
            />
          </div>

          {addError && (
            <div role="alert" className="text-xs font-medium text-error">
              {addError}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-3.5 mt-1 border-t border-outline-variant">
            <button
              type="button"
              onClick={() => setShowAddModal(false)}
              className="px-3.5 py-2 rounded-lg border border-outline-variant text-xs font-semibold text-on-surface-variant hover:text-on-surface cursor-pointer"
            >
              Batal
            </button>
            <button
              type="submit"
              disabled={addingMember || !newPhone.trim()}
              className="px-4 py-2 rounded-lg bg-primary hover:bg-primary-hover text-on-primary text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {addingMember && <Loader2 size={13} className="animate-spin" aria-hidden="true" />}
              <span>Simpan Member</span>
            </button>
          </div>
        </form>
      </ModalDialog>

      {/* Modal: Aturan Program Stempel (Owner-only) */}
      {canEditProgram && (
        <ModalDialog
          id="loyalty-program-settings-dialog"
          open={showProgramModal}
        onClose={() => setShowProgramModal(false)}
        title="Aturan Program Stempel"
        subtitle="Berlaku untuk seluruh cabang dalam tenant ini."
        icon={<Settings2 size={18} aria-hidden="true" />}
        maxWidth="30rem"
      >
        <form onSubmit={handleSaveProgram} noValidate className="flex flex-col gap-3.5">
          <label
            htmlFor="loyalty-rule-enabled"
            className="flex items-center justify-between gap-4 p-3 rounded-lg bg-surface-dim border border-outline-variant cursor-pointer min-h-[44px]"
          >
            <div className="flex flex-col">
              <span className="text-xs font-semibold text-on-surface">Aktifkan program stempel</span>
              <span className="text-[0.6875rem] text-on-surface-variant">
                Tampilkan pilihan member stempel di layar kasir.
              </span>
            </div>
            <input
              id="loyalty-rule-enabled"
              name="loyalty_enabled"
              type="checkbox"
              role="switch"
              aria-checked={programDraft.enabled}
              checked={programDraft.enabled}
              onChange={e => setProgramDraft(prev => ({ ...prev, enabled: e.target.checked }))}
              disabled={savingProgram}
              className="fahinex-switch shrink-0"
            />
          </label>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="flex flex-col gap-1">
              <label htmlFor="loyalty-rule-target" className="text-xs font-medium text-on-surface-variant">
                Target stempel tukar (2–50)
              </label>
              <input
                id="loyalty-rule-target"
                name="stamps_target"
                type="text"
                inputMode="numeric"
                required
                data-autofocus="true"
                value={programTargetStr}
                onChange={e => {
                  const res = sanitizeNumericFieldInput(e.target.value, {
                    kind: 'quantity',
                    previousValue: programTargetStr,
                  });
                  setProgramTargetStr(res.digits);
                  setProgramTargetWarn(res.warning);
                  const n = parseInt(res.digits, 10);
                  if (!res.warning && Number.isInteger(n) && n >= 2 && n <= 50) {
                    setProgramDraft(prev => ({ ...prev, stamps_target: n }));
                  }
                }}
                className={`bg-surface-dim border rounded-lg px-3 py-2 text-sm font-mono text-on-surface focus:border-primary outline-none ${
                  programTargetWarn ? 'border-warning' : 'border-outline-variant'
                }`}
              />
              {programTargetWarn && (
                <p role="status" className="text-[11px] text-warning flex items-start gap-1 leading-snug">
                  <AlertTriangle size={11} className="shrink-0 mt-0.5" aria-hidden="true" />
                  <span>{programTargetWarn}</span>
                </p>
              )}
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="loyalty-rule-reward" className="text-xs font-medium text-on-surface-variant">
                Potongan hadiah
              </label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs font-medium text-on-surface-variant pointer-events-none">
                  Rp
                </span>
                <input
                  id="loyalty-rule-reward"
                  name="reward_discount_amount"
                  type="text"
                  inputMode="numeric"
                  required
                  value={
                    programDraft.reward_discount_amount > 0
                      ? programDraft.reward_discount_amount.toLocaleString('id-ID')
                      : ''
                  }
                  onChange={e => {
                    const res = sanitizeNumericFieldInput(e.target.value, {
                      kind: 'currency',
                      previousValue:
                        programDraft.reward_discount_amount > 0
                          ? String(programDraft.reward_discount_amount)
                          : '',
                    });
                    setProgramRewardWarn(res.warning);
                    if (!res.warning) {
                      setProgramDraft(prev => ({
                        ...prev,
                        reward_discount_amount: Number(res.digits) || 0,
                      }));
                    }
                  }}
                  placeholder="5.000"
                  className={`w-full bg-surface-dim border rounded-lg pl-9 pr-3 py-2 text-sm font-mono font-semibold text-on-surface focus:border-primary outline-none ${
                    programRewardWarn ? 'border-warning' : 'border-outline-variant'
                  }`}
                />
              </div>
              {programRewardWarn && (
                <p role="status" className="text-[11px] text-warning flex items-start gap-1 leading-snug">
                  <AlertTriangle size={11} className="shrink-0 mt-0.5" aria-hidden="true" />
                  <span>{programRewardWarn}</span>
                </p>
              )}
            </div>
          </div>

          <div className="flex flex-col gap-1">
            <label htmlFor="loyalty-rule-min-spend" className="text-xs font-medium text-on-surface-variant">
              Minimal belanja untuk +1 stempel
            </label>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs font-medium text-on-surface-variant pointer-events-none">
                Rp
              </span>
              <input
                id="loyalty-rule-min-spend"
                name="min_spend_per_stamp"
                type="text"
                inputMode="numeric"
                required
                value={
                  programDraft.min_spend_per_stamp >= 0
                    ? programDraft.min_spend_per_stamp.toLocaleString('id-ID')
                    : ''
                }
                onChange={e => {
                  const res = sanitizeNumericFieldInput(e.target.value, {
                    kind: 'currency',
                    previousValue: String(programDraft.min_spend_per_stamp),
                  });
                  setProgramMinSpendWarn(res.warning);
                  if (!res.warning) {
                    setProgramDraft(prev => ({
                      ...prev,
                      min_spend_per_stamp: Number(res.digits) || 0,
                    }));
                  }
                }}
                placeholder="10.000"
                className={`w-full bg-surface-dim border rounded-lg pl-9 pr-3 py-2 text-sm font-mono font-semibold text-on-surface focus:border-primary outline-none ${
                  programMinSpendWarn ? 'border-warning' : 'border-outline-variant'
                }`}
              />
            </div>
            {programMinSpendWarn && (
              <p role="status" className="text-[11px] text-warning flex items-start gap-1 leading-snug">
                <AlertTriangle size={11} className="shrink-0 mt-0.5" aria-hidden="true" />
                <span>{programMinSpendWarn}</span>
              </p>
            )}
          </div>

          <label
            htmlFor="loyalty-rule-earn-redeem"
            className="flex items-center justify-between gap-4 p-3 rounded-lg bg-surface-dim border border-outline-variant cursor-pointer min-h-[44px]"
          >
            <div className="flex flex-col">
              <span className="text-xs font-semibold text-on-surface">Tetap dapat stempel saat tukar hadiah</span>
              <span className="text-[0.6875rem] text-on-surface-variant">
                Default nonaktif agar transaksi penukaran hadiah tidak otomatis menambah stempel baru.
              </span>
            </div>
            <input
              id="loyalty-rule-earn-redeem"
              name="earn_on_redemption"
              type="checkbox"
              role="switch"
              aria-checked={programDraft.earn_on_redemption}
              checked={programDraft.earn_on_redemption}
              onChange={e => setProgramDraft(prev => ({ ...prev, earn_on_redemption: e.target.checked }))}
              disabled={savingProgram}
              className="fahinex-switch shrink-0"
            />
          </label>

          <div className="flex items-center justify-end gap-2 pt-3.5 mt-1 border-t border-outline-variant">
            <button
              type="button"
              onClick={() => setShowProgramModal(false)}
              className="px-3.5 py-2 rounded-lg border border-outline-variant text-xs font-semibold text-on-surface-variant hover:text-on-surface cursor-pointer"
            >
              Batal
            </button>
            <button
              type="submit"
              disabled={savingProgram}
              className="px-4 py-2 rounded-lg bg-primary hover:bg-primary-hover text-on-primary text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {savingProgram ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <Save size={13} aria-hidden="true" />}
              <span>Simpan Aturan</span>
            </button>
          </div>
        </form>
      </ModalDialog>
      )}

      {/* Modal: Detail & Riwayat Stempel Member */}
      <ModalDialog
        id="loyalty-member-detail-dialog"
        open={Boolean(detailMember)}
        onClose={() => setDetailMember(null)}
        title={detailMember ? `${detailMember.name}` : 'Detail Member'}
        subtitle={
          detailMember
            ? `${formatPhoneDisplay(detailMember.phone_normalized || detailMember.phone)} · Saldo ${detailMember.stamp_balance}/${program.stamps_target} stempel`
            : undefined
        }
        icon={<History size={18} aria-hidden="true" />}
        maxWidth="36rem"
      >
        {detailMember && (
          <div className="flex flex-col gap-4">
            {/* Cashback Summary Strip */}
            <div className="grid grid-cols-2 gap-2.5">
              <div className="rounded-lg border border-outline-variant bg-surface-dim p-2.5">
                <span className="text-[0.6875rem] text-on-surface-variant block">Saldo Cashback</span>
                <span className="font-mono text-sm font-bold text-on-surface tabular-nums">
                  Rp {Math.round(detailMember.cashback_balance ?? 0).toLocaleString('id-ID')}
                </span>
              </div>
              <div className="rounded-lg border border-outline-variant bg-surface-dim p-2.5">
                <span className="text-[0.6875rem] text-on-surface-variant block">Cashback Seumur Hidup</span>
                <span className="font-mono text-sm font-bold text-on-surface tabular-nums">
                  Rp {Math.round(detailMember.lifetime_cashback ?? 0).toLocaleString('id-ID')}
                </span>
              </div>
            </div>

            {/* Owner manual stamp adjustment */}
            <form onSubmit={handleManualAdjust} noValidate className="p-3 rounded-xl bg-surface-container-low border border-outline-variant flex flex-col gap-2.5">
              <span className="text-xs font-semibold text-on-surface">Penyesuaian stempel manual</span>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <div>
                  <label htmlFor="loyalty-adjust-delta" className="sr-only">Perubahan stempel</label>
                  <input
                    id="loyalty-adjust-delta"
                    name="stamp_delta"
                    type="text"
                    inputMode="text"
                    value={adjustDelta}
                    onChange={e => {
                      const val = e.target.value;
                      if (val === '' || val === '-' || /^-?\d+$/.test(val)) {
                        setAdjustDelta(val);
                        setAdjustDeltaWarn(null);
                      } else {
                        setAdjustDeltaWarn('Masukkan bilangan bulat (contoh: 1 atau -1). Huruf/desimal tidak diterima.');
                      }
                    }}
                    placeholder="+1 / -1"
                    className={`w-full bg-surface-dim border rounded-lg px-2.5 py-1.5 text-xs font-mono text-on-surface focus:border-primary outline-none ${
                      adjustDeltaWarn ? 'border-warning' : 'border-outline-variant'
                    }`}
                  />
                </div>
                <div className="sm:col-span-2 flex gap-2">
                  <label htmlFor="loyalty-adjust-note" className="sr-only">Alasan penyesuaian</label>
                  <input
                    id="loyalty-adjust-note"
                    name="stamp_note"
                    type="text"
                    value={adjustNote}
                    onChange={e => setAdjustNote(e.target.value)}
                    placeholder="Alasan (contoh: Bonus ulang tahun)"
                    className="flex-1 bg-surface-dim border border-outline-variant rounded-lg px-2.5 py-1.5 text-xs text-on-surface focus:border-primary outline-none"
                  />
                  <button
                    type="submit"
                    disabled={adjusting}
                    className="px-3 py-1.5 rounded-lg bg-primary hover:bg-primary-hover text-on-primary text-xs font-semibold cursor-pointer disabled:opacity-50 shrink-0"
                  >
                    {adjusting ? '...' : 'Terapkan'}
                  </button>
                </div>
              </div>
              {adjustDeltaWarn && (
                <p role="status" className="text-[11px] text-warning flex items-start gap-1 leading-snug">
                  <AlertTriangle size={11} className="shrink-0 mt-0.5" aria-hidden="true" />
                  <span>{adjustDeltaWarn}</span>
                </p>
              )}
            </form>

            {/* Audit ledger */}
            <div className="border border-outline-variant rounded-xl overflow-hidden bg-surface-dim">
              {loadingDetail ? (
                <div className="py-8 flex items-center justify-center gap-2 text-xs text-on-surface-variant">
                  <Loader2 size={16} className="animate-spin" aria-hidden="true" />
                  <span>Memuat riwayat stempel...</span>
                </div>
              ) : detailLedger.length === 0 ? (
                <div className="py-8 text-center text-xs text-on-surface-variant">
                  Belum ada riwayat pergerakan stempel untuk member ini.
                </div>
              ) : (
                <div className="divide-y divide-outline-variant/40 max-h-64 overflow-y-auto">
                  {detailLedger.map(row => (
                    <div key={row.id} className="px-3 py-2 flex items-center justify-between gap-3 text-xs">
                      <div className="min-w-0">
                        <div
                          className="font-medium text-on-surface truncate"
                          title={`${formatLedgerType(row.entry_type)}${row.note ? ` · ${row.note}` : ''}`}
                        >
                          {formatLedgerType(row.entry_type)}
                          {row.note ? ` · ${row.note}` : ''}
                        </div>
                        <div className="flex items-center gap-1 min-w-0 text-[0.6875rem] text-on-surface-variant font-mono">
                          <span className="shrink-0 whitespace-nowrap">
                            {new Date(row.created_at).toLocaleString('id-ID', {
                              day: '2-digit',
                              month: 'short',
                              hour: '2-digit',
                              minute: '2-digit',
                            })}
                          </span>
                          <span className="shrink-0" aria-hidden="true">·</span>
                          <span className="min-w-0 truncate" title={row.actor_name}>{row.actor_name}</span>
                        </div>
                      </div>
                      <div className="text-right shrink-0 font-mono">
                        <div className={`font-bold ${row.stamps_delta >= 0 ? 'text-success' : 'text-error'}`}>
                          {row.stamps_delta >= 0 ? `+${row.stamps_delta}` : row.stamps_delta}
                        </div>
                        <div className="text-[0.6875rem] text-on-surface-variant">
                          Saldo: {row.balance_after}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Cashback Audit Ledger */}
            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-semibold text-on-surface">Riwayat Cashback</span>
              <div className="border border-outline-variant rounded-xl overflow-hidden bg-surface-dim">
                {loadingDetail ? (
                  <div className="py-6 flex items-center justify-center gap-2 text-xs text-on-surface-variant">
                    <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                    <span>Memuat riwayat cashback...</span>
                  </div>
                ) : detailCashbackLedger.length === 0 ? (
                  <div className="py-6 text-center text-xs text-on-surface-variant">
                    Belum ada mutasi saldo cashback untuk member ini.
                  </div>
                ) : (
                  <div className="divide-y divide-outline-variant/40 max-h-48 overflow-y-auto">
                    {detailCashbackLedger.map(row => (
                      <div key={row.id} className="px-3 py-2 flex items-center justify-between gap-3 text-xs">
                        <div className="min-w-0">
                          <div className="font-medium text-on-surface truncate">
                            {formatLedgerType(row.entry_type)}
                            {row.note ? ` · ${row.note}` : ''}
                          </div>
                          <div className="text-[0.6875rem] text-on-surface-variant font-mono">
                            {new Date(row.created_at).toLocaleString('id-ID', {
                              day: '2-digit',
                              month: 'short',
                              hour: '2-digit',
                              minute: '2-digit',
                            })} · {row.actor_name}
                          </div>
                        </div>
                        <div className="text-right shrink-0 font-mono tabular-nums">
                          <div className={`font-bold ${row.amount_delta >= 0 ? 'text-success' : 'text-error'}`}>
                            {row.amount_delta >= 0 ? '+' : '-'}Rp {Math.abs(Math.round(row.amount_delta)).toLocaleString('id-ID')}
                          </div>
                          <div className="text-[0.6875rem] text-on-surface-variant">
                            Saldo: Rp {Math.round(row.balance_after).toLocaleString('id-ID')}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </ModalDialog>

      {/* Modal: Tambah / Ubah Benefit Member (adopting DiscountsTab layout) */}
      <ModalDialog
        id="loyalty-benefit-form-dialog"
        open={showBenefitModal}
        onClose={() => { if (!savingBenefit) setShowBenefitModal(false); }}
        title={editingBenefit ? 'Ubah Benefit Member' : 'Tambah Benefit Member'}
        subtitle="Konfigurasi diskon khusus member, cashback saldo, atau gratis item tertentu."
        icon={<Gift size={18} aria-hidden="true" />}
        maxWidth="36rem"
      >
        <form onSubmit={handleSubmitBenefit} noValidate className="flex flex-col gap-3.5">
          <div className="flex flex-col gap-1">
            <label htmlFor="benefit-name" className="text-xs font-medium text-on-surface-variant">
              Nama Benefit *
            </label>
            <input
              id="benefit-name"
              type="text"
              maxLength={120}
              value={benefitName}
              onChange={e => setBenefitName(e.target.value)}
              placeholder="Contoh: Cashback Member Weekend 5%"
              className="w-full bg-surface-dim border border-outline-variant rounded-lg px-3 py-2 text-sm text-on-surface focus:border-primary outline-none"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="flex flex-col gap-1">
              <label htmlFor="benefit-type" className="text-xs font-medium text-on-surface-variant">
                Jenis Benefit *
              </label>
              <select
                id="benefit-type"
                value={benefitType}
                onChange={e => {
                  const next = e.target.value as MemberBenefitType;
                  setBenefitType(next);
                  resetBenefitWarnings();
                }}
                className="w-full bg-surface-dim border border-outline-variant rounded-lg px-3 py-2 text-xs text-on-surface focus:border-primary outline-none"
              >
                <option value="member_discount">Diskon Khusus Member</option>
                <option value="cashback">Cashback Saldo Member</option>
                <option value="free_item">Gratis Item Tertentu</option>
              </select>
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor="benefit-scope" className="text-xs font-medium text-on-surface-variant">
                Cakupan Berlaku
              </label>
              <select
                id="benefit-scope"
                value={benefitScope}
                onChange={e => setBenefitScope(e.target.value as MemberBenefitScope)}
                className="w-full bg-surface-dim border border-outline-variant rounded-lg px-3 py-2 text-xs text-on-surface focus:border-primary outline-none"
              >
                <option value="global">Semua Transaksi</option>
                <option value="category">Kategori Tertentu</option>
                <option value="product">Produk Tertentu</option>
              </select>
            </div>
          </div>

          {benefitScope === 'product' && (
            <ProductSearchCombobox
              id="benefit-target-product"
              label="Produk Target *"
              placeholder="Cari nama atau barcode produk..."
              products={catalogProducts}
              selectedProduct={benefitTargetProduct}
              onSelect={setBenefitTargetProduct}
              onClear={() => setBenefitTargetProduct(null)}
            />
          )}

          {benefitScope === 'category' && (
            <div className="flex flex-col gap-1">
              <label htmlFor="benefit-target-category" className="text-xs font-medium text-on-surface-variant">
                Kategori Target *
              </label>
              <input
                id="benefit-target-category"
                list="benefit-categories-list"
                type="text"
                value={benefitTargetCategory}
                onChange={e => setBenefitTargetCategory(e.target.value)}
                placeholder="Contoh: Minuman"
                className="w-full bg-surface-dim border border-outline-variant rounded-lg px-3 py-2 text-xs text-on-surface focus:border-primary outline-none"
              />
              <datalist id="benefit-categories-list">
                {availableCategories.map(cat => (
                  <option key={cat} value={cat} />
                ))}
              </datalist>
            </div>
          )}

          {benefitType === 'free_item' ? (
            <div className="flex flex-col gap-3 rounded-xl border border-outline-variant bg-surface-container-low p-3">
              <ProductSearchCombobox
                id="benefit-free-product"
                label="Produk Gratis *"
                placeholder="Pilih produk yang diberikan gratis..."
                products={catalogProducts}
                selectedProduct={benefitFreeProduct}
                onSelect={setBenefitFreeProduct}
                onClear={() => setBenefitFreeProduct(null)}
              />
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="flex flex-col gap-1">
                  <label htmlFor="benefit-free-qty" className="text-xs font-medium text-on-surface-variant">
                    Jumlah Gratis *
                  </label>
                  <input
                    id="benefit-free-qty"
                    type="text"
                    inputMode="numeric"
                    value={benefitFreeQtyStr}
                    onChange={e => {
                      const res = sanitizeNumericFieldInput(e.target.value, {
                        kind: 'quantity',
                        previousValue: benefitFreeQtyStr,
                      });
                      setBenefitFreeQtyStr(res.digits);
                      setBenefitFreeQtyWarn(res.warning);
                    }}
                    className={`bg-surface-dim border rounded-lg px-3 py-2 text-xs font-mono text-on-surface focus:border-primary outline-none ${
                      benefitFreeQtyWarn ? 'border-warning' : 'border-outline-variant'
                    }`}
                  />
                  {benefitFreeQtyWarn && (
                    <p role="status" className="text-[11px] text-warning flex items-start gap-1 leading-snug">
                      <AlertTriangle size={11} className="shrink-0 mt-0.5" aria-hidden="true" />
                      <span>{benefitFreeQtyWarn}</span>
                    </p>
                  )}
                </div>
                <div className="flex flex-col gap-1">
                  <label htmlFor="benefit-stamps-cost" className="text-xs font-medium text-on-surface-variant">
                    Tukar Stempel (0 = Bonus Otomatis)
                  </label>
                  <input
                    id="benefit-stamps-cost"
                    type="text"
                    inputMode="numeric"
                    value={benefitStampsCostStr}
                    onChange={e => {
                      const res = sanitizeNumericFieldInput(e.target.value, {
                        kind: 'quantity',
                        previousValue: benefitStampsCostStr,
                      });
                      setBenefitStampsCostStr(res.digits);
                      setBenefitStampsCostWarn(res.warning);
                    }}
                    className={`bg-surface-dim border rounded-lg px-3 py-2 text-xs font-mono text-on-surface focus:border-primary outline-none ${
                      benefitStampsCostWarn ? 'border-warning' : 'border-outline-variant'
                    }`}
                  />
                  {benefitStampsCostWarn && (
                    <p role="status" className="text-[11px] text-warning flex items-start gap-1 leading-snug">
                      <AlertTriangle size={11} className="shrink-0 mt-0.5" aria-hidden="true" />
                      <span>{benefitStampsCostWarn}</span>
                    </p>
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="flex flex-col gap-1">
                <label htmlFor="benefit-value-type" className="text-xs font-medium text-on-surface-variant">
                  Format Nilai
                </label>
                <select
                  id="benefit-value-type"
                  value={benefitValueType}
                  onChange={e => {
                    setBenefitValueType(e.target.value as MemberBenefitValueType);
                    setBenefitValueWarn(null);
                  }}
                  className="bg-surface-dim border border-outline-variant rounded-lg px-3 py-2 text-xs text-on-surface focus:border-primary outline-none"
                >
                  <option value="percentage">Persentase (%)</option>
                  <option value="fixed">Nominal Tetap (Rp)</option>
                </select>
              </div>
              <div className="flex flex-col gap-1">
                <label htmlFor="benefit-value" className="text-xs font-medium text-on-surface-variant">
                  Nilai {benefitValueType === 'percentage' ? '(%)' : '(Rp)'} *
                </label>
                <input
                  id="benefit-value"
                  type="text"
                  inputMode={benefitValueType === 'percentage' ? 'decimal' : 'numeric'}
                  value={
                    benefitValueType === 'fixed' && benefitValueStr
                      ? Number(benefitValueStr).toLocaleString('id-ID')
                      : benefitValueStr
                  }
                  onChange={e => {
                    const res = sanitizeNumericFieldInput(e.target.value, {
                      kind: benefitValueType === 'percentage' ? 'quantity' : 'currency',
                      allowDecimal: benefitValueType === 'percentage',
                      previousValue: benefitValueStr,
                    });
                    setBenefitValueStr(res.digits);
                    setBenefitValueWarn(res.warning);
                  }}
                  placeholder={benefitValueType === 'percentage' ? '5' : '5.000'}
                  className={`bg-surface-dim border rounded-lg px-3 py-2 text-xs font-mono font-semibold text-on-surface focus:border-primary outline-none ${
                    benefitValueWarn ? 'border-warning' : 'border-outline-variant'
                  }`}
                />
                {benefitValueWarn && (
                  <p role="status" className="text-[11px] text-warning flex items-start gap-1 leading-snug">
                    <AlertTriangle size={11} className="shrink-0 mt-0.5" aria-hidden="true" />
                    <span>{benefitValueWarn}</span>
                  </p>
                )}
              </div>
              {benefitType === 'cashback' && (
                <div className="sm:col-span-2 flex flex-col gap-1">
                  <label htmlFor="benefit-max-cashback" className="text-xs font-medium text-on-surface-variant">
                    Maksimal Cashback per Transaksi (Rp, kosong = tanpa batas)
                  </label>
                  <input
                    id="benefit-max-cashback"
                    type="text"
                    inputMode="numeric"
                    value={benefitMaxCashbackStr ? Number(benefitMaxCashbackStr).toLocaleString('id-ID') : ''}
                    onChange={e => {
                      const res = sanitizeNumericFieldInput(e.target.value, {
                        kind: 'currency',
                        previousValue: benefitMaxCashbackStr,
                      });
                      setBenefitMaxCashbackStr(res.digits);
                      setBenefitMaxCashbackWarn(res.warning);
                    }}
                    placeholder="Contoh: 10.000"
                    className={`bg-surface-dim border rounded-lg px-3 py-2 text-xs font-mono text-on-surface focus:border-primary outline-none ${
                      benefitMaxCashbackWarn ? 'border-warning' : 'border-outline-variant'
                    }`}
                  />
                  {benefitMaxCashbackWarn && (
                    <p role="status" className="text-[11px] text-warning flex items-start gap-1 leading-snug">
                      <AlertTriangle size={11} className="shrink-0 mt-0.5" aria-hidden="true" />
                      <span>{benefitMaxCashbackWarn}</span>
                    </p>
                  )}
                </div>
              )}
            </div>
          )}

          <div className="flex flex-col gap-1">
            <label htmlFor="benefit-min-purchase" className="text-xs font-medium text-on-surface-variant">
              Minimal Belanja (Rp)
            </label>
            <input
              id="benefit-min-purchase"
              type="text"
              inputMode="numeric"
              value={benefitMinPurchaseStr ? Number(benefitMinPurchaseStr).toLocaleString('id-ID') : '0'}
              onChange={e => {
                const res = sanitizeNumericFieldInput(e.target.value, {
                  kind: 'currency',
                  previousValue: benefitMinPurchaseStr,
                });
                setBenefitMinPurchaseStr(res.digits);
                setBenefitMinPurchaseWarn(res.warning);
              }}
              className={`bg-surface-dim border rounded-lg px-3 py-2 text-xs font-mono text-on-surface focus:border-primary outline-none ${
                benefitMinPurchaseWarn ? 'border-warning' : 'border-outline-variant'
              }`}
            />
            {benefitMinPurchaseWarn && (
              <p role="status" className="text-[11px] text-warning flex items-start gap-1 leading-snug">
                <AlertTriangle size={11} className="shrink-0 mt-0.5" aria-hidden="true" />
                <span>{benefitMinPurchaseWarn}</span>
              </p>
            )}
          </div>

          <div className="flex flex-col gap-2 rounded-xl border border-outline-variant bg-surface-container-low p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold text-on-surface">Masa Berlaku</span>
              <div className="flex flex-wrap gap-1">
                {VALIDITY_PRESET_DAYS.map(days => (
                  <button
                    key={days}
                    type="button"
                    onClick={() => applyBenefitValidityPreset(days)}
                    className="px-2 py-0.5 rounded border border-outline-variant bg-surface-dim hover:bg-surface-container-high text-[0.6875rem] font-medium text-on-surface cursor-pointer"
                  >
                    {days} hari
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => applyBenefitValidityPreset(null)}
                  className="px-2 py-0.5 rounded border border-outline-variant bg-surface-dim hover:bg-surface-container-high text-[0.6875rem] font-medium text-on-surface cursor-pointer"
                >
                  Tanpa Batas
                </button>
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div className="flex flex-col gap-1">
                <label htmlFor="benefit-starts" className="text-[0.6875rem] text-on-surface-variant">
                  Mulai Berlaku
                </label>
                <input
                  id="benefit-starts"
                  type="date"
                  value={benefitStartsDate}
                  onChange={e => setBenefitStartsDate(e.target.value)}
                  className="bg-surface-dim border border-outline-variant rounded-lg px-2.5 py-1.5 text-xs text-on-surface focus:border-primary outline-none"
                />
              </div>
              <div className="flex flex-col gap-1">
                <label htmlFor="benefit-expires" className="text-[0.6875rem] text-on-surface-variant">
                  Berakhir
                </label>
                <input
                  id="benefit-expires"
                  type="date"
                  value={benefitExpiresDate}
                  onChange={e => setBenefitExpiresDate(e.target.value)}
                  className="bg-surface-dim border border-outline-variant rounded-lg px-2.5 py-1.5 text-xs text-on-surface focus:border-primary outline-none"
                />
              </div>
            </div>
          </div>

          <label className="flex items-center justify-between gap-3 p-2.5 rounded-lg border border-outline-variant bg-surface-dim cursor-pointer">
            <span className="text-xs font-medium text-on-surface">Aktifkan benefit ini</span>
            <input
              type="checkbox"
              role="switch"
              aria-checked={benefitIsActive}
              checked={benefitIsActive}
              onChange={e => setBenefitIsActive(e.target.checked)}
              className="fahinex-switch shrink-0"
            />
          </label>

          {benefitFormError && (
            <div role="alert" className="text-xs font-medium text-error">
              {benefitFormError}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-3 border-t border-outline-variant">
            <button
              type="button"
              onClick={() => setShowBenefitModal(false)}
              className="px-3.5 py-2 rounded-lg border border-outline-variant text-xs font-semibold text-on-surface-variant hover:text-on-surface cursor-pointer"
            >
              Batal
            </button>
            <button
              type="submit"
              disabled={savingBenefit}
              className="px-4 py-2 rounded-lg bg-primary hover:bg-primary-hover text-on-primary text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {savingBenefit ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <Save size={13} aria-hidden="true" />}
              <span>{editingBenefit ? 'Simpan Perubahan' : 'Simpan Benefit'}</span>
            </button>
          </div>
        </form>
      </ModalDialog>

      <ConfirmDialog
        id="loyalty-toggle-benefit-confirm-dialog"
        open={Boolean(pendingToggleBenefit)}
        title={pendingToggleBenefit?.is_active ? 'Nonaktifkan Benefit Member?' : 'Aktifkan Benefit Member?'}
        description={
          pendingToggleBenefit
            ? pendingToggleBenefit.is_active
              ? `Benefit "${pendingToggleBenefit.name}" tidak akan lagi berlaku otomatis di kasir.`
              : `Benefit "${pendingToggleBenefit.name}" akan langsung berlaku otomatis di kasir saat member dipilih.`
            : ''
        }
        confirmLabel={pendingToggleBenefit?.is_active ? 'Nonaktifkan' : 'Aktifkan'}
        tone={pendingToggleBenefit?.is_active ? 'danger' : 'primary'}
        busy={togglingBenefit}
        onConfirm={() => {
          if (!pendingToggleBenefit) return;
          void executeToggleBenefitActive(pendingToggleBenefit);
        }}
        onCancel={() => setPendingToggleBenefit(null)}
      />

      <ConfirmDialog
        id="loyalty-save-program-confirm-dialog"
        open={pendingSaveProgram}
        title="Simpan Aturan Program Stempel?"
        description="Perubahan aturan program stempel berlaku untuk seluruh cabang dalam usaha/tenant ini."
        details={
          <div className="rounded-lg border border-outline-variant bg-surface-container-low p-3 text-xs space-y-1 text-on-surface tabular-nums">
            <div>Status: <strong>{programDraft.enabled ? 'Aktif' : 'Nonaktif'}</strong></div>
            <div>Target tukar: <strong>{programTargetStr} stempel</strong></div>
            <div>Nominal hadiah: <strong>Rp {Math.round(programDraft.reward_discount_amount).toLocaleString('id-ID')}</strong></div>
            <div>Min. belanja/stempel: <strong>Rp {Math.round(programDraft.min_spend_per_stamp).toLocaleString('id-ID')}</strong></div>
          </div>
        }
        confirmLabel="Ya, Simpan Aturan"
        busy={savingProgram}
        onConfirm={() => void executeSaveProgram()}
        onCancel={() => setPendingSaveProgram(false)}
      />

      <ConfirmDialog
        id="loyalty-manual-adjust-confirm-dialog"
        open={Boolean(pendingManualAdjust && detailMember)}
        title="Konfirmasi Penyesuaian Stempel"
        description={
          detailMember
            ? `Terapkan perubahan saldo stempel manual untuk member "${detailMember.name}"?`
            : ''
        }
        details={
          pendingManualAdjust && detailMember && (
            <div className="rounded-lg border border-outline-variant bg-surface-container-low p-3 text-xs space-y-1 text-on-surface tabular-nums">
              <div>
                Saldo stempel:{' '}
                <strong>
                  {detailMember.stamp_balance} →{' '}
                  {Math.max(0, detailMember.stamp_balance + pendingManualAdjust.delta)}
                </strong>{' '}
                <span
                  className={`font-mono font-semibold ${
                    pendingManualAdjust.delta >= 0 ? 'text-success' : 'text-error'
                  }`}
                >
                  ({pendingManualAdjust.delta >= 0 ? `+${pendingManualAdjust.delta}` : pendingManualAdjust.delta})
                </span>
              </div>
              <div className="text-on-surface-variant break-words">
                Alasan: {pendingManualAdjust.note}
              </div>
            </div>
          )
        }
        confirmLabel="Ya, Terapkan"
        tone={pendingManualAdjust && pendingManualAdjust.delta < 0 ? 'danger' : 'primary'}
        busy={adjusting}
        onConfirm={() => {
          if (!pendingManualAdjust) return;
          void executeManualAdjust(pendingManualAdjust.delta, pendingManualAdjust.note);
        }}
        onCancel={() => setPendingManualAdjust(null)}
      />

      <ConfirmDialog
        id="loyalty-delete-benefit-dialog"
        open={Boolean(benefitDeleteTarget)}
        title="Hapus Benefit Member?"
        description={
          benefitDeleteTarget
            ? `Benefit "${benefitDeleteTarget.name}" akan dihapus permanen. Riwayat cashback transaksi sebelumnya tetap tersimpan.`
            : ''
        }
        confirmLabel="Hapus"
        tone="danger"
        busy={deletingBenefit}
        onConfirm={handleConfirmDeleteBenefit}
        onCancel={() => setBenefitDeleteTarget(null)}
      />

      <ConfirmDialog
        id="loyalty-deactivate-member-dialog"
        open={Boolean(deleteTarget)}
        title="Nonaktifkan Member?"
        description={
          deleteTarget
            ? `Member "${deleteTarget.name}" akan dinonaktifkan dari pencarian kasir. Riwayat transaksi dan stempel tetap tersimpan aman.`
            : ''
        }
        confirmLabel="Nonaktifkan"
        tone="danger"
        busy={deleting}
        onConfirm={confirmDeactivate}
        onCancel={() => setDeleteTarget(null)}
      />
    </section>
  );
}
