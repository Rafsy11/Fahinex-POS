/**
 * Server reachability circuit-breaker helpers for distinguishing backend server outages
 * from OS network-adapter state (`navigator.onLine`).
 *
 * `navigator.onLine` stays `true` whenever Wi-Fi/LAN is connected even if the POS server
 * process stops. Combine active `/api/health` probing with transport-error tracking to
 * detect outages quickly without flapping on transient blips.
 */

export const DEFAULT_HEALTH_PROBE_TIMEOUT_MS = 3_000;
export const WEB_HEALTH_POLL_INTERVAL_MS = 15_000;
export const FAILOVER_FAILURE_THRESHOLD = 2;
export const RECOVERY_SUCCESS_THRESHOLD = 2;

const TRANSPORT_ERROR_PATTERN =
  /failed to fetch|networkerror|load failed|err_connection|econnrefused|fetch failed|connection refused|network request failed/i;

export interface HealthProbeResult {
  ok: boolean;
  status: number;
}

export interface ReachabilityStepResult {
  offline: boolean;
  changed: boolean;
}

/**
 * Determines whether a thrown error from `fetch()` represents a transport/server-down failure
 * rather than an ordinary application validation error.
 *
 * @param err - Caught error value from a `fetch()` call.
 * @returns `true` for network failures, connection refusals, or timeouts.
 * @example
 * isTransportFailureError(new TypeError('Failed to fetch')); // true
 * isTransportFailureError(new Error('HTTP 400 validation failed')); // false
 */
export function isTransportFailureError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof TypeError) return true;
  if (typeof err === 'object' && 'name' in err) {
    const name = String((err as { name?: unknown }).name ?? '');
    if (name === 'AbortError' || name === 'TimeoutError') {
      return true;
    }
  }
  const msg = err instanceof Error ? err.message : String(err);
  return TRANSPORT_ERROR_PATTERN.test(msg);
}

/**
 * Probes `/api/health` with cache bypass, low background fetch priority, and an explicit
 * `AbortController` timeout (cleaned up immediately on completion).
 *
 * @param timeoutMs - Maximum wait time in milliseconds before aborting.
 * @param fetchImpl - Optional fetch implementation for unit testing.
 * @returns `{ ok, status }` where HTTP 2xx is healthy and network/5xx/timeout returns `ok: false`.
 * @example
 * const res = await probeServerHealth(3000);
 */
export async function probeServerHealth(
  timeoutMs = DEFAULT_HEALTH_PROBE_TIMEOUT_MS,
  fetchImpl: typeof fetch = fetch
): Promise<HealthProbeResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl('/api/health', {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
      priority: 'low',
    } as RequestInit);
    return {
      ok: res.ok,
      status: res.status,
    };
  } catch {
    return {
      ok: false,
      status: 0,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Asymmetric hysteresis tracker that prevents online/offline flapping on brief network blips.
 *
 * @example
 * const tracker = new ServerReachabilityTracker();
 * tracker.recordFailure(); // { offline: false, changed: false }
 * tracker.recordFailure(); // { offline: true, changed: true }
 */
export class ServerReachabilityTracker {
  private offline = false;
  private consecutiveFailures = 0;
  private consecutiveSuccesses = 0;
  private readonly failureThreshold: number;
  private readonly recoveryThreshold: number;

  constructor(
    failureThreshold = FAILOVER_FAILURE_THRESHOLD,
    recoveryThreshold = RECOVERY_SUCCESS_THRESHOLD
  ) {
    this.failureThreshold = Math.max(1, Math.floor(failureThreshold));
    this.recoveryThreshold = Math.max(1, Math.floor(recoveryThreshold));
  }

  /**
   * Returns current tracked offline state.
   */
  isOffline(): boolean {
    return this.offline;
  }

  /**
   * Records a failed server health probe or transport error.
   *
   * @param immediate - When `true`, trips offline immediately without waiting for threshold.
   */
  recordFailure(immediate = false): ReachabilityStepResult {
    this.consecutiveSuccesses = 0;
    this.consecutiveFailures += 1;
    const shouldTrip = immediate || this.consecutiveFailures >= this.failureThreshold;
    const changed = !this.offline && shouldTrip;
    if (shouldTrip) {
      this.offline = true;
    }
    return { offline: this.offline, changed };
  }

  /**
   * Records a successful server health probe or API response.
   *
   * @param immediate - When `true`, recovers online immediately without waiting for threshold.
   */
  recordSuccess(immediate = false): ReachabilityStepResult {
    this.consecutiveFailures = 0;
    this.consecutiveSuccesses += 1;
    const shouldRecover = immediate || this.consecutiveSuccesses >= this.recoveryThreshold;
    const changed = this.offline && shouldRecover;
    if (shouldRecover) {
      this.offline = false;
    }
    return { offline: this.offline, changed };
  }
}
