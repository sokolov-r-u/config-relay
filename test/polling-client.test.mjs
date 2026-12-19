import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nextPollAt, PollingClient, validatePollingPolicy } from '../client/polling-client.mjs';

const flush = () => new Promise((resolve) => setImmediate(resolve));
const local = (hour, minute, day = 5) => new Date(2026, 0, day, hour, minute, 0, 0);

function fakeClock(initial) {
  let now = new Date(initial.getTime());
  return {
    now: () => new Date(now.getTime()),
    set: (value) => { now = new Date(value.getTime()); },
  };
}

function response(status, body, etag) {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: etag ? { ETag: etag } : {},
  });
}

function fakeTimers() {
  const timers = [];
  return {
    timers,
    setTimer(callback, delay) {
      const timer = { callback, delay, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer(timer) {
      timer.cleared = true;
    },
  };
}

function memoryStore(initial = null) {
  let stored = initial;
  return {
    saved: [],
    async load() {
      return stored;
    },
    async save(policy) {
      stored = policy;
      this.saved.push(policy);
    },
  };
}

test('Polling schedule uses the active window and the next boundary', () => {
  assert.equal(validatePollingPolicy({ baseIntervalMinutes: 0 }).error, 'baseIntervalMinutes must be a positive integer');
  assert.match(validatePollingPolicy({
    baseIntervalMinutes: Number.MAX_SAFE_INTEGER,
  }).error ?? '', /at most/);
  assert.match(validatePollingPolicy({
    baseIntervalMinutes: 60,
    windows: [
      { start: '22:00', end: '03:00', intervalMinutes: 30 },
      { start: '02:00', end: '04:00', intervalMinutes: 30 },
    ],
  }).error ?? '', /must not overlap/);
  assert.equal(validatePollingPolicy({
    baseIntervalMinutes: 60,
    windows: [{ start: '22:00', end: '07:00', intervalMinutes: 30 }],
  }).error, undefined);

  assert.equal(
    nextPollAt({ baseIntervalMinutes: 60 }, local(10, 0)).getTime(),
    local(11, 0).getTime(),
  );
  const dayWindow = {
    baseIntervalMinutes: 60,
    windows: [{ start: '07:00', end: '08:00', intervalMinutes: 60 }],
  };
  assert.equal(nextPollAt(dayWindow, local(7, 45)).getTime(), local(8, 0).getTime());

  const nightWindow = {
    baseIntervalMinutes: 30,
    windows: [{ start: '22:00', end: '07:00', intervalMinutes: 240 }],
  };
  assert.equal(
    nextPollAt(nightWindow, local(23, 30)).getTime(),
    local(3, 30, 6).getTime(),
  );
  assert.equal(
    nextPollAt(nightWindow, local(6, 50)).getTime(),
    local(7, 0).getTime(),
  );
  assert.equal(
    nextPollAt(nightWindow, local(21, 50)).getTime(),
    local(22, 0).getTime(),
  );
  assert.equal(
    nextPollAt(nightWindow, local(7, 0)).getTime(),
    local(7, 30).getTime(),
  );
});

test('Device polling client polls immediately and recalculates after a changed Polling Policy', async () => {
  const clock = fakeClock(local(7, 45));
  const timers = fakeTimers();
  const store = memoryStore();
  const requests = [];
  const responses = [
    response(200, {
      assignments: [],
      pollingPolicy: {
        id: 'p1', name: 'Day', version: 1, updatedAt: '2026-01-05T00:00:00.000Z',
        json: {
          baseIntervalMinutes: 60,
          windows: [{ start: '07:00', end: '08:00', intervalMinutes: 60 }],
        },
      },
    }, '"e1"'),
    response(200, {
      assignments: [],
      pollingPolicy: {
        id: 'p1', name: 'Day', version: 2, updatedAt: '2026-01-05T01:00:00.000Z',
        json: { baseIntervalMinutes: 20, windows: [] },
      },
    }, '"e2"'),
  ];
  const client = new PollingClient({
    baseUrl: 'https://relay.example',
    deviceKey: 'device-key',
    store,
    now: clock.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    fetchImpl: async (url, options) => {
      requests.push({ url, headers: options.headers });
      return responses.shift();
    },
  });
  await client.init();

  const stop = client.start();
  await flush();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://relay.example/api/device/assignments');
  assert.equal(requests[0].headers.Authorization, 'Bearer device-key');
  assert.equal(Object.hasOwn(requests[0].headers, 'If-None-Match'), false);
  assert.deepEqual(store.saved.at(-1), {
    baseIntervalMinutes: 60,
    windows: [{ start: '07:00', end: '08:00', intervalMinutes: 60 }],
  });
  assert.equal(timers.timers.length, 1);
  assert.equal(timers.timers[0].delay, 15 * 60 * 1000);

  clock.set(local(8, 0));
  timers.timers[0].callback();
  await flush();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].headers['If-None-Match'], '"e1"');
  assert.deepEqual(store.saved.at(-1), { baseIntervalMinutes: 20, windows: [] });
  assert.equal(timers.timers.length, 2);
  assert.equal(timers.timers[1].delay, 20 * 60 * 1000);
  stop();
});

