use chrono::{DateTime, Utc};
use crate::offline_catalog::{PricingTierDto, ProductDiscountDto};

const PERCENT_DIVISOR: f64 = 100.0;

/// Returns whether a product/category discount is active at the given timestamp `now`.
pub fn is_discount_active_at(disc: &ProductDiscountDto, now: DateTime<Utc>) -> bool {
    if let Some(raw) = disc.starts_at.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(parsed) = DateTime::parse_from_rfc3339(raw) {
            if parsed.with_timezone(&Utc) > now {
                return false;
            }
        }
    }
    if let Some(raw) = disc.expires_at.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(parsed) = DateTime::parse_from_rfc3339(raw) {
            if parsed.with_timezone(&Utc) < now {
                return false;
            }
        }
    }
    true
}

/// Normalizes direct retail stock and auto-convert parent packaging stock into a sellable integer cap.
pub fn compute_effective_stock(direct_stock: f64, auto_convert_stock: i64) -> i64 {
    let direct = if direct_stock.is_finite() && direct_stock > 0.0 {
        direct_stock.floor() as i64
    } else {
        0
    };
    direct.saturating_add(auto_convert_stock.max(0))
}

/// Returns whether a wholesale pricing tier is active at the given timestamp `now`.
pub fn is_tier_active_at(tier: &PricingTierDto, now: DateTime<Utc>) -> bool {
    if let Some(raw) = tier.starts_at.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(parsed) = DateTime::parse_from_rfc3339(raw) {
            if parsed.with_timezone(&Utc) > now {
                return false;
            }
        }
    }
    if let Some(raw) = tier.expires_at.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(parsed) = DateTime::parse_from_rfc3339(raw) {
            if parsed.with_timezone(&Utc) < now {
                return false;
            }
        }
    }
    true
}

/// Resolves the highest matching wholesale pricing tier for `qty`.
pub fn get_tier_price<'a>(
    qty: f64,
    base_price: f64,
    tiers: &'a [PricingTierDto],
) -> (f64, Option<&'a str>) {
    get_tier_price_at(qty, base_price, tiers, Utc::now())
}

/// Resolves the highest matching active wholesale pricing tier for `qty` at reference timestamp `now`.
pub fn get_tier_price_at<'a>(
    qty: f64,
    base_price: f64,
    tiers: &'a [PricingTierDto],
    now: DateTime<Utc>,
) -> (f64, Option<&'a str>) {
    if tiers.is_empty() {
        return (base_price, None);
    }

    let mut active_price = base_price;
    let mut active_name: Option<&'a str> = None;
    let mut max_min_qty = -1.0_f64;

    for tier in tiers {
        if !is_tier_active_at(tier, now) {
            continue;
        }
        if qty >= tier.min_qty && tier.min_qty > max_min_qty {
            max_min_qty = tier.min_qty;
            active_price = tier.tier_price;
            if !tier.name.trim().is_empty() {
                active_name = Some(tier.name.as_str());
            } else {
                active_name = None;
            }
        }
    }

    (active_price, active_name)
}

/// Computes the final rounded unit price after applying tier pricing and active product discount.
pub fn compute_unit_price<'a>(
    qty: f64,
    base_price: f64,
    tiers: &'a [PricingTierDto],
    active_discount: Option<&ProductDiscountDto>,
) -> (f64, Option<&'a str>) {
    compute_unit_price_at(qty, base_price, tiers, active_discount, Utc::now())
}

