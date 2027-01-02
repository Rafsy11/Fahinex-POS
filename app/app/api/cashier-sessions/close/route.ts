import { beginTransaction } from '@/lib/transaction';
import { queryShiftCashSummary } from '@/lib/cashier-session';
import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { KASIR_OPERATOR_ROLES, requireAuth, requireRole } from '@/lib/rbac';
import { enforceRateLimit } from '@/lib/rate-limiter';
import { logAudit, getClientIp, getUserAgent } from '@/lib/audit-logger';
import { apiError } from '@/lib/api/response';

const WEBHOOK_TIMEOUT_MS = 5_000;
const MINUTES_PER_DAY = 1440;
const MAX_EARLY_CLOSE_WINDOW_MINUTES = 12 * 60;

function parseHhMmToMinutes(value: string | null | undefined): number | null {
  if (!value || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) return null;
  const [hh, mm] = value.split(':').map(Number);
  return hh * 60 + mm;
}

function getCurrentJakartaMinutes(now: Date): { hhmm: string; minutes: number } {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Jakarta',
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
    }).formatToParts(now);
    const hh = Number(parts.find(p => p.type === 'hour')?.value ?? '0') % 24;
    const mm = Number(parts.find(p => p.type === 'minute')?.value ?? '0');
    return {
      hhmm: `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`,
      minutes: hh * 60 + mm,
    };
  } catch {
    const wib = new Date(now.getTime() + 7 * 60 * 60 * 1000);
    const hh = wib.getUTCHours();
    const mm = wib.getUTCMinutes();
    return {
      hhmm: `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`,
      minutes: hh * 60 + mm,
    };
  }
}

class SessionBusinessError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, status: number, details?: Record<string, unknown>) {
    super(message);
    this.name = 'SessionBusinessError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export async function POST(req: NextRequest) {
  const { errorResponse, userId: cashierId, userRole, tenantContext } = requireAuth(req);
  if (errorResponse) return errorResponse;

  const forbidden = requireRole(req, KASIR_OPERATOR_ROLES);
  if (forbidden) return forbidden;