test('Device polling client uses persisted policy on invalid updates and one minute before any valid policy', async () => {
  const clock = fakeClock(local(10, 0));
  const timers = fakeTimers();
  const emptyStore = memoryStore();
  const offline = new PollingClient({
    baseUrl: 'https://relay.example',
    deviceKey: 'device-key',
    store: emptyStore,
    now: clock.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    fetchImpl: async () => { throw new Error('offline'); },
  });
  await offline.init();
  const stopOffline = offline.start();
  await flush();
  assert.equal(timers.timers[0].delay, 60 * 1000);
  assert.deepEqual(emptyStore.saved, []);
  stopOffline();

  const timers2 = fakeTimers();
  const persisted = { baseIntervalMinutes: 30, windows: [] };
  const store = memoryStore(persisted);
  const client = new PollingClient({
    baseUrl: 'https://relay.example',
    deviceKey: 'device-key',
    store,
    now: clock.now,
    setTimer: timers2.setTimer,
    clearTimer: timers2.clearTimer,
    fetchImpl: async () => response(200, {
      assignments: [],
      pollingPolicy: {
        id: 'p1', name: 'Broken', version: 2, updatedAt: '2026-01-05T01:00:00.000Z',
        json: { baseIntervalMinutes: 0 },
      },
    }, '"bad"'),
  });
  await client.init();
  const stop = client.start();
  await flush();
  assert.equal(timers2.timers[0].delay, 30 * 60 * 1000);
  assert.deepEqual(store.saved, []);
  stop();
});

test('Device polling client treats an explicit null policy as a reset to the one-minute fallback', async () => {
  const clock = fakeClock(local(10, 0));
  const timers = fakeTimers();
  const store = memoryStore({ baseIntervalMinutes: 30, windows: [] });
  const client = new PollingClient({
    baseUrl: 'https://relay.example',
    deviceKey: 'device-key',
    store,
    now: clock.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    fetchImpl: async () => response(200, { assignments: [], pollingPolicy: null }, '"none"'),
  });
  await client.init();
  const stop = client.start();
  await flush();
  assert.deepEqual(store.saved, [null]);
  assert.equal(timers.timers[0].delay, 60 * 1000);
  stop();
});

test('Device polling client makes one catch-up request after sleep and schedules from the current window', async () => {
  const clock = fakeClock(local(21, 0));
  const timers = fakeTimers();
  const store = memoryStore();
  let requests = 0;
  const responses = [
    response(200, {
      assignments: [],
      pollingPolicy: {
        id: 'p1', name: 'Night', version: 1, updatedAt: '2026-01-05T00:00:00.000Z',
        json: {
          baseIntervalMinutes: 60,
          windows: [{ start: '22:00', end: '07:00', intervalMinutes: 240 }],
        },
      },
    }, '"e1"'),
    response(304, undefined, '"e1"'),
  ];
  const client = new PollingClient({
    baseUrl: 'https://relay.example',
    deviceKey: 'device-key',
    store,
    now: clock.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    fetchImpl: async () => {
      requests++;
      return responses.shift();
    },
  });
  await client.init();
  const stop = client.start();
  await flush();
  assert.equal(requests, 1);
  assert.equal(timers.timers[0].delay, 60 * 60 * 1000);

  clock.set(local(23, 30));
  timers.timers[0].callback();
  await flush();
  assert.equal(requests, 2);
  assert.equal(timers.timers.length, 2);
  assert.equal(timers.timers[1].delay, 4 * 60 * 60 * 1000);
  stop();
});
