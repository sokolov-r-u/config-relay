import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import worker from '../worker/index.js';

function setup() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../drizzle/0000_configurations.sql', import.meta.url), 'utf8'));
  const env = {
    DB: {
      prepare(sql) {
        const statement = sqlite.prepare(sql);
        const bind = (...args) => ({
          first: async () => statement.get(...args) ?? null,
          all: async () => ({ results: statement.all(...args) }),
          run: async () => statement.run(...args),
        });
        return { ...bind(), bind };
      },
    },
  };
  return (path, { owner, key, form, body, origin = 'https://relay.example' } = {}) => {
    const headers = new Headers();
    if (owner) headers.set('oai-authenticated-user-id', 'owner');
    if (key) headers.set('authorization', 'Bearer ' + key);
    if (form) headers.set('origin', origin);
    return worker.fetch(new Request('https://relay.example' + path, {
      method: form || body !== undefined ? 'POST' : 'GET',
      headers,
      body: form ? new URLSearchParams(form) : body,
    }), env);
  };
}

test('owner can create and revisit a named configuration after reload', async () => {
  const request = setup();
  const response = await request('/configurations', {
    owner: true, form: { name: '<router>', json: '{"enabled":true}' },
  });
  assert.equal(response.status, 303);
  const detail = await request(response.headers.get('location'), { owner: true });
  assert.match(await detail.text(), /Version 1[\s\S]*&quot;enabled&quot;:true/);
  const list = await request('/', { owner: true });
  assert.match(await list.text(), /&lt;router&gt;/);
});

test('API creates, lists and reads with the current key and rejects former keys', async () => {
  const request = setup();
  const api = '/api/configurations';
  const issueKey = async () => {
    const response = await request('/admin-key', { owner: true, form: { action: 'issue' } });
    assert.equal(response.status, 200);
    return (await response.text()).match(/<pre>([0-9a-f]{64})<\/pre>/)[1];
  };
  assert.equal((await request(api, { owner: true })).status, 401);
  assert.equal((await request('/admin-key')).status, 401);

  const key = await issueKey();
  assert.equal((await request(api, { key, body: '{' })).status, 400);
  assert.equal((await request(api, { key, body: '{"name":"Router","json":1,"json":2}' })).status, 400);
  const deep = '['.repeat(1000) + '0' + ']'.repeat(1000);
  assert.equal((await request(api, { key, body: '{"name":"Router","json":' + deep + '}' })).status, 400);
  assert.equal((await request('/configurations', { owner: true, form: { name: 'Router', json: deep } })).status, 400);
  const created = await request(api, { key, body: '{"name":"Router","json":null}' });
  assert.equal(created.status, 201);
  const location = created.headers.get('location');
  const configuration = await (await request(location, { key })).json();
  assert.deepEqual(configuration, {
    id: location.split('/').at(-1), name: 'Router', json: null, version: 1,
    updatedAt: configuration.updatedAt,
  });
  assert.equal(new Date(configuration.updatedAt).toISOString(), configuration.updatedAt);
  const { json: _, ...metadata } = configuration;
  assert.deepEqual(await (await request(api, { key })).json(), [metadata]);

  const largeNumber = await request(api, {
    key, body: '{"name":"Precise","json":{"id":9007199254740993,"power":1e400}}',
  });
  assert.equal(largeNumber.status, 201);
  const precise = await request(largeNumber.headers.get('location'), { key });
  assert.match(await precise.text(), /"id":9007199254740993,"power":1e400/);

  const replacement = await issueKey();
  assert.equal((await request(api, { key })).status, 401);
  assert.equal((await request(api, { key: replacement })).status, 200);
  assert.equal((await request('/admin-key', {
    owner: true, origin: 'https://other.example', form: { action: 'revoke' },
  })).status, 403);
  assert.equal((await request(api, { key: replacement })).status, 200);
  await request('/admin-key', { owner: true, form: { action: 'revoke' } });
  assert.equal((await request(api, { key: replacement })).status, 401);
});

test('owner form rejects invalid JSON without storing a configuration', async () => {
  const request = setup();
  const invalid = await request('/configurations', { owner: true, form: { name: 'Router', json: '{' } });
  assert.equal(invalid.status, 400);
  assert.match(await invalid.text(), /Invalid JSON/);
  assert.match(await (await request('/', { owner: true })).text(), /No configurations yet/);
});
