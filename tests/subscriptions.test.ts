import assert from 'node:assert/strict';
import test from 'node:test';
import type { SupabaseClient } from '@supabase/supabase-js';
import { watchJoinRequests } from '../frontend/src/lib/cloud';
import { createResubscribingSlot, retryBackoffMs, startPairingPoll } from '../frontend/src/lib/polling';
import { supabaseDb } from '../frontend/src/lib/sbdb';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

type FakeDocument = {
  hidden: boolean;
  listeners: Set<() => void>;
  addEventListener: (event: string, fn: () => void) => void;
  removeEventListener: (event: string, fn: () => void) => void;
  setHidden: (next: boolean) => void;
};

function installFakeDocument(initialHidden = false): { doc: FakeDocument; restore: () => void } {
  const prev = (globalThis as { document?: unknown }).document;
  const listeners = new Set<() => void>();
  const doc: FakeDocument = {
    hidden: initialHidden,
    listeners,
    addEventListener(event, fn) {
      if (event === 'visibilitychange') listeners.add(fn);
    },
    removeEventListener(event, fn) {
      if (event === 'visibilitychange') listeners.delete(fn);
    },
    setHidden(next) {
      doc.hidden = next;
      for (const fn of [...listeners]) fn();
    },
  };
  (globalThis as { document?: unknown }).document = doc;
  return {
    doc,
    restore() {
      if (prev === undefined) delete (globalThis as { document?: unknown }).document;
      else (globalThis as { document?: unknown }).document = prev;
    },
  };
}

type StubSupabaseControls = {
  client: SupabaseClient;
  docsCalls: number;
  devicesCalls: number;
  activeChannels: number;
  triggerRealtime: (table: 'docs' | 'devices') => void;
  setDocsHandler: (fn: () => Promise<{ data: unknown; error: unknown }>) => void;
  setDevicesHandler: (fn: () => Promise<{ data: unknown; error: unknown }>) => void;
};

function createStubSupabase(): StubSupabaseControls {
  let docsHandler = async () => ({ data: [], error: null as unknown });
  let devicesHandler = async () => ({ data: [], error: null as unknown });
  const channelHandlers = new Map<object, { table: string; cb: () => void }>();

  const controls: StubSupabaseControls = {
    docsCalls: 0,
    devicesCalls: 0,
    activeChannels: 0,
    triggerRealtime(table) {
      for (const entry of channelHandlers.values()) {
        if (entry.table === table) entry.cb();
      }
    },
    setDocsHandler(fn) {
      docsHandler = fn;
    },
    setDevicesHandler(fn) {
      devicesHandler = fn;
    },
    client: null as unknown as SupabaseClient,
  };

  const client = {
    from(table: string) {
      if (table === 'docs') {
        const builder = {
          select() { return builder; },
          eq() { return builder; },
          order() { return builder; },
          limit() {
            controls.docsCalls += 1;
            return docsHandler();
          },
          maybeSingle() {
            controls.docsCalls += 1;
            return docsHandler();
          },
        };
        return builder;
      }
      if (table === 'devices') {
        const builder = {
          select() { return builder; },
          eq() { return builder; },
          gte() { return builder; },
          order() {
            controls.devicesCalls += 1;
            return devicesHandler();
          },
        };
        return builder;
      }
      throw new Error(`Unexpected table: ${table}`);
    },
    channel() {
      const ch = {
        on(_type: string, filter: { table: string }, cb: () => void) {
          channelHandlers.set(ch, { table: filter.table, cb });
          return ch;
        },
        subscribe() {
          controls.activeChannels += 1;
          return ch;
        },
      };
      return ch;
    },
    async removeChannel(ch: object) {
      if (channelHandlers.delete(ch)) controls.activeChannels -= 1;
      return 'ok';
    },
  };

  controls.client = client as unknown as SupabaseClient;
  return controls;
}

