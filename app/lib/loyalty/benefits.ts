/**
 * Pure Member Benefits evaluation engine (`QA-05`).
 * Supports `member_discount`, `cashback` (with anti-loop earn strictly on net payable after redeem),
 * and `free_item` benefits scoped to `global`, `product`, or `category`.
 */

export type MemberBenefitType = 'member_discount' | 'cashback' | 'free_item';
export type MemberBenefitScope = 'global' | 'product' | 'category';
export type MemberBenefitValueType = 'percentage' | 'fixed';

export interface MemberBenefitRecord {
  id: string;
  name: string;
  benefit_type: MemberBenefitType;
  target_scope: MemberBenefitScope;
  product_id?: string | null;
  target_category?: string | null;
  value_type: MemberBenefitValueType;
  benefit_value: number;
  max_cashback_amount?: number | null;
  min_purchase_amount: number;
  free_product_id?: string | null;
  free_product_name?: string | null;
  free_qty: number;
  stamps_cost: number;
  is_active: boolean;
  starts_at?: string | null;
  expires_at?: string | null;
}

export interface CartItemForBenefit {
  productId: string | null;
  category?: string | null;
  subtotal: number;
}

export interface FreeItemAward {
  benefit_id: string;
  benefit_name: string;
  product_id: string;
  product_name: string;
  qty: number;
  stamps_cost: number;
}

export interface MemberBenefitsEffect {
  appliedDiscountBenefit: { id: string; name: string; amount: number } | null;
  memberDiscountAmount: number;
  cashbackRedeemed: number;
  cashbackEarned: number;
  appliedCashbackBenefit: { id: string; name: string; amount: number } | null;
  freeItems: FreeItemAward[];
  stampsCostForFreeItems: number;
}

/**
 * Checks whether a member benefit rule is active at the given timestamp.
 *
 * @param benefit - Benefit configuration row.
 * @param now - Evaluation instant.
 * @returns `true` if `is_active` and within `[starts_at, expires_at]`.
 */
export function isMemberBenefitActive(
  benefit: Pick<MemberBenefitRecord, 'is_active' | 'starts_at' | 'expires_at'>,
  now: Date = new Date()
): boolean {
  if (!benefit.is_active) return false;
  const nowMs = now.getTime();
  if (benefit.starts_at) {
    const startMs = new Date(benefit.starts_at).getTime();
    if (Number.isFinite(startMs) && nowMs < startMs) return false;
  }
  if (benefit.expires_at) {
    const endMs = new Date(benefit.expires_at).getTime();
    if (Number.isFinite(endMs) && nowMs > endMs) return false;
  }
  return true;
}

function getEligibleSubtotal(
  benefit: MemberBenefitRecord,
  items: readonly CartItemForBenefit[],
  totalNetAfterManualDiscount: number
): number {
  if (benefit.target_scope === 'global') {
    return Math.max(0, totalNetAfterManualDiscount);
  }
  if (benefit.target_scope === 'product' && benefit.product_id) {
    return items
      .filter(i => i.productId === benefit.product_id)
      .reduce((s, i) => s + Math.max(0, i.subtotal), 0);
  }
  if (benefit.target_scope === 'category' && benefit.target_category) {
    const needle = benefit.target_category.trim().toLowerCase();
    return items
      .filter(i => (i.category ?? '').trim().toLowerCase() === needle)
      .reduce((s, i) => s + Math.max(0, i.subtotal), 0);
  }
  return 0;
}

function computeRuleAmount(
  benefit: MemberBenefitRecord,
  eligibleBase: number
): number {
  if (eligibleBase <= 0 || benefit.benefit_value <= 0) return 0;
  const raw =
    benefit.value_type === 'percentage'
      ? (eligibleBase * benefit.benefit_value) / 100
      : benefit.benefit_value;
  return Math.max(0, Math.min(eligibleBase, Math.round(raw)));
}

/**
 * Deterministically evaluates active member benefits (`member_discount`, `cashback`, `free_item`)
 * for a checkout cart attached to an active member.
 *
 * Anti-loop invariant: cashback earned is calculated strictly on `netPayableAfterRedeem`
 * (after manual discount, stamp reward, member discount, and cashback redemption).
 *
 * @param params - Active benefits, cart line items, net subtotal after manual discount & stamp reward,
 *   customer cashback & stamp balances, and optional redeem cashback toggle.
 * @returns Computed monetary discounts, cashback redeemed/earned, and free-item awards.
 */
