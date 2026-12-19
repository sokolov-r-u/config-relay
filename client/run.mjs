#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { PollingClient } from './polling-client.mjs';

const baseUrl = process.env.CONFIG_RELAY_URL;
const deviceKey = process.env.CONFIG_RELAY_DEVICE_KEY;
if (!baseUrl || !deviceKey) {
  console.error('Set CONFIG_RELAY_URL and CONFIG_RELAY_DEVICE_KEY.');
  process.exit(1);
}
const stateFile = resolve(
  process.env.CONFIG_RELAY_STATE_FILE ?? `${homedir()}/.config-relay/polling-policy.json`,
);
const store = {
  async load() {
    try {
      return JSON.parse(await readFile(stateFile, 'utf8'));
    } catch {
      return null;
    }
  },
  async save(policy) {
    await mkdir(dirname(stateFile), { recursive: true });
    await writeFile(stateFile, JSON.stringify(policy, null, 2));
  },
};

const client = new PollingClient({ baseUrl, deviceKey, store });
await client.init();
const stop = client.start((result) => {
  const status = result.error ?? (result.status === 304 ? 'no changes' : 'synchronized');
  console.log(new Date().toISOString(), status, result.nextPollAt.toISOString());
});
process.on('SIGINT', () => {
  stop();
  process.exit(0);
});