test('disconnect benchmark: 5 consecutive unavailable errors keep 1 subscription and 1 timer per slot with bounded backoff', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { restore } = installFakeDocument(false);
  try {
    const stub = createStubSupabase();
    let failMode = true;
    stub.setDocsHandler(async () => {
      if (failMode) return { data: null, error: { name: 'TypeError', message: 'Failed to fetch' } };
      return { data: [], error: null };
    });

    const db = supabaseDb(stub.client);
    const activeHandles = { open: 0, closed: 0 };
    let totalSnaps = 0;

    const attachSlot = (slot: 'open' | 'closed', isOpen: boolean) =>
      createResubscribingSlot({
        attach: (next, error) => {
          activeHandles[slot] += 1;
          const off = db
            .collection('lots')
            .where('open', '==', isOpen)
            .orderBy(isOpen ? 'receivedAt' : 'closedAt', 'desc')
            .limit(100)
            .onSnapshot(next, error);
          let released = false;
          return () => {
            if (released) return;
            released = true;
            activeHandles[slot] -= 1;
            off();
          };
        },
        onSnapshot: () => {
          totalSnaps += 1;
        },
        onError: (f) => {
          assert.fail(`unexpected fatal error: ${f.code}`);
        },
        isAlive: () => true,
        random: () => 0,
      });

    const disposeOpen = attachSlot('open', true);
    const disposeClosed = attachSlot('closed', false);

    // Expected deterministic backoff sequence with random=0: 1500, 3000, 6000, 12000, 24000
    const expectedDelays = [1500, 3000, 6000, 12_000, 24_000];
    for (let i = 0; i < expectedDelays.length; i++) {
      await flushMicrotasks();
      // Failing subscription was disposed while waiting for retry timer
      assert.equal(activeHandles.open, 0, `open handle disposed after error #${i + 1}`);
      assert.equal(activeHandles.closed, 0, `closed handle disposed after error #${i + 1}`);

      // Just before backoff expires, no new subscription has been attached yet
      t.mock.timers.tick(expectedDelays[i] - 1);
      assert.equal(activeHandles.open, 0);
      assert.equal(activeHandles.closed, 0);

      // On backoff expiry, exactly 1 fresh subscription attaches per slot
      t.mock.timers.tick(1);
      assert.equal(activeHandles.open, 1, `open handle count stays 1 after reconnect #${i + 1}`);
      assert.equal(activeHandles.closed, 1, `closed handle count stays 1 after reconnect #${i + 1}`);
    }

    // Verify 6th consecutive backoff caps at 30,000 ms
    assert.equal(retryBackoffMs(5, () => 0), 30_000);
    assert.equal(retryBackoffMs(5, () => 0.99), 30_000);

    // Now recover: next retry succeeds and resets backoff to 1500 ms
    failMode = false;
    await flushMicrotasks();
    // 6th retry timer is capped at 30_000 ms
    t.mock.timers.tick(30_000);
    await flushMicrotasks();
    assert.equal(activeHandles.open, 1);
    assert.equal(activeHandles.closed, 1);
    assert.equal(totalSnaps, 2);

    // Verify exactly 1 60-second interval timer per slot (2 total docs calls per 60s, not 64)
    stub.docsCalls = 0;
    t.mock.timers.tick(60_000);
    await flushMicrotasks();
    assert.equal(stub.docsCalls, 2, 'exactly 1 60-second poll per slot');

    // Trigger one more unavailable error to confirm backoff reset to ~1500 ms
    failMode = true;
    t.mock.timers.tick(60_000);
    await flushMicrotasks();
    assert.equal(activeHandles.open, 0);
    t.mock.timers.tick(1500);
    assert.equal(activeHandles.open, 1, 'backoff reset to base 1500ms after successful snapshot');
    assert.equal(activeHandles.closed, 1);

    // Effect cleanup disposes active handles and pending retry timers
    disposeOpen();
    disposeClosed();
    assert.equal(activeHandles.open, 0);
    assert.equal(activeHandles.closed, 0);
    stub.docsCalls = 0;
    t.mock.timers.tick(120_000);
    await flushMicrotasks();
    assert.equal(stub.docsCalls, 0, 'no timers remain after cleanup');
  } finally {
    restore();
  }
});