  const rateLimited = enforceRateLimit(req, 'API_WRITE', '/api/cashier-sessions/close');
  if (rateLimited) return rateLimited;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return apiError('invalid_json', 'Format JSON tidak valid.', 400);
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return apiError('validation_error', 'Payload penutupan shift tidak valid.', 400);
  }

  try {
    const { actualCash, notes } = body as { actualCash?: unknown; notes?: unknown };
    if (
      actualCash === null ||
      actualCash === undefined ||
      typeof actualCash === 'boolean' ||
      (typeof actualCash === 'string' && actualCash.trim() === '')
    ) {
      return apiError('validation_error', 'Jumlah uang fisik aktual wajib diisi.', 400);
    }

    const actualCashNum = Number(actualCash);
    if (!Number.isFinite(actualCashNum) || actualCashNum < 0) {
      return apiError('validation_error', 'Jumlah uang fisik aktual tidak valid.', 400);
    }

    const client = await db.connect();
    let inTx = false;
    try {
      await beginTransaction(client, tenantContext);
      inTx = true;

      const activeRes = await client.query(
        `SELECT id, starting_cash, opened_at FROM warung.cashier_sessions
         WHERE cashier_id = $1 AND status = 'open'
         ORDER BY opened_at DESC LIMIT 1 FOR UPDATE`,
        [cashierId]
      );

      if (activeRes.rows.length === 0) {
        throw new SessionBusinessError(
          'no_active_shift',
          'Tidak ditemukan sesi kasir aktif untuk ditutup.',
          404
        );
      }

      const session = activeRes.rows[0];
      const sessionId = session.id as string;
      const startingCash = Number(session.starting_cash);

      const pending = await client.query(
        "SELECT id FROM warung.sales WHERE session_id=$1 AND status='pending' LIMIT 1",
        [sessionId]
      );
      if (pending.rows.length) {
        throw new SessionBusinessError(
          'pending_qris_exists',
          'Selesaikan atau batalkan pembayaran QRIS tertunda sebelum menutup shift.',
          409
        );
      }

      const summary = await queryShiftCashSummary(client, sessionId, startingCash);
      const {
        cashSales,
        qrisSales,
        qrisCashChange,
        transferSales,
        totalCashIn,
        totalCashOut,
        totalCashOpex,
        voidedSalesTotal,
        expectedCash,
      } = summary;
      const cashDifference = Math.round((actualCashNum - expectedCash) * 100) / 100;

      const updateRes = await client.query(
        `UPDATE warung.cashier_sessions
         SET status = 'closed',
             closed_at = NOW(),
             expected_cash = $1,
             actual_cash = $2,
             cash_difference = $3,
             total_cash_sales = $4,
             total_qris_sales = $5,
             total_transfer_sales = $6,
             total_cash_in = $7,
             total_cash_out = $8,
             total_cash_opex = $9,
             total_voided_sales = $10,
             total_debt_sales = 0,
             notes = $11
         WHERE id = $12
         RETURNING id, closed_at, starting_cash, expected_cash, actual_cash, cash_difference,
                   total_cash_sales, total_qris_sales, total_transfer_sales,
                   total_cash_in, total_cash_out, total_cash_opex, total_voided_sales`,
        [
          expectedCash,
          actualCashNum,
          cashDifference,
          cashSales,
          qrisSales,
          transferSales,
          totalCashIn,
          totalCashOut,
          totalCashOpex,
          voidedSalesTotal,
          typeof notes === 'string' && notes.trim() ? notes.trim() : null,
          sessionId,
        ]
      );

      let earlyCloseAlert: {
        reasons: string[];
        closedAtHhMm: string;
        scheduledClosingTime: string | null;
        minutesEarly: number;
        durationMinutes: number;
      } | null = null;

      if (userRole !== 'owner') {
        const policyRes = await client.query<{
          shift_closing_time: string | null;
          shift_early_close_threshold_minutes: number | null;
          shift_min_duration_minutes: number | null;
        }>(
          `SELECT shift_closing_time, shift_early_close_threshold_minutes, shift_min_duration_minutes
           FROM core.outlets
           WHERE id = $1 AND tenant_id = $2
           LIMIT 1`,
          [tenantContext.outletId, tenantContext.tenantId]
        );
        const policy = policyRes.rows[0];
        if (policy) {
          const closedAtDate = new Date(updateRes.rows[0].closed_at as string | Date);
          const openedAtDate = new Date(session.opened_at as string | Date);
          const durationMinutes = Math.max(
            0,
            Math.floor((closedAtDate.getTime() - openedAtDate.getTime()) / 60_000)
          );
          const { minutes: openedMinutes } = getCurrentJakartaMinutes(openedAtDate);
          const { hhmm: closedAtHhMm, minutes: closedMinutes } = getCurrentJakartaMinutes(closedAtDate);
          const scheduledMinutes = parseHhMmToMinutes(policy.shift_closing_time);
          const thresholdMinutes = Number(policy.shift_early_close_threshold_minutes ?? 30);
          const minDurationMinutes = Number(policy.shift_min_duration_minutes ?? 0);

          const reasons: string[] = [];
          let minutesEarly = 0;
          if (scheduledMinutes !== null) {
            const minutesUntilScheduledClose =
              (scheduledMinutes - closedMinutes + MINUTES_PER_DAY) % MINUTES_PER_DAY;
            const scheduledWindowFromOpen =
              (scheduledMinutes - openedMinutes + MINUTES_PER_DAY) % MINUTES_PER_DAY;
            if (
              scheduledWindowFromOpen > 0 &&
              durationMinutes < scheduledWindowFromOpen &&
              minutesUntilScheduledClose > thresholdMinutes &&
              minutesUntilScheduledClose <= MAX_EARLY_CLOSE_WINDOW_MINUTES
            ) {
              minutesEarly = minutesUntilScheduledClose;
              reasons.push(
                `ditutup ${minutesUntilScheduledClose} menit lebih awal dari jadwal ${policy.shift_closing_time} WIB (pukul ${closedAtHhMm} WIB)`
              );
            }
          }
          if (minDurationMinutes > 0 && durationMinutes < minDurationMinutes) {
            reasons.push(
              `durasi shift ${durationMinutes} menit lebih singkat dari minimum ${minDurationMinutes} menit`
            );
          }

          if (reasons.length > 0) {
            const actorRes = await client.query<{ actor_name: string }>(
              `SELECT COALESCE(NULLIF(full_name, ''), username, 'Kasir') AS actor_name
               FROM core.users WHERE id = $1 LIMIT 1`,
              [cashierId]
            );
            const actorName = actorRes.rows[0]?.actor_name || 'Kasir';
            const title = `Shift ditutup lebih awal oleh ${actorName}`;
            const message = `${actorName} menutup shift lebih awal: ${reasons.join('; ')}.`;
            await client.query(
              `INSERT INTO warung.owner_notifications (
                 tenant_id, outlet_id, actor_user_id, actor_name, category,
                 title, message, metadata, approval_status
               ) VALUES ($1, $2, $3, $4, 'shift_early_close', $5, $6, $7::jsonb, 'info')`,
              [
                tenantContext.tenantId,
                tenantContext.outletId,
                cashierId,
                actorName,
                title,
                message,
                JSON.stringify({
                  session_id: sessionId,
                  closed_at_wib: closedAtHhMm,
                  scheduled_closing_time: policy.shift_closing_time,
                  minutes_early: minutesEarly,
                  threshold_minutes: thresholdMinutes,
                  duration_minutes: durationMinutes,
                  min_duration_minutes: minDurationMinutes,
                  cash_difference: cashDifference,
                }),
              ]
            );
            earlyCloseAlert = {
              reasons,
              closedAtHhMm,
              scheduledClosingTime: policy.shift_closing_time,
              minutesEarly,
              durationMinutes,
            };
          }
        }
      }

      await client.query('COMMIT');
      inTx = false;

      void logAudit({
        tenant_id: tenantContext.tenantId,
        user_id: cashierId || undefined,
        action: 'closing_perform',
        resource_type: 'cashier_session',
        resource_id: sessionId,
        ip_address: getClientIp(req),
        user_agent: getUserAgent(req),
        status: 'success',
        metadata: {
          expectedCash,
          actualCash: actualCashNum,
          cashDifference,
          cashSales,
          qrisSales,
          qrisCashChange,
          transferSales,
          totalCashIn,
          totalCashOut,
          totalCashOpex,
          voidedSalesTotal,
        },
      });

      const shiftWebhookUrl = process.env.N8N_SHIFT_ALERT_WEBHOOK_URL;
      if (shiftWebhookUrl) {
        fetch(shiftWebhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ session_id: sessionId }),
          signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
        }).catch(err => console.error('Failed to trigger daily closing recap:', err));
      }

      return NextResponse.json({
        success: true,
        session: updateRes.rows[0],
        ...(earlyCloseAlert ? { early_close_alert: earlyCloseAlert } : {}),
      });
    } catch (e) {
      if (inTx) {
        await client.query('ROLLBACK').catch(() => {});
      }
      if (e instanceof SessionBusinessError) {
        return apiError(e.code, e.message, e.status, e.details);
      }
      console.error('close session tx error:', e);
      return apiError('internal_error', 'Gagal memproses penutupan sesi kasir.', 500);
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('close session POST error:', err);
    return apiError('internal_error', 'Gagal memproses penutupan sesi kasir.', 500);
  }
}
