import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ServerReachabilityTracker,
  isTransportFailureError,
  probeServerHealth,
} from '../lib/network/server-reachability';
import {
  listenTauriEvent,
  offlineStageCartHandoff,
  openOfflinePos,
} from '../lib/desktop/tauri-bridge';

test('ServerReachabilityTracker enforces anti-flapping hysteresis and immediate override', () => {
  const tracker = new ServerReachabilityTracker(2, 2);
  assert.equal(tracker.isOffline(), false);

  // Single failure must NOT flip offline
  assert.deepEqual(tracker.recordFailure(), { offline: false, changed: false });
  // Success resets failure streak
  assert.deepEqual(tracker.recordSuccess(), { offline: false, changed: false });
  // Two consecutive failures flip offline
  assert.deepEqual(tracker.recordFailure(), { offline: false, changed: false });
  assert.deepEqual(tracker.recordFailure(), { offline: true, changed: true });
  // Further failure keeps offline without re-emitting change
  assert.deepEqual(tracker.recordFailure(), { offline: true, changed: false });

  // Single success must NOT recover immediately
  assert.deepEqual(tracker.recordSuccess(), { offline: true, changed: false });
  // Failure resets recovery streak
  assert.deepEqual(tracker.recordFailure(), { offline: true, changed: false });
  // Two consecutive successes recover online
  assert.deepEqual(tracker.recordSuccess(), { offline: true, changed: false });
  assert.deepEqual(tracker.recordSuccess(), { offline: false, changed: true });

  // Immediate failure/success override
  assert.deepEqual(tracker.recordFailure(true), { offline: true, changed: true });
  assert.deepEqual(tracker.recordSuccess(true), { offline: false, changed: true });
});

test('isTransportFailureError separates network/timeout failures from app errors', () => {
  assert.equal(isTransportFailureError(new TypeError('Failed to fetch')), true);
  assert.equal(isTransportFailureError(new DOMException('timed out', 'TimeoutError')), true);
  assert.equal(isTransportFailureError(new DOMException('aborted', 'AbortError')), true);
  assert.equal(isTransportFailureError(new Error('net::ERR_CONNECTION_REFUSED')), true);
  assert.equal(isTransportFailureError(new Error('HTTP 400 validation failed')), false);
  assert.equal(isTransportFailureError(null), false);
});

test('probeServerHealth sends cache no-store, low priority, and handles 200/503/network/timeout', async () => {
  const seenInits: RequestInit[] = [];

  const okFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    seenInits.push(init ?? {});
    return new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
  }) as typeof fetch;
  assert.deepEqual(await probeServerHealth(200, okFetch), { ok: true, status: 200 });
  assert.equal(seenInits[0].cache, 'no-store');
  assert.equal((seenInits[0] as Record<string, unknown>).priority, 'low');

  const down503Fetch = (async () => new Response('not_ready', { status: 503 })) as typeof fetch;
  assert.deepEqual(await probeServerHealth(200, down503Fetch), { ok: false, status: 503 });

  const rejectFetch = (async () => {
    throw new TypeError('Failed to fetch');
  }) as typeof fetch;
  assert.deepEqual(await probeServerHealth(200, rejectFetch), { ok: false, status: 0 });

  const slowFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    return await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(new DOMException('aborted', 'AbortError'));
      });
    });
  }) as typeof fetch;
  assert.deepEqual(await probeServerHealth(30, slowFetch), { ok: false, status: 0 });
});

test('tauri-bridge openOfflinePos, offlineStageCartHandoff, and listenTauriEvent wire IPC cleanly', async () => {
  const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
  let capturedHandler: ((ev: { event: string; payload: unknown }) => void) | null = null;
  let unlistened = false;

  const originalWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = {
    __TAURI__: {
      core: {
        invoke: async (cmd: string, args?: Record<string, unknown>) => {
          calls.push({ cmd, args });
          return undefined;
        },
      },
      event: {
        listen: async (
          _eventName: string,
          handler: (ev: { event: string; payload: unknown }) => void
        ) => {
          capturedHandler = handler;
          return () => {
            unlistened = true;
          };
        },
      },
    },
  };

  try {
    await openOfflinePos('manual');
    assert.deepEqual(calls[0], { cmd: 'open_offline_pos', args: { reason: 'manual' } });

    const handoff = {
      scope_key: 't1:o1',
      discount: 2000,
      items: [
        {
          id: 'p1',
          is_manual: false,
          barcode: '8991',
          name: 'Teh',
          qty: 2,
          price: 5000,
          subtotal: 10000,
        },
      ],
    };
    await offlineStageCartHandoff(handoff, true);
    assert.deepEqual(calls[1], {
      cmd: 'offline_stage_cart_handoff',
      args: { handoff, checkoutBusy: true },
    });

    const received: unknown[] = [];
    const unlisten = await listenTauriEvent('fahinex://server-health', payload => {
      received.push(payload);
    });
    assert.ok(capturedHandler);
    (capturedHandler as (ev: { event: string; payload: unknown }) => void)({
      event: 'fahinex://server-health',
      payload: { reachable: false, switching_to_offline: true },
    });
    assert.deepEqual(received, [{ reachable: false, switching_to_offline: true }]);
    unlisten();
    assert.equal(unlistened, true);
  } finally {
    if (originalWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = originalWindow;
    }
  }
});