test('hidden-tab benchmark: 5 minutes hidden emits 0 interval polls and 1 catch-up refresh on visible', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { doc, restore } = installFakeDocument(false);
  try {
    const stub = createStubSupabase();
    const db = supabaseDb(stub.client);

    let checkJoinCalls = 0;
    const stopQuery = db.collection('lots').where('open', '==', true).onSnapshot(() => undefined);
    const stopDoc = db.doc('lots/1').onSnapshot(() => undefined);
    const stopJoinWatch = watchJoinRequests(() => undefined, stub.client);
    const stopPair = startPairingPoll(async () => {
      checkJoinCalls += 1;
      return 'continue';
    }, 2500);

    // Let initial visible-mount fetches finish
    await flushMicrotasks();
    assert.equal(stub.docsCalls, 2);
    assert.equal(stub.devicesCalls, 1);
    assert.equal(checkJoinCalls, 1);

    // Hide the tab and reset counters
    doc.setHidden(true);
    stub.docsCalls = 0;
    stub.devicesCalls = 0;
    checkJoinCalls = 0;

    // Advance 5 full minutes (300,000 ms) while hidden
    t.mock.timers.tick(5 * 60_000);
    await flushMicrotasks();

    assert.equal(stub.docsCalls, 0, '0 sb.from("docs") interval calls while hidden');
    assert.equal(stub.devicesCalls, 0, '0 sb.from("devices") interval calls while hidden');
    assert.equal(checkJoinCalls, 0, '0 checkJoin calls while hidden');

    // Return to visible tab -> 1 catch-up refresh per watcher
    doc.setHidden(false);
    await flushMicrotasks();

    assert.equal(stub.docsCalls, 2, '1 catch-up refresh per docs subscription on visible');
    assert.equal(stub.devicesCalls, 1, '1 catch-up refresh for watchJoinRequests on visible');
    assert.equal(checkJoinCalls, 1, '1 catch-up poll for checkJoin on visible');

    // Cleanup removes all timers and visibilitychange listeners
    stopQuery();
    stopDoc();
    stopJoinWatch();
    stopPair();
    assert.equal(doc.listeners.size, 0, 'all visibilitychange listeners removed on cleanup');
  } finally {
    restore();
  }
});

