import { minutesOfDay, validatePollingPolicy } from '../worker/polling-policy.js';

export { validatePollingPolicy };

export const fallbackPolicy = Object.freeze({
  baseIntervalMinutes: 1,
  windows: Object.freeze([]),
});

function windowContains(window, minutes) {
  const start = minutesOfDay(window.start);
  const end = minutesOfDay(window.end);
  return start < end
    ? minutes >= start && minutes < end
    : minutes >= start || minutes < end;
}

export function nextPollAt(policy, now = new Date()) {
  const windows = policy.windows ?? [];
  const minutes = now.getHours() * 60 + now.getMinutes() + now.getSeconds() / 60
    + now.getMilliseconds() / 60000;
  const active = windows.find((window) => windowContains(window, minutes));
  const intervalMinutes = active?.intervalMinutes ?? policy.baseIntervalMinutes;
  const expiry = now.getTime() + intervalMinutes * 60000;
  let boundary = Infinity;
  for (const window of windows) {
    for (const value of [window.start, window.end]) {
      const boundaryMinutes = minutesOfDay(value);
      const candidate = new Date(
        now.getFullYear(), now.getMonth(), now.getDate(),
        Math.floor(boundaryMinutes / 60), boundaryMinutes % 60, 0, 0,
      );
      if (candidate.getTime() <= now.getTime()) candidate.setDate(candidate.getDate() + 1);
      if (candidate.getTime() < boundary) boundary = candidate.getTime();
    }
  }
  return new Date(Math.min(expiry, boundary));
}

export class PollingClient {
  constructor({
    baseUrl, deviceKey, store, fetchImpl = fetch, now = () => new Date(),
    setTimer = (callback, delay) => setTimeout(callback, delay),
    clearTimer = (timer) => clearTimeout(timer),
  }) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.deviceKey = deviceKey;
    this.store = store;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.policy = null;
    this.etag = null;
  }

  async init() {
    this.policy = null;
    this.etag = null;
    if (!this.store) return;
    const stored = await this.store.load();
    if (stored && !validatePollingPolicy(stored).error) this.policy = stored;
  }

  currentPolicy() {
    return this.policy ?? fallbackPolicy;
  }

  nextPollAt(now = this.now()) {
    return nextPollAt(this.currentPolicy(), now);
  }

  async pollOnce() {
    const headers = { Authorization: `Bearer ${this.deviceKey}` };
    if (this.etag) headers['If-None-Match'] = this.etag;
    try {
      const response = await this.fetchImpl(this.baseUrl + '/api/device/assignments', { headers });
      const etag = response.headers.get?.('etag');
      if (response.status === 304) {
        if (etag) this.etag = etag;
        return { status: 304, assignments: [], pollingPolicy: this.policy };
      }
      if (!response.ok) {
        return { status: response.status, error: `Request failed with status ${response.status}` };
      }
      let body;
      try {
        body = await response.json();
      } catch {
        return { status: response.status, error: 'Invalid JSON response' };
      }
      if (!body || !Array.isArray(body.assignments) || !Object.hasOwn(body, 'pollingPolicy')) {
        return { status: response.status, error: 'Invalid synchronization response' };
      }
      let accepted = true;
      if (body.pollingPolicy === null) {
        this.policy = null;
        if (this.store) await this.store.save(null);
      } else {
        const result = validatePollingPolicy(body.pollingPolicy?.json);
        if (!result.error) {
          this.policy = body.pollingPolicy.json;
          if (this.store) await this.store.save(this.policy);
        } else {
          accepted = false;
        }
      }
      if (accepted) this.etag = etag ?? null;
      return { status: response.status, assignments: body.assignments, pollingPolicy: this.policy };
    } catch (error) {
      return { status: 0, error: error?.message ?? 'Network error' };
    }
  }

  async step() {
    const result = await this.pollOnce();
    const now = this.now();
    const due = this.nextPollAt(now);
    return { ...result, nextPollAt: due, delay: Math.max(0, due.getTime() - now.getTime()) };
  }

  start(onPoll) {
    let stopped = false;
    let timer = null;
    const maxTimerDelay = 2 ** 31 - 1;
    const scheduleAt = (target, callback) => {
      const delay = Math.max(0, target - this.now().getTime());
      if (delay <= maxTimerDelay) {
        timer = this.setTimer(callback, delay);
      } else {
        timer = this.setTimer(() => scheduleAt(target, callback), maxTimerDelay);
      }
    };
    const run = async () => {
      if (stopped) return;
      const result = await this.step();
      if (stopped) return;
      onPoll?.(result);
      scheduleAt(result.nextPollAt.getTime(), run);
    };
    run();
    return () => {
      stopped = true;
      if (timer !== null) this.clearTimer(timer);
    };
  }
}