export function computeMemberBenefitsEffect(params: {
  benefits: readonly MemberBenefitRecord[];
  items: readonly CartItemForBenefit[];
  netAfterManualAndStamp: number;
  customerCashbackBalance: number;
  customerStampBalanceAfterStampOps: number;
  redeemCashbackRequested?: boolean;
  requestedFreeBenefitIds?: readonly string[];
  now?: Date;
}): MemberBenefitsEffect {
  const now = params.now ?? new Date();
  const active = params.benefits.filter(b => isMemberBenefitActive(b, now));
  const safeNet = Math.max(0, Math.round(params.netAfterManualAndStamp * 100) / 100);
  const safeCashbackBalance = Math.max(0, Math.floor(params.customerCashbackBalance));

  // 1. Best active member_discount (single non-stacking best rule to protect margin)
  let bestDiscount = 0;
  let appliedDiscountBenefit: MemberBenefitsEffect['appliedDiscountBenefit'] = null;
  for (const b of active) {
    if (b.benefit_type !== 'member_discount') continue;
    const eligible = getEligibleSubtotal(b, params.items, safeNet);
    if (eligible <= 0 || safeNet < Number(b.min_purchase_amount || 0)) continue;
    const amount = Math.min(safeNet, computeRuleAmount(b, eligible));
    if (amount > bestDiscount) {
      bestDiscount = amount;
      appliedDiscountBenefit = { id: b.id, name: b.name, amount };
    }
  }

  const afterMemberDiscount = Math.max(0, Math.round((safeNet - bestDiscount) * 100) / 100);

  // 2. Optional cashback balance redemption (clamped to available balance & remaining payable)
  const cashbackRedeemed = params.redeemCashbackRequested
    ? Math.max(0, Math.min(safeCashbackBalance, Math.floor(afterMemberDiscount)))
    : 0;

  const netPayableAfterRedeem = Math.max(
    0,
    Math.round((afterMemberDiscount - cashbackRedeemed) * 100) / 100
  );

  // 3. Best active cashback earn rule (strictly computed on netPayableAfterRedeem — anti-loop!)
  let bestCashbackEarn = 0;
  let appliedCashbackBenefit: MemberBenefitsEffect['appliedCashbackBenefit'] = null;
  for (const b of active) {
    if (b.benefit_type !== 'cashback') continue;
    if (netPayableAfterRedeem <= 0 || netPayableAfterRedeem < Number(b.min_purchase_amount || 0)) {
      continue;
    }
    const eligibleRaw = getEligibleSubtotal(b, params.items, netPayableAfterRedeem);
    const eligible = Math.min(eligibleRaw, netPayableAfterRedeem);
    if (eligible <= 0) continue;
    let earned = computeRuleAmount(b, eligible);
    if (b.max_cashback_amount !== null && b.max_cashback_amount !== undefined) {
      const cap = Math.max(0, Math.floor(Number(b.max_cashback_amount)));
      earned = Math.min(earned, cap);
    }
    if (earned > bestCashbackEarn) {
      bestCashbackEarn = earned;
      appliedCashbackBenefit = { id: b.id, name: b.name, amount: earned };
    }
  }

  // 4. Eligible free_item benefits
  let remainingStamps = Math.max(0, Math.floor(params.customerStampBalanceAfterStampOps));
  const requestedSet =
    params.requestedFreeBenefitIds && params.requestedFreeBenefitIds.length > 0
      ? new Set(params.requestedFreeBenefitIds)
      : null;

  const freeItems: FreeItemAward[] = [];
  let stampsCostForFreeItems = 0;

  for (const b of active) {
    if (b.benefit_type !== 'free_item' || !b.free_product_id) continue;
    if (netPayableAfterRedeem < Number(b.min_purchase_amount || 0)) continue;
    const cost = Math.max(0, Math.floor(Number(b.stamps_cost || 0)));
    // Paid-with-stamps freebies require explicit opt-in via requestedFreeBenefitIds;
    // zero-stamp bonus freebies auto-qualify when min purchase is met.
    if (cost > 0 && (!requestedSet || !requestedSet.has(b.id))) continue;
    if (requestedSet && cost === 0 && !requestedSet.has(b.id)) continue;
    if (cost > remainingStamps) continue;

    remainingStamps -= cost;
    stampsCostForFreeItems += cost;
    freeItems.push({
      benefit_id: b.id,
      benefit_name: b.name,
      product_id: b.free_product_id,
      product_name: b.free_product_name || b.name,
      qty: Math.max(1, Math.floor(Number(b.free_qty || 1))),
      stamps_cost: cost,
    });
  }

  return {
    appliedDiscountBenefit,
    memberDiscountAmount: bestDiscount,
    cashbackRedeemed,
    cashbackEarned: bestCashbackEarn,
    appliedCashbackBenefit,
    freeItems,
    stampsCostForFreeItems,
  };
}