test('concurrency guard: at most 1 in-flight request per watcher and 1 queued re-fetch after settlement', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { doc, restore } = installFakeDocument(false);
  try {
    const stub = createStubSupabase();

    // Track docRef.onSnapshot concurrency and ordering
    let docInFlight = 0;
    let docMaxInFlight = 0;
    const docQueue: Deferred<{ data: unknown; error: unknown }>[] = [];
    stub.setDocsHandler(() => {
      docInFlight += 1;
      docMaxInFlight = Math.max(docMaxInFlight, docInFlight);
      const d = deferred<{ data: unknown; error: unknown }>();
      docQueue.push(d);
      return d.promise.finally(() => {
        docInFlight -= 1;
      });
    });

    // Track watchJoinRequests concurrency
    let devInFlight = 0;
    let devMaxInFlight = 0;
    const devQueue: Deferred<{ data: unknown; error: unknown }>[] = [];
    stub.setDevicesHandler(() => {
      devInFlight += 1;
      devMaxInFlight = Math.max(devMaxInFlight, devInFlight);
      const d = deferred<{ data: unknown; error: unknown }>();
      devQueue.push(d);
      return d.promise.finally(() => {
        devInFlight -= 1;
      });
    });

    // Track checkJoin pairing poll concurrency
    let pairInFlight = 0;
    let pairMaxInFlight = 0;
    const pairQueue: Deferred<'continue' | 'stop'>[] = [];

    const db = supabaseDb(stub.client);
    const docVersions: number[] = [];
    const stopDoc = db.doc('lots/1').onSnapshot((snap) => {
      docVersions.push(Number(snap.data()?.version ?? 0));
    });
    const stopDevices = watchJoinRequests(() => undefined, stub.client);
    const stopPair = startPairingPoll(() => {
      pairInFlight += 1;
      pairMaxInFlight = Math.max(pairMaxInFlight, pairInFlight);
      const d = deferred<'continue' | 'stop'>();
      pairQueue.push(d);
      return d.promise.finally(() => {
        pairInFlight -= 1;
      });
    }, 2500);

    // Initial request is in-flight for each watcher
    assert.equal(docQueue.length, 1);
    assert.equal(devQueue.length, 1);
    assert.equal(pairQueue.length, 1);

    // Fire multiple interval ticks, Realtime events (including liveHub 250ms debounce), and visibility changes
    stub.triggerRealtime('docs');
    stub.triggerRealtime('devices');
    t.mock.timers.tick(250);
    t.mock.timers.tick(60_000);
    t.mock.timers.tick(60_000);
    stub.triggerRealtime('docs');
    stub.triggerRealtime('devices');
    t.mock.timers.tick(250);
    doc.setHidden(true);
    doc.setHidden(false);
    await flushMicrotasks();

    // Still only 1 in-flight request per watcher!
    assert.equal(docQueue.length, 1, 'docRef.onSnapshot did not overlap requests');
    assert.equal(devQueue.length, 1, 'watchJoinRequests did not overlap requests');
    assert.equal(pairQueue.length, 1, 'startPairingPoll did not overlap requests');
    assert.equal(docMaxInFlight, 1);
    assert.equal(devMaxInFlight, 1);
    assert.equal(pairMaxInFlight, 1);

    // Resolve the first in-flight request for each watcher -> triggers exactly 1 queued re-fetch
    docQueue[0].resolve({ data: { doc: { version: 1 } }, error: null });
    devQueue[0].resolve({ data: [], error: null });
    pairQueue[0].resolve('continue');
    await flushMicrotasks();

    assert.equal(docQueue.length, 2, 'docRef.onSnapshot ran 1 queued re-fetch');
    assert.equal(devQueue.length, 2, 'watchJoinRequests ran 1 queued re-fetch');
    assert.equal(pairQueue.length, 2, 'startPairingPoll ran 1 queued re-fetch');

    // Resolve the queued re-fetch -> no third request starts spontaneously
    docQueue[1].resolve({ data: { doc: { version: 2 } }, error: null });
    devQueue[1].resolve({ data: [], error: null });
    pairQueue[1].resolve('continue');
    await flushMicrotasks();

    assert.equal(docQueue.length, 2);
    assert.equal(devQueue.length, 2);
    assert.equal(pairQueue.length, 2);
    assert.deepEqual(docVersions, [1, 2], 'document snapshots delivered in order');
    assert.equal(docMaxInFlight, 1);
    assert.equal(devMaxInFlight, 1);
    assert.equal(pairMaxInFlight, 1);

    stopDoc();
    stopDevices();
    stopPair();
  } finally {
    restore();
  }
});

test('non-resubscribing watchers stay active and recover after transient errors', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { restore } = installFakeDocument(false);
  try {
    const stub = createStubSupabase();
    let fail = true;
    stub.setDocsHandler(async () => {
      if (fail) return { data: null, error: { name: 'TypeError', message: 'Failed to fetch' } };
      return { data: [{ path: 'lots/a', doc: { lot: 1 } }], error: null };
    });

    const db = supabaseDb(stub.client);
    let errors = 0;
    let snaps = 0;
    const stop = db.collection('lots').where('completed', '==', false).onSnapshot(
      () => { snaps += 1; },
      () => { errors += 1; },
    );

    await flushMicrotasks();
    assert.equal(errors, 1);
    assert.equal(snaps, 0);

    // Network recovers; watch is still active and delivers the next snapshot without resubscribing
    fail = false;
    t.mock.timers.tick(60_000);
    await flushMicrotasks();
    assert.equal(snaps, 1, 'non-resubscribing query watcher recovered automatically');

    stop();
  } finally {
    restore();
  }
});