/// Computes the final rounded unit price at an explicit reference timestamp `now`.
pub fn compute_unit_price_at<'a>(
    qty: f64,
    base_price: f64,
    tiers: &'a [PricingTierDto],
    active_discount: Option<&ProductDiscountDto>,
    now: DateTime<Utc>,
) -> (f64, Option<&'a str>) {
    let (tier_price, tier_name) = get_tier_price_at(qty, base_price, tiers, now);
    let mut final_price = tier_price;

    if let Some(disc) = active_discount {
        if is_discount_active_at(disc, now) {
            if disc.value_type == "percentage" {
                final_price = (tier_price * (1.0 - disc.discount_value / PERCENT_DIVISOR)).max(0.0);
            } else {
                final_price = (tier_price - disc.discount_value).max(0.0);
            }
        }
    }

    (final_price.round(), tier_name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_tier_and_product_discount_parity() {
        let tiers = vec![
            PricingTierDto {
                id: None,
                product_id: None,
                min_qty: 3.0,
                tier_price: 9_000.0,
                name: "Grosir 3+".to_string(),
                starts_at: None,
                expires_at: None,
            },
            PricingTierDto {
                id: None,
                product_id: None,
                min_qty: 10.0,
                tier_price: 8_000.0,
                name: "Grosir 10+".to_string(),
                starts_at: None,
                expires_at: None,
            },
        ];

        assert_eq!(compute_unit_price(2.0, 10_000.0, &tiers, None), (10_000.0, None));
        assert_eq!(
            compute_unit_price(5.0, 10_000.0, &tiers, None),
            (9_000.0, Some("Grosir 3+"))
        );
        let disc = ProductDiscountDto {
            id: "d1".to_string(),
            name: "Promo".to_string(),
            discount_type: "product".to_string(),
            value_type: "percentage".to_string(),
            discount_value: 10.0,
            starts_at: None,
            expires_at: None,
        };
        assert_eq!(
            compute_unit_price(10.0, 10_000.0, &tiers, Some(&disc)),
            (7_200.0, Some("Grosir 10+"))
        );
        let now = DateTime::parse_from_rfc3339("2026-12-28T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let expired = ProductDiscountDto {
            starts_at: Some("2026-12-27T00:00:00Z".to_string()),
            expires_at: Some("2026-12-28T11:59:59Z".to_string()),
            ..disc.clone()
        };
        assert_eq!(
            compute_unit_price_at(10.0, 10_000.0, &tiers, Some(&expired), now),
            (8_000.0, Some("Grosir 10+"))
        );
        let future = ProductDiscountDto {
            starts_at: Some("2026-12-28T12:00:01Z".to_string()),
            expires_at: None,
            ..disc
        };
        assert_eq!(
            compute_unit_price_at(10.0, 10_000.0, &tiers, Some(&future), now),
            (8_000.0, Some("Grosir 10+"))
        );
        assert_eq!(compute_effective_stock(3.7, 12), 15);
    }

    #[test]
    fn skips_expired_and_future_pricing_tiers() {
        let now = DateTime::parse_from_rfc3339("2027-01-01T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let tiers = vec![
            PricingTierDto {
                id: Some("expired".to_string()),
                product_id: None,
                min_qty: 3.0,
                tier_price: 7_500.0,
                name: "Expired 3+".to_string(),
                starts_at: Some("2026-12-01T00:00:00Z".to_string()),
                expires_at: Some("2026-12-31T23:59:59Z".to_string()),
            },
            PricingTierDto {
                id: Some("future".to_string()),
                product_id: None,
                min_qty: 5.0,
                tier_price: 7_000.0,
                name: "Future 5+".to_string(),
                starts_at: Some("2027-01-02T00:00:00Z".to_string()),
                expires_at: None,
            },
            PricingTierDto {
                id: Some("permanent".to_string()),
                product_id: None,
                min_qty: 10.0,
                tier_price: 8_500.0,
                name: "Permanen 10+".to_string(),
                starts_at: None,
                expires_at: None,
            },
        ];

        assert_eq!(
            compute_unit_price_at(3.0, 10_000.0, &tiers, None, now),
            (10_000.0, None)
        );
        assert_eq!(
            compute_unit_price_at(5.0, 10_000.0, &tiers, None, now),
            (10_000.0, None)
        );
        assert_eq!(
            compute_unit_price_at(10.0, 10_000.0, &tiers, None, now),
            (8_500.0, Some("Permanen 10+"))
        );
    }
}
