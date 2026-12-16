import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import worker from '../worker/index.js';

function setup() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../drizzle/0000_configurations.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../drizzle/0001_devices_and_assignments.sql', import.meta.url), 'utf8'));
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
  return (path, { owner, key, form, body, fetchSite, origin = 'https://relay.example' } = {}) => {
    const headers = new Headers();
    if (owner) headers.set('oai-authenticated-user-id', 'owner');
    if (key) headers.set('authorization', 'Bearer ' + key);
    if (fetchSite) headers.set('sec-fetch-site', fetchSite);
    if (form || owner && body !== undefined) headers.set('origin', origin);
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

test('owner assigns one configuration to multiple devices and device keys isolate delivery', async () => {
  const request = setup();
  const issued = await request('/admin-key', { owner: true, form: { action: 'issue' } });
  const key = (await issued.text()).match(/<pre>([0-9a-f]{64})<\/pre>/)[1];
  const register = async (name) => {
    const response = await request('/api/devices', { key, body: JSON.stringify({ name }) });
    assert.equal(response.status, 201);
    return response.json();
  };
  const first = await register('Router');
  const second = await register('Laptop');
  assert.match(first.key, /^[0-9a-f]{64}$/);
  assert.notEqual(first.key, second.key);
  assert.equal(first.lastContact, null);

  const config = await (await request('/api/configurations', {
    key, body: '{"name":"Shared","json":9007199254740993}',
  })).json();
  const privateConfig = await (await request('/api/configurations', {
    key, body: '{"name":"Private","json":null}',
  })).json();
  const assign = async (deviceId, configurationId) => {
    const response = await request('/api/assignments', {
      key, body: JSON.stringify({ deviceId, configurationId }),
    });
    assert.equal(response.status, 201);
    return response.json();
  };
  const firstAssignment = await assign(first.id, config.id);
  const secondAssignment = await assign(second.id, config.id);
  await assign(second.id, privateConfig.id);

  const delivery = '/api/device/assignments';
  assert.equal((await request(delivery)).status, 401);
  assert.equal((await request(delivery, { key })).status, 401);
  const delivered = await request(delivery, { key: first.key });
  assert.equal(delivered.status, 200);
  const raw = await delivered.text();
  assert.match(raw, /"json":9007199254740993/);
  const assignments = JSON.parse(raw);
  assert.deepEqual(assignments.map(({ id, configuration }) => [id, configuration.id, configuration.version]), [
    [firstAssignment.id, config.id, 1],
  ]);
  assert.equal(assignments[0].configuration.updatedAt, config.updatedAt);
  assert.equal((await request('/api/devices', { key: first.key })).status, 401);
  assert.equal((await request('/api/configurations', { key: first.key })).status, 401);
  assert.equal((await request('/api/assignments', {
    key: first.key, body: JSON.stringify({ deviceId: first.id, configurationId: privateConfig.id }),
  })).status, 401);

  const devices = await (await request('/api/devices', { key })).json();
  const contacted = devices.find(({ id }) => id === first.id);
  assert.equal(new Date(contacted.lastContact).toISOString(), contacted.lastContact);
  assert.equal(devices.find(({ id }) => id === second.id).lastContact, null);
  assert.ok(devices.every((device) => !Object.hasOwn(device, 'key')));
  const secondDelivery = await (await request(delivery, { key: second.key })).json();
  assert.ok(secondDelivery.some(({ id }) => id === secondAssignment.id));
  assert.ok(secondDelivery.every(({ id }) => id !== firstAssignment.id));
});

test('owner registers and assigns through forms, then sees Last Contact without the issued key', async () => {
  const request = setup();
  const created = await request('/configurations', {
    owner: true, form: { name: '<Shared>', json: '{"enabled":true}' },
  });
  const configurationId = created.headers.get('location').split('/').at(-1);
  assert.equal((await request('/devices', {
    owner: true, origin: 'https://other.example', form: { name: 'Unexpected' },
  })).status, 403);
  for (const path of ['/devices', '/assignments']) {
    assert.equal((await request(path, { owner: true, body: '{}' })).status, 400);
  }
  for (const fetchSite of ['cross-site', 'same-site', undefined]) {
    const rejected = await request('/devices', {
      owner: true, origin: 'null', fetchSite, form: { name: 'Unexpected' },
    });
    assert.equal(rejected.status, 403);
  }
  const registered = await request('/devices', {
    owner: true, origin: 'null', fetchSite: 'same-origin', form: { name: '<Laptop>' },
  });
  assert.equal(registered.status, 201);
  const key = (await registered.text()).match(/<pre>([0-9a-f]{64})<\/pre>/)[1];
  const devices = await (await request('/devices', { owner: true })).text();
  assert.match(devices, /&lt;Laptop&gt;[\s\S]*Last Contact: Never/);
  assert.doesNotMatch(devices, new RegExp(key));
  const deviceId = devices.match(/name="deviceId" value="([^"]+)"/)[1];
  const assignment = await request('/assignments', { owner: true, form: { deviceId, configurationId } });
  assert.equal(assignment.status, 303);
  const delivered = await (await request('/api/device/assignments', { key })).json();
  assert.deepEqual(delivered.map(({ configuration }) => configuration.json), [{ enabled: true }]);
  const refreshed = await (await request(assignment.headers.get('location'), { owner: true })).text();
  assert.match(refreshed, /Last Contact: <time datetime="\d{4}-/);
  assert.match(refreshed, /<a href="\/configurations\/[^"]+">&lt;Shared&gt;<\/a>/);
  assert.doesNotMatch(refreshed, new RegExp(key));
  assert.equal((await request('/assignments', { owner: true, form: { deviceId, configurationId } })).status, 409);
});
