import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import worker from '../worker/index.js';

function setup() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../drizzle/0000_configurations.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../drizzle/0001_devices_and_assignments.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../drizzle/0002_applied_state.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../drizzle/0003_application_failures.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../drizzle/0004_archive_and_revocation.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../drizzle/0005_polling_policies.sql', import.meta.url), 'utf8'));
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
  const request = (path, { owner, key, form, body, fetchSite, ifNoneMatch, method, origin = 'https://relay.example' } = {}) => {
    const headers = new Headers();
    if (owner) headers.set('oai-authenticated-user-id', 'owner');
    if (key) headers.set('authorization', 'Bearer ' + key);
    if (fetchSite) headers.set('sec-fetch-site', fetchSite);
    if (ifNoneMatch) headers.set('if-none-match', ifNoneMatch);
    if (form || owner && body !== undefined) headers.set('origin', origin);
    return worker.fetch(new Request('https://relay.example' + path, {
      method: method ?? (form || body !== undefined ? 'POST' : 'GET'),
      headers,
      body: form ? new URLSearchParams(form) : body,
    }), env);
  };
  request.sqlite = sqlite;
  return request;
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
    updatedAt: configuration.updatedAt, archivedAt: null,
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
  const deliveredBody = JSON.parse(raw);
  assert.equal(deliveredBody.pollingPolicy, null);
  const { assignments } = deliveredBody;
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
  const secondDelivery = (await (await request(delivery, { key: second.key })).json()).assignments;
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
  const delivered = (await (await request('/api/device/assignments', { key })).json()).assignments;
  assert.deepEqual(delivered.map(({ configuration }) => configuration.json), [{ enabled: true }]);
  const refreshed = await (await request(assignment.headers.get('location'), { owner: true })).text();
  assert.match(refreshed, /Last Contact: <time datetime="\d{4}-/);
  assert.match(refreshed, /<a href="\/configurations\/[^"]+">&lt;Shared&gt;<\/a>/);
  assert.doesNotMatch(refreshed, new RegExp(key));
  assert.equal((await request('/assignments', { owner: true, form: { deviceId, configurationId } })).status, 409);
});

test('updating a Configuration advances its Configuration Version and keeps only the current body', async () => {
  const request = setup();
  const issued = await request('/admin-key', { owner: true, form: { action: 'issue' } });
  const key = (await issued.text()).match(/<pre>([0-9a-f]{64})<\/pre>/)[1];
  const created = await request('/api/configurations', {
    key, body: '{"name":"Router","json":{"enabled":true}}',
  });
  const original = await created.json();
  const path = '/api/configurations/' + original.id;
  await new Promise((resolve) => setTimeout(resolve, 5));

  const updatedResponse = await request(path, {
    key, method: 'PUT', body: '{"json":{"enabled":false,"port":9007199254740993}}',
  });
  assert.equal(updatedResponse.status, 200);
  const raw = await updatedResponse.text();
  assert.match(raw, /"port":9007199254740993/);
  const updated = JSON.parse(raw);
  assert.equal(updated.name, 'Router');
  assert.equal(updated.version, 2);
  assert.equal(updated.json.enabled, false);
  assert.ok(updated.updatedAt > original.updatedAt);
  assert.deepEqual(updated, await (await request(path, { key })).json());

  assert.equal((await request(path, { key, method: 'PUT', body: '{' })).status, 400);
  assert.equal((await request(path, {
    key, method: 'PUT', body: '{"json":1,"json":2}',
  })).status, 400);
  const deep = '['.repeat(1000) + '0' + ']'.repeat(1000);
  assert.equal((await request(path, {
    key, method: 'PUT', body: '{"json":' + deep + '}',
  })).status, 400);
  assert.equal((await request('/api/configurations/missing', {
    key, method: 'PUT', body: '{"json":null}',
  })).status, 404);
  assert.equal((await request(path, { key, method: 'PUT', body: '{"name":"","json":null}' })).status, 400);
  assert.equal((await request(path, { method: 'PUT', body: '{"json":null}' })).status, 401);
  assert.deepEqual(await (await request(path, { key })).json(), updated);
});

test('owner updates a Configuration through the edit form', async () => {
  const request = setup();
  const created = await request('/configurations', {
    owner: true, form: { name: '<Router>', json: '{"enabled":true}' },
  });
  const location = created.headers.get('location');
  const page = await request(location, { owner: true });
  const html = await page.text();
  assert.match(html, /<form method="post" action="\/configurations\/[^"]+">/);
  assert.match(html, /name="json"[^>]*>\{&quot;enabled&quot;:true\}/);

  assert.equal((await request(location, {
    owner: true, origin: 'https://other.example', form: { name: 'Router', json: '{"enabled":false}' },
  })).status, 403);
  const invalid = await request(location, {
    owner: true, form: { name: 'Router', json: '{' },
  });
  assert.equal(invalid.status, 400);
  assert.match(await invalid.text(), /Invalid JSON/);
  assert.match(await (await request(location, { owner: true })).text(), /Version 1/);

  const updated = await request(location, {
    owner: true, form: { name: '<Router v2>', json: '{"enabled":false}' },
  });
  assert.equal(updated.status, 303);
  assert.equal(updated.headers.get('location'), location);
  const detail = await (await request(location, { owner: true })).text();
  assert.match(detail, /Version 2[\s\S]*&lt;Router v2&gt;/);
  assert.match(detail, /\{&quot;enabled&quot;:false\}/);
  assert.doesNotMatch(detail, /&quot;enabled&quot;:true/);
});

test('Device receives a short response while its Assignments and Configuration Versions are unchanged', async () => {
  const request = setup();
  const key = (await (await request('/admin-key', { owner: true, form: { action: 'issue' } }))
    .text()).match(/<pre>([0-9a-f]{64})<\/pre>/)[1];
  const device = await (await request('/api/devices', { key, body: '{"name":"Router"}' })).json();
  const config = await (await request('/api/configurations', {
    key, body: '{"name":"Settings","json":{"enabled":true}}',
  })).json();
  await request('/api/assignments', { key, body: JSON.stringify({ deviceId: device.id, configurationId: config.id }) });

  const delivery = '/api/device/assignments';
  const first = await request(delivery, { key: device.key });
  assert.equal(first.status, 200);
  const etag = first.headers.get('etag');
  assert.match(etag, /^"[0-9a-f]+"$/);
  const firstBody = await first.text();

  const unchanged = await request(delivery, { key: device.key, ifNoneMatch: etag });
  assert.equal(unchanged.status, 304);
  assert.equal(unchanged.headers.get('etag'), etag);
  assert.equal(await unchanged.text(), '');
  assert.deepEqual(await (await request(delivery, { key: device.key, ifNoneMatch: etag })).text(), '');

  await request('/api/configurations/' + config.id, {
    key, method: 'PUT', body: '{"json":{"enabled":false}}',
  });
  const changed = await request(delivery, { key: device.key, ifNoneMatch: etag });
  assert.equal(changed.status, 200);
  const changedEtag = changed.headers.get('etag');
  assert.notEqual(changedEtag, etag);
  const changedRaw = await changed.text();
  assert.notEqual(changedRaw, firstBody);
  assert.match(changedRaw, /"version":2/);
  assert.equal((await request(delivery, { key: device.key, ifNoneMatch: changedEtag })).status, 304);

  const other = await (await request('/api/configurations', {
    key, body: '{"name":"Extra","json":null}',
  })).json();
  await request('/api/assignments', { key, body: JSON.stringify({ deviceId: device.id, configurationId: other.id }) });
  assert.equal((await request(delivery, { key: device.key, ifNoneMatch: changedEtag })).status, 200);
});

test('Device reports Applied State and owner sees desired Configuration Version and Applied State in the API', async () => {
  const request = setup();
  const key = (await (await request('/admin-key', { owner: true, form: { action: 'issue' } }))
    .text()).match(/<pre>([0-9a-f]{64})<\/pre>/)[1];
  const register = async (name) => (await request('/api/devices', {
    key, body: JSON.stringify({ name }),
  })).json();
  const router = await register('Router');
  const laptop = await register('Laptop');
  const config = await (await request('/api/configurations', {
    key, body: '{"name":"Settings","json":{"enabled":true}}',
  })).json();
  const extra = await (await request('/api/configurations', {
    key, body: '{"name":"Extra","json":null}',
  })).json();
  const assign = async (deviceId, configurationId) => (await request('/api/assignments', {
    key, body: JSON.stringify({ deviceId, configurationId }),
  })).json();
  await assign(router.id, config.id);
  await assign(laptop.id, extra.id);
  const delivered = (await (await request('/api/device/assignments', { key: router.key })).json()).assignments;
  const assignmentId = delivered[0].id;

  const before = (await (await request('/api/devices', { key })).json()).find(({ id }) => id === router.id);
  assert.deepEqual(before.assignments, [{
    id: assignmentId, configurationId: config.id, configurationName: 'Settings',
    desiredVersion: 1, appliedVersion: null, appliedAt: null,
  }]);

  const report = (assignment, version, deviceKey = router.key) => request(
    '/api/device/assignments/' + assignment + '/applied',
    { key: deviceKey, body: JSON.stringify({ version }) },
  );
  assert.equal((await request('/api/device/assignments/' + assignmentId + '/applied', {
    body: '{"version":1}',
  })).status, 401);
  assert.equal((await report(assignmentId, 1, key)).status, 401);
  assert.equal((await report(assignmentId, 1, laptop.key)).status, 404);
  assert.equal((await report('missing', 1)).status, 404);
  for (const body of ['{', '{}', '{"version":0}', '{"version":1.5}', '{"version":"1"}']) {
    assert.equal((await request('/api/device/assignments/' + assignmentId + '/applied', {
      key: router.key, body,
    })).status, 400);
  }
  await request('/api/configurations/' + config.id, { key, method: 'PUT', body: '{"json":2}' });
  await request('/api/configurations/' + config.id, { key, method: 'PUT', body: '{"json":3}' });
  assert.equal((await report(assignmentId, 4)).status, 400);

  const applied = await report(assignmentId, 3);
  assert.equal(applied.status, 200);
  const appliedState = await applied.json();
  assert.equal(appliedState.id, assignmentId);
  assert.equal(appliedState.appliedVersion, 3);
  assert.equal(new Date(appliedState.appliedAt).toISOString(), appliedState.appliedAt);

  const after = (await (await request('/api/devices', { key })).json()).find(({ id }) => id === router.id);
  const [assignment] = after.assignments;
  assert.equal(assignment.desiredVersion, 3);
  assert.equal(assignment.appliedVersion, 3);
  assert.equal(assignment.appliedAt, appliedState.appliedAt);
  assert.ok(after.lastContact);
  const laptopState = (await (await request('/api/devices', { key })).json()).find(({ id }) => id === laptop.id);
  assert.equal(laptopState.assignments[0].appliedVersion, null);

  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(await (await report(assignmentId, 3)).json(), appliedState);
  assert.deepEqual(await (await report(assignmentId, 2)).json(), appliedState);
  const unchanged = (await (await request('/api/devices', { key })).json()).find(({ id }) => id === router.id);
  assert.equal(unchanged.assignments[0].appliedVersion, 3);
  assert.equal(unchanged.assignments[0].appliedAt, appliedState.appliedAt);

  await request('/api/configurations/' + config.id, { key, method: 'PUT', body: '{"json":4}' });
  const next = await (await report(assignmentId, 4)).json();
  assert.equal(next.appliedVersion, 4);
  assert.ok(next.appliedAt > appliedState.appliedAt);
});

test('owner sees desired Configuration Version and Applied State on the Devices page', async () => {
  const request = setup();
  const key = (await (await request('/admin-key', { owner: true, form: { action: 'issue' } }))
    .text()).match(/<pre>([0-9a-f]{64})<\/pre>/)[1];
  const device = await (await request('/api/devices', { key, body: '{"name":"Router"}' })).json();
  const config = await (await request('/api/configurations', {
    key, body: '{"name":"Settings","json":{"enabled":true}}',
  })).json();
  await request('/api/assignments', { key, body: JSON.stringify({ deviceId: device.id, configurationId: config.id }) });
  const assignmentId = (await (await request('/api/device/assignments', { key: device.key })).json()).assignments[0].id;

  const before = await (await request('/devices', { owner: true })).text();
  assert.match(before, /Desired version 1 · Not applied yet/);

  const appliedAt = (await (await request('/api/device/assignments/' + assignmentId + '/applied', {
    key: device.key, body: '{"version":1}',
  })).json()).appliedAt;
  const after = await (await request('/devices', { owner: true })).text();
  assert.match(after, new RegExp('Desired version 1 · Applied version 1 at <time datetime="' + appliedAt + '">'));
  assert.doesNotMatch(after, /Not applied yet/);

  await request('/api/configurations/' + config.id, { key, method: 'PUT', body: '{"json":null}' });
  const updated = await (await request('/devices', { owner: true })).text();
  assert.match(updated, new RegExp('Desired version 2 · Applied version 1 at <time datetime="' + appliedAt + '">'));
});

async function setupFailureFixture(request) {
  const key = (await (await request('/admin-key', { owner: true, form: { action: 'issue' } }))
    .text()).match(/<pre>([0-9a-f]{64})<\/pre>/)[1];
  const device = await (await request('/api/devices', { key, body: '{"name":"Router"}' })).json();
  const config = await (await request('/api/configurations', {
    key, body: '{"name":"Settings","json":{"enabled":true}}',
  })).json();
  await request('/api/assignments', {
    key, body: JSON.stringify({ deviceId: device.id, configurationId: config.id }),
  });
  const assignmentId = (await (await request('/api/device/assignments', { key: device.key })).json()).assignments[0].id;
  const reportFailure = (body, deviceKey = device.key) => request(
    '/api/device/assignments/' + assignmentId + '/failed',
    { key: deviceKey, body: typeof body === 'string' ? body : JSON.stringify(body) },
  );
  const reportApplied = (version) => request(
    '/api/device/assignments/' + assignmentId + '/applied',
    { key: device.key, body: JSON.stringify({ version }) },
  );
  return { key, device, config, assignmentId, reportFailure, reportApplied };
}

test('Device reports failures, equivalent attempts group and replaying one attempt counts once', async () => {
  const request = setup();
  const { key, device, config, assignmentId, reportFailure } = await setupFailureFixture(request);
  const failurePath = '/api/device/assignments/' + assignmentId + '/failed';

  assert.equal((await request(failurePath, { body: '{"version":1}' })).status, 401);
  assert.equal((await request(failurePath, { key, body: '{"version":1}' })).status, 401);
  assert.equal((await request(failurePath, {
    body: JSON.stringify({ version: 1, code: 'invalid_json', message: 'Bad', attemptId: 'a' }),
  })).status, 401);
  const valid = { version: 1, code: 'invalid_json', message: 'Settings failed schema check', attemptId: 'attempt-1' };
  assert.equal((await request('/api/device/assignments/missing/failed', {
    key: device.key, body: JSON.stringify(valid),
  })).status, 404);
  assert.equal((await reportFailure('{')).status, 400);
  for (const invalid of [
    { version: 0, code: 'invalid_json', message: 'Bad', attemptId: 'a' },
    { version: 2, code: 'invalid_json', message: 'Bad', attemptId: 'a' },
    { version: 1, code: '', message: 'Bad', attemptId: 'a' },
    { version: 1, code: 'has space', message: 'Bad', attemptId: 'a' },
    { version: 1, code: 'x'.repeat(65), message: 'Bad', attemptId: 'a' },
    { version: 1, code: 'invalid_json', message: '', attemptId: 'a' },
    { version: 1, code: 'invalid_json', message: 'x'.repeat(201), attemptId: 'a' },
    { version: 1, code: 'invalid_json', message: 'Bad', attemptId: '' },
    { version: 1, code: 'invalid_json', message: 'Bad', attemptId: 'x'.repeat(129) },
  ]) {
    assert.equal((await reportFailure(invalid)).status, 400, JSON.stringify(invalid));
  }

  const first = await reportFailure({
    ...valid,
    token: 'super-secret-token',
    configuration: { enabled: true },
    output: 'full script output',
  });
  assert.equal(first.status, 200);
  const group = await first.json();
  assert.equal(group.assignmentId, assignmentId);
  assert.equal(group.version, 1);
  assert.equal(group.code, 'invalid_json');
  assert.equal(group.message, 'Settings failed schema check');
  assert.equal(group.count, 1);
  assert.equal(group.clearedAt, null);
  assert.equal(group.firstAt, group.lastAt);

  await new Promise((resolve) => setTimeout(resolve, 5));
  const second = await (await reportFailure({ ...valid, attemptId: 'attempt-2' })).json();
  assert.equal(second.id, group.id);
  assert.equal(second.count, 2);
  assert.equal(second.firstAt, group.firstAt);
  assert.ok(second.lastAt > group.lastAt);

  await new Promise((resolve) => setTimeout(resolve, 5));
  const replay = await (await reportFailure(valid)).json();
  assert.equal(replay.id, group.id);
  assert.equal(replay.count, 2);
  assert.equal(replay.lastAt, second.lastAt);
  assert.equal((await reportFailure({
    ...valid, code: 'timeout', message: 'Different payload',
  })).status, 409);

  const other = await (await reportFailure({
    version: 1, code: 'timeout', message: 'Local script timed out', attemptId: 'attempt-3',
  })).json();
  assert.notEqual(other.id, group.id);
  assert.equal(other.count, 1);

  assert.equal((await request('/api/failures')).status, 401);
  assert.equal((await request('/api/failures', { key: device.key })).status, 401);
  const failures = await (await request('/api/failures', { key })).json();
  assert.equal(failures.length, 2);
  const stored = failures.find(({ id }) => id === group.id);
  assert.equal(stored.deviceId, device.id);
  assert.equal(stored.deviceName, 'Router');
  assert.equal(stored.configurationId, config.id);
  assert.equal(stored.configurationName, 'Settings');
  assert.equal(stored.count, 2);
  const serialized = JSON.stringify(failures);
  assert.doesNotMatch(serialized, /super-secret-token|full script output|enabled/);

  const page = await (await request('/devices', { owner: true })).text();
  assert.match(page, /Current failure:[\s\S]*<code>invalid_json<\/code> Settings failed schema check/);
  assert.match(page, /2 attempts/);
  assert.match(page, /<code>timeout<\/code> Local script timed out/);
  assert.doesNotMatch(page, /super-secret-token|full script output/);

  const laptop = await (await request('/api/devices', { key, body: '{"name":"Laptop"}' })).json();
  await request('/api/assignments', {
    key, body: JSON.stringify({ deviceId: laptop.id, configurationId: config.id }),
  });
  const laptopAssignment = (await (await request('/api/device/assignments', { key: laptop.key })).json()).assignments[0].id;
  assert.equal((await request('/api/device/assignments/' + laptopAssignment + '/failed', {
    key: laptop.key, body: JSON.stringify(valid),
  })).status, 200);
});

test('successful retry clears the current failure and keeps history while late success does not clear newer failures', async () => {
  const request = setup();
  const { key, config, reportFailure, reportApplied } = await setupFailureFixture(request);

  await reportFailure({ version: 1, code: 'invalid_json', message: 'Bad v1', attemptId: 'f1' });
  await request('/api/configurations/' + config.id, { key, method: 'PUT', body: '{"json":2}' });
  const v2 = await (await reportFailure({
    version: 2, code: 'invalid_json', message: 'Bad v2', attemptId: 'f2',
  })).json();

  const late = await reportApplied(1);
  assert.equal(late.status, 200);
  let failures = await (await request('/api/failures', { key })).json();
  const v2Active = failures.find(({ id }) => id === v2.id);
  assert.equal(v2Active.clearedAt, null);
  let page = await (await request('/devices', { owner: true })).text();
  assert.match(page, /Current failure:[\s\S]*Bad v2/);

  await reportApplied(2);
  failures = await (await request('/api/failures', { key })).json();
  assert.ok(failures.filter(({ version }) => version === 2).every(({ clearedAt }) => clearedAt));
  page = await (await request('/devices', { owner: true })).text();
  assert.doesNotMatch(page, /Current failure:/);
  assert.match(page, /<code>invalid_json<\/code> Bad v2[\s\S]*Cleared <time/);

  const recurring = await (await reportFailure({
    version: 2, code: 'invalid_json', message: 'Bad v2', attemptId: 'f3',
  })).json();
  assert.notEqual(recurring.id, v2.id);
  assert.equal(recurring.count, 1);
  assert.equal(recurring.clearedAt, null);
  failures = await (await request('/api/failures', { key })).json();
  assert.equal(failures.filter(({ version }) => version === 2).length, 2);
  page = await (await request('/devices', { owner: true })).text();
  assert.match(page, /Current failure:[\s\S]*Bad v2/);

  assert.equal((await reportApplied(2)).status, 200);
  failures = await (await request('/api/failures', { key })).json();
  assert.ok(failures.find(({ id }) => id === recurring.id).clearedAt);
  page = await (await request('/devices', { owner: true })).text();
  assert.doesNotMatch(page, /Current failure:/);
});

test('application failure history expires after 30 days while active failures stay visible', async () => {
  const request = setup();
  const { key, reportFailure, reportApplied } = await setupFailureFixture(request);
  const old = await (await reportFailure({
    version: 1, code: 'old_error', message: 'Old active failure', attemptId: 'old-attempt',
  })).json();
  const thirtyOneDaysAgo = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
  request.sqlite.prepare('UPDATE application_failures SET first_at = ?, last_at = ? WHERE id = ?')
    .run(thirtyOneDaysAgo, thirtyOneDaysAgo, old.id);

  let failures = await (await request('/api/failures', { key })).json();
  assert.equal(failures.length, 1);
  assert.equal(failures[0].id, old.id);
  assert.equal(request.sqlite.prepare('SELECT COUNT(*) AS count FROM failure_attempts').get().count, 1);
  let page = await (await request('/devices', { owner: true })).text();
  assert.match(page, /Old active failure/);

  request.sqlite.prepare('UPDATE application_failures SET cleared_at = ? WHERE id = ?')
    .run(thirtyOneDaysAgo, old.id);
  failures = await (await request('/api/failures', { key })).json();
  assert.deepEqual(failures, []);
  assert.equal(request.sqlite.prepare('SELECT COUNT(*) AS count FROM failure_attempts').get().count, 0);
  page = await (await request('/devices', { owner: true })).text();
  assert.doesNotMatch(page, /Old active failure/);

  const recent = await (await reportFailure({
    version: 1, code: 'recent_error', message: 'Recent failure', attemptId: 'recent-attempt',
  })).json();
  const twentyNineDaysAgo = new Date(Date.now() - 29 * 24 * 60 * 60 * 1000).toISOString();
  request.sqlite.prepare('UPDATE application_failures SET first_at = ?, last_at = ? WHERE id = ?')
    .run(twentyNineDaysAgo, twentyNineDaysAgo, recent.id);
  await reportApplied(1);
  failures = await (await request('/api/failures', { key })).json();
  assert.equal(failures.length, 1);
  assert.equal(failures[0].id, recent.id);
  assert.ok(failures[0].clearedAt);
  page = await (await request('/devices', { owner: true })).text();
  assert.match(page, /Recent failure/);
});

async function issueAdminKey(request) {
  const response = await request('/admin-key', { owner: true, form: { action: 'issue' } });
  return (await response.text()).match(/<pre>([0-9a-f]{64})<\/pre>/)[1];
}

test('removing an Assignment stops delivery, preserves records and allows reassigning', async () => {
  const request = setup();
  const key = await issueAdminKey(request);
  const device = await (await request('/api/devices', {
    key, body: JSON.stringify({ name: 'Router' }),
  })).json();
  const config = await (await request('/api/configurations', {
    key, body: '{"name":"Settings","json":{"enabled":true}}',
  })).json();
  const assignment = await (await request('/api/assignments', {
    key, body: JSON.stringify({ deviceId: device.id, configurationId: config.id }),
  })).json();
  await request('/api/device/assignments/' + assignment.id + '/applied', {
    key: device.key, body: '{"version":1}',
  });
  await request('/api/device/assignments/' + assignment.id + '/failed', {
    key: device.key,
    body: JSON.stringify({ version: 1, code: 'invalid_json', message: 'Bad', attemptId: 'a1' }),
  });

  assert.equal((await request('/api/assignments/' + assignment.id, {
    key: device.key, method: 'DELETE',
  })).status, 401);
  const removed = await request('/api/assignments/' + assignment.id, { key, method: 'DELETE' });
  assert.equal(removed.status, 204);
  assert.equal(await removed.text(), '');
  assert.deepEqual(await (await request('/api/device/assignments', { key: device.key })).json(), {
    assignments: [], pollingPolicy: null,
  });
  const failures = await (await request('/api/failures', { key })).json();
  assert.ok(failures.some(({ assignmentId, clearedAt }) => (
    assignmentId === assignment.id && clearedAt
  )));
  const devices = await (await request('/api/devices', { key })).json();
  const afterRemoval = devices.find(({ id }) => id === device.id);
  assert.deepEqual(afterRemoval.assignments, []);
  assert.ok(afterRemoval.lastContact);
  assert.equal((await request('/api/assignments/' + assignment.id, {
    key, method: 'DELETE',
  })).status, 404);
  const record = request.sqlite.prepare(
    'SELECT applied_version AS appliedVersion, removed_at AS removedAt FROM assignments WHERE id = ?',
  ).get(assignment.id);
  assert.equal(record.appliedVersion, 1);
  assert.ok(record.removedAt);

  const reassigned = await request('/api/assignments', {
    key, body: JSON.stringify({ deviceId: device.id, configurationId: config.id }),
  });
  assert.equal(reassigned.status, 201);
  assert.equal((await reassigned.json()).id, assignment.id);
  const redelivered = await request('/api/device/assignments', { key: device.key });
  assert.equal(redelivered.status, 200);
  assert.equal((await redelivered.json()).assignments.length, 1);
  const reassignedDevices = await (await request('/api/devices', { key })).json();
  const reassignedAssignment = reassignedDevices.find(({ id }) => id === device.id).assignments[0];
  assert.equal(reassignedAssignment.appliedVersion, null);
  assert.equal(reassignedAssignment.appliedAt, null);

  const page = await (await request('/devices', { owner: true })).text();
  assert.match(page, new RegExp('action="/assignments/' + assignment.id + '/remove"'));
  const removedInUi = await request('/assignments/' + assignment.id + '/remove', {
    owner: true, form: {},
  });
  assert.equal(removedInUi.status, 303);
  assert.deepEqual(await (await request('/api/device/assignments', { key: device.key })).json(), {
    assignments: [], pollingPolicy: null,
  });
});

test('archiving a Configuration removes it from delivery and preserves application records', async () => {
  const request = setup();
  const key = await issueAdminKey(request);
  const device = await (await request('/api/devices', {
    key, body: JSON.stringify({ name: 'Router' }),
  })).json();
  const config = await (await request('/api/configurations', {
    key, body: '{"name":"Settings","json":{"enabled":true}}',
  })).json();
  const assignment = await (await request('/api/assignments', {
    key, body: JSON.stringify({ deviceId: device.id, configurationId: config.id }),
  })).json();
  const delivered = await request('/api/device/assignments', { key: device.key });
  assert.equal((await delivered.json()).assignments.length, 1);
  await request('/api/device/assignments/' + assignment.id + '/applied', {
    key: device.key, body: '{"version":1}',
  });
  await request('/api/device/assignments/' + assignment.id + '/failed', {
    key: device.key,
    body: JSON.stringify({ version: 1, code: 'invalid_json', message: 'Bad', attemptId: 'a1' }),
  });
  const archivePath = '/api/configurations/' + config.id + '/archive';
  assert.equal((await request(archivePath, { key: device.key, method: 'POST' })).status, 401);
  const archived = await request(archivePath, { key, method: 'POST' });
  assert.equal(archived.status, 200);
  const archivedConfig = await archived.json();
  assert.equal(new Date(archivedConfig.archivedAt).toISOString(), archivedConfig.archivedAt);
  const again = await (await request(archivePath, { key, method: 'POST' })).json();
  assert.equal(again.archivedAt, archivedConfig.archivedAt);
  const read = await (await request('/api/configurations/' + config.id, { key })).json();
  assert.equal(read.archivedAt, archivedConfig.archivedAt);
  assert.equal((await request('/api/configurations/' + config.id, {
    key, method: 'PUT', body: '{"json":2}',
  })).status, 409);
  const other = await (await request('/api/devices', {
    key, body: JSON.stringify({ name: 'Laptop' }),
  })).json();
  assert.equal((await request('/api/assignments', {
    key, body: JSON.stringify({ deviceId: other.id, configurationId: config.id }),
  })).status, 404);
  assert.deepEqual(await (await request('/api/device/assignments', { key: device.key })).json(), {
    assignments: [], pollingPolicy: null,
  });
  const failures = await (await request('/api/failures', { key })).json();
  assert.ok(failures.some(({ configurationId, deviceName }) => (
    configurationId === config.id && deviceName === 'Router'
  )));
  const record = request.sqlite.prepare(
    'SELECT applied_version AS appliedVersion FROM assignments WHERE id = ?',
  ).get(assignment.id);
  assert.equal(record.appliedVersion, 1);
  assert.equal((await request(archivePath, { key, method: 'GET' })).status, 405);

  const detail = await (await request('/configurations/' + config.id, { owner: true })).text();
  assert.match(detail, /Archived <time/);
  assert.doesNotMatch(detail, /Update configuration/);

  const formCreated = await request('/configurations', {
    owner: true, form: { name: 'FormConfig', json: '{"enabled":true}' },
  });
  const formId = formCreated.headers.get('location').split('/').at(-1);
  const before = await (await request('/configurations/' + formId, { owner: true })).text();
  assert.match(before, /Archive configuration/);
  const archiveForm = await request('/configurations/' + formId + '/archive', {
    owner: true, form: {},
  });
  assert.equal(archiveForm.status, 303);
  const after = await (await request('/configurations/' + formId, { owner: true })).text();
  assert.match(after, /Archived <time/);
  assert.doesNotMatch(after, /Update configuration/);
  assert.equal((await request('/configurations/' + formId, {
    owner: true, form: { name: 'FormConfig', json: '{"enabled":false}' },
  })).status, 409);
});

test('owner replaces and revokes Device keys while preserving identity, Assignments and history', async () => {
  const request = setup();
  const key = await issueAdminKey(request);
  const device = await (await request('/api/devices', {
    key, body: JSON.stringify({ name: 'Router' }),
  })).json();
  const config = await (await request('/api/configurations', {
    key, body: '{"name":"Settings","json":{"enabled":true}}',
  })).json();
  const assignment = await (await request('/api/assignments', {
    key, body: JSON.stringify({ deviceId: device.id, configurationId: config.id }),
  })).json();
  await request('/api/device/assignments/' + assignment.id + '/applied', {
    key: device.key, body: '{"version":1}',
  });
  await request('/api/device/assignments/' + assignment.id + '/failed', {
    key: device.key,
    body: JSON.stringify({ version: 1, code: 'invalid_json', message: 'Bad', attemptId: 'a1' }),
  });
  const before = (await (await request('/api/devices', { key })).json())
    .find(({ id }) => id === device.id);

  const keyPath = '/api/devices/' + device.id + '/key';
  assert.equal((await request(keyPath, { key: device.key, method: 'POST' })).status, 401);
  assert.equal((await request(keyPath, { key: device.key, method: 'DELETE' })).status, 401);
  const replaced = await request(keyPath, { key, method: 'POST' });
  assert.equal(replaced.status, 201);
  const replacement = await replaced.json();
  assert.equal(replacement.id, device.id);
  assert.match(replacement.key, /^[0-9a-f]{64}$/);
  assert.notEqual(replacement.key, device.key);
  assert.equal((await request('/api/device/assignments', { key: device.key })).status, 401);
  const afterReplace = await request('/api/device/assignments', { key: replacement.key });
  assert.equal(afterReplace.status, 200);
  assert.equal((await afterReplace.json()).assignments.length, 1);
  const after = (await (await request('/api/devices', { key })).json())
    .find(({ id }) => id === device.id);
  assert.equal(after.name, before.name);
  assert.deepEqual(after.assignments, before.assignments);
  assert.equal(after.assignments[0].appliedVersion, 1);
  assert.ok(after.lastContact);
  const failures = await (await request('/api/failures', { key })).json();
  assert.ok(failures.some(({ deviceId, configurationId }) => (
    deviceId === device.id && configurationId === config.id
  )));

  const revoked = await request(keyPath, { key, method: 'DELETE' });
  assert.equal(revoked.status, 204);
  assert.equal((await request('/api/device/assignments', { key: replacement.key })).status, 401);
  assert.equal((await request('/api/device/assignments/' + assignment.id + '/applied', {
    key: replacement.key, body: '{"version":1}',
  })).status, 401);
  const revokedDevice = (await (await request('/api/devices', { key })).json())
    .find(({ id }) => id === device.id);
  assert.equal(revokedDevice.archivedAt, null);
  assert.ok(revokedDevice.keyRevokedAt);
  assert.equal(revokedDevice.assignments[0].appliedVersion, 1);

  const reissued = await request(keyPath, { key, method: 'POST' });
  assert.equal(reissued.status, 201);
  const reissuedKey = (await reissued.json()).key;
  assert.equal((await request('/api/device/assignments', { key: reissuedKey })).status, 200);
  assert.equal((await request('/api/devices/missing/key', { key, method: 'POST' })).status, 404);
  assert.equal((await request('/api/devices/missing/key', { key, method: 'DELETE' })).status, 404);
  assert.equal((await request(keyPath, { key, method: 'PUT' })).status, 405);

  const page = await (await request('/devices', { owner: true })).text();
  assert.match(page, new RegExp('action="/devices/' + device.id + '/key"'));
  const uiReplaced = await request('/devices/' + device.id + '/key', {
    owner: true, form: { action: 'replace' },
  });
  assert.equal(uiReplaced.status, 200);
  const uiKey = (await uiReplaced.text()).match(/<pre>([0-9a-f]{64})<\/pre>/)[1];
  assert.equal((await request('/api/device/assignments', { key: reissuedKey })).status, 401);
  assert.equal((await request('/api/device/assignments', { key: uiKey })).status, 200);
  const uiRevoked = await request('/devices/' + device.id + '/key', {
    owner: true, form: { action: 'revoke' },
  });
  assert.equal(uiRevoked.status, 303);
  assert.equal((await request('/api/device/assignments', { key: uiKey })).status, 401);
});

test('archiving a Device revokes its key, removes it from assignment and preserves records', async () => {
  const request = setup();
  const key = await issueAdminKey(request);
  const device = await (await request('/api/devices', {
    key, body: JSON.stringify({ name: 'Router' }),
  })).json();
  const config = await (await request('/api/configurations', {
    key, body: '{"name":"Settings","json":{"enabled":true}}',
  })).json();
  const extra = await (await request('/api/configurations', {
    key, body: '{"name":"Extra","json":null}',
  })).json();
  const assignment = await (await request('/api/assignments', {
    key, body: JSON.stringify({ deviceId: device.id, configurationId: config.id }),
  })).json();
  await request('/api/device/assignments/' + assignment.id + '/applied', {
    key: device.key, body: '{"version":1}',
  });
  await request('/api/device/assignments/' + assignment.id + '/failed', {
    key: device.key,
    body: JSON.stringify({ version: 1, code: 'invalid_json', message: 'Bad', attemptId: 'a1' }),
  });

  const archivePath = '/api/devices/' + device.id + '/archive';
  assert.equal((await request(archivePath, { key: device.key, method: 'POST' })).status, 401);
  const archived = await request(archivePath, { key, method: 'POST' });
  assert.equal(archived.status, 200);
  const archivedDevice = await archived.json();
  assert.ok(archivedDevice.archivedAt);
  assert.ok(archivedDevice.keyRevokedAt);
  assert.equal((await request('/api/device/assignments', { key: device.key })).status, 401);
  assert.equal((await request('/api/device/assignments/' + assignment.id + '/applied', {
    key: device.key, body: '{"version":1}',
  })).status, 401);
  assert.equal((await request('/api/devices/' + device.id + '/key', { key, method: 'POST' })).status, 409);
  assert.equal((await request('/api/assignments', {
    key, body: JSON.stringify({ deviceId: device.id, configurationId: extra.id }),
  })).status, 404);

  const devices = await (await request('/api/devices', { key })).json();
  const stored = devices.find(({ id }) => id === device.id);
  assert.ok(stored.archivedAt);
  assert.ok(stored.keyRevokedAt);
  assert.equal(stored.assignments.length, 1);
  assert.equal(stored.assignments[0].appliedVersion, 1);
  const failures = await (await request('/api/failures', { key })).json();
  assert.ok(failures.some(({ deviceId, configurationId }) => (
    deviceId === device.id && configurationId === config.id
  )));

  const page = await (await request('/devices', { owner: true })).text();
  assert.match(page, /Archived devices[\s\S]*Router/);
  const second = await (await request('/api/devices', {
    key, body: JSON.stringify({ name: 'Second' }),
  })).json();
  const before = await (await request('/devices', { owner: true })).text();
  assert.match(before, new RegExp('action="/devices/' + second.id + '/archive"'));
  const archivedInUi = await request('/devices/' + second.id + '/archive', {
    owner: true, form: {},
  });
  assert.equal(archivedInUi.status, 303);
  const after = await (await request('/devices', { owner: true })).text();
  assert.match(after, /Archived devices[\s\S]*Second/);
  assert.equal((await request('/api/device/assignments', { key: second.key })).status, 401);
});

test('owner stores versioned Polling Policies separately and rejects invalid schedules', async () => {
  const request = setup();
  const key = await issueAdminKey(request);
  const policies = '/api/polling-policies';
  const validPolicy = {
    baseIntervalMinutes: 60,
    windows: [
      { start: '22:00', end: '07:00', intervalMinutes: 240 },
      { start: '12:00', end: '13:00', intervalMinutes: 15 },
    ],
  };
  assert.equal((await request(policies)).status, 401);
  const device = await (await request('/api/devices', {
    key, body: JSON.stringify({ name: 'Mac' }),
  })).json();
  assert.equal((await request(policies, { key: device.key })).status, 401);
  assert.equal((await request('/api/polling-policies/default', {
    key: device.key, method: 'PUT', body: '{"policyId":null}',
  })).status, 401);

  const created = await request(policies, {
    key, body: JSON.stringify({ name: 'Quiet hours', json: validPolicy }),
  });
  assert.equal(created.status, 201);
  const policy = await created.json();
  const location = created.headers.get('location');
  assert.equal(location, policies + '/' + policy.id);
  assert.deepEqual(policy, {
    id: policy.id, name: 'Quiet hours', version: 1, updatedAt: policy.updatedAt,
    archivedAt: null, json: validPolicy,
  });
  assert.equal((await request(location, { key })).status, 200);
  assert.deepEqual(await (await request(policies, { key })).json(), [{
    id: policy.id, name: 'Quiet hours', version: 1, updatedAt: policy.updatedAt, archivedAt: null,
  }]);

  const minimal = await request(policies, {
    key, body: JSON.stringify({ name: 'Default', json: { baseIntervalMinutes: 1 } }),
  });
  assert.equal(minimal.status, 201);
  assert.deepEqual((await minimal.json()).json, { baseIntervalMinutes: 1 });

  for (const body of [
    '{',
    JSON.stringify({ json: validPolicy }),
    JSON.stringify({ name: '', json: validPolicy }),
    JSON.stringify({ name: 'Bad', json: [] }),
    JSON.stringify({ name: 'Bad', json: { baseIntervalMinutes: 0 } }),
    JSON.stringify({ name: 'Bad', json: { baseIntervalMinutes: 1.5 } }),
    JSON.stringify({ name: 'Bad', json: { baseIntervalMinutes: '60' } }),
    JSON.stringify({ name: 'Bad', json: { baseIntervalMinutes: 60, windows: null } }),
    JSON.stringify({ name: 'Bad', json: { baseIntervalMinutes: 60, windows: 'none' } }),
    JSON.stringify({ name: 'Bad', json: {
      baseIntervalMinutes: 60, windows: [{ start: '22:00', end: '07:00' }],
    } }),
    JSON.stringify({ name: 'Bad', json: {
      baseIntervalMinutes: 60, windows: [{ start: '24:00', end: '07:00', intervalMinutes: 1 }],
    } }),
    JSON.stringify({ name: 'Bad', json: {
      baseIntervalMinutes: 60, windows: [{ start: '7:00', end: '08:00', intervalMinutes: 1 }],
    } }),
    JSON.stringify({ name: 'Bad', json: {
      baseIntervalMinutes: 60, windows: [{ start: '07:00', end: '07:00', intervalMinutes: 1 }],
    } }),
    JSON.stringify({ name: 'Bad', json: {
      baseIntervalMinutes: 60, windows: [{ start: '07:00', end: '08:00', intervalMinutes: 0 }],
    } }),
    JSON.stringify({ name: 'Bad', json: {
      baseIntervalMinutes: 60, windows: [
        { start: '12:00', end: '13:00', intervalMinutes: 15 },
        { start: '12:30', end: '14:00', intervalMinutes: 15 },
      ],
    } }),
    JSON.stringify({ name: 'Bad', json: {
      baseIntervalMinutes: 60, windows: [
        { start: '22:00', end: '03:00', intervalMinutes: 15 },
        { start: '02:00', end: '04:00', intervalMinutes: 15 },
      ],
    } }),
    JSON.stringify({ name: 'Bad', json: {
      baseIntervalMinutes: 60, windows: [
        { start: '00:00', end: '02:00', intervalMinutes: 15 },
        { start: '23:00', end: '00:30', intervalMinutes: 15 },
      ],
    } }),
  ]) {
    assert.equal((await request(policies, { key, body })).status, 400, body);
  }
  const touching = await request(policies, {
    key, body: JSON.stringify({ name: 'Touching', json: {
      baseIntervalMinutes: 60,
      windows: [
        { start: '22:00', end: '00:00', intervalMinutes: 120 },
        { start: '00:00', end: '03:00', intervalMinutes: 30 },
      ],
    } }),
  });
  assert.equal(touching.status, 201);

  const config = await (await request('/api/configurations', {
    key, body: '{"name":"Settings","json":{"enabled":true}}',
  })).json();
  assert.equal((await request('/api/configurations/' + policy.id, { key })).status, 404);
  assert.equal((await request('/api/assignments', {
    key, body: JSON.stringify({ deviceId: device.id, configurationId: policy.id }),
  })).status, 404);
  assert.equal((await request(policies + '/' + config.id, { key })).status, 404);
  assert.equal((await request('/api/configurations/' + policy.id + '/archive', {
    key, method: 'POST',
  })).status, 404);
  assert.equal((await request(policies + '/' + config.id + '/archive', {
    key, method: 'POST',
  })).status, 404);

  await new Promise((resolve) => setTimeout(resolve, 5));
  const updatedBody = {
    baseIntervalMinutes: 90,
    windows: [{ start: '23:00', end: '06:00', intervalMinutes: 180 }],
  };
  const updatedResponse = await request(location, {
    key, method: 'PUT', body: JSON.stringify({ name: 'Quiet', json: updatedBody }),
  });
  assert.equal(updatedResponse.status, 200);
  const updated = await updatedResponse.json();
  assert.equal(updated.name, 'Quiet');
  assert.equal(updated.version, 2);
  assert.ok(updated.updatedAt > policy.updatedAt);
  assert.deepEqual(updated.json, updatedBody);
  assert.equal((await request(location, {
    key, method: 'PUT', body: JSON.stringify({ json: { baseIntervalMinutes: 0 } }),
  })).status, 400);
  assert.equal((await (await request(location, { key })).json()).version, 2);

  const archivePath = location + '/archive';
  const archived = await request(archivePath, { key, method: 'POST' });
  assert.equal(archived.status, 200);
  const archivedPolicy = await archived.json();
  assert.ok(archivedPolicy.archivedAt);
  assert.equal((await (await request(archivePath, { key, method: 'POST' })).json()).archivedAt,
    archivedPolicy.archivedAt);
  assert.equal((await request(location, {
    key, method: 'PUT', body: JSON.stringify({ json: { baseIntervalMinutes: 5 } }),
  })).status, 409);
  assert.equal((await request(archivePath, { key, method: 'GET' })).status, 405);
});

test('synchronization returns the effective Polling Policy and changes its ETag when policy changes', async () => {
  const request = setup();
  const key = await issueAdminKey(request);
  const device = await (await request('/api/devices', {
    key, body: JSON.stringify({ name: 'Mac' }),
  })).json();
  const config = await (await request('/api/configurations', {
    key, body: '{"name":"Settings","json":{"id":9007199254740993}}',
  })).json();
  await request('/api/assignments', {
    key, body: JSON.stringify({ deviceId: device.id, configurationId: config.id }),
  });
  const delivery = '/api/device/assignments';
  const first = await request(delivery, { key: device.key });
  assert.equal(first.status, 200);
  const firstRaw = await first.text();
  assert.match(firstRaw, /"id":9007199254740993/);
  assert.deepEqual(JSON.parse(firstRaw).pollingPolicy, null);
  const firstEtag = first.headers.get('etag');
  assert.equal((await request(delivery, { key: device.key, ifNoneMatch: firstEtag })).status, 304);

  const createPolicy = async (name, policy) => (await request('/api/polling-policies', {
    key, body: JSON.stringify({ name, json: policy }),
  })).json();
  const dayPolicy = await createPolicy('Day', {
    baseIntervalMinutes: 60,
    windows: [{ start: '07:00', end: '08:00', intervalMinutes: 30 }],
  });
  assert.equal((await request('/api/polling-policies/default', { key })).status, 200);
  assert.deepEqual(await (await request('/api/polling-policies/default', { key })).json(), {
    policyId: null,
  });
  assert.equal((await request('/api/polling-policies/default', {
    key, method: 'PUT', body: '{}',
  })).status, 400);
  assert.equal((await request('/api/polling-policies/default', {
    key, method: 'PUT', body: JSON.stringify({ policyId: 'missing' }),
  })).status, 404);
  const setDefault = await request('/api/polling-policies/default', {
    key, method: 'PUT', body: JSON.stringify({ policyId: dayPolicy.id }),
  });
  assert.equal(setDefault.status, 200);
  assert.deepEqual(await setDefault.json(), { policyId: dayPolicy.id });
  assert.deepEqual(await (await request('/api/polling-policies/default', { key })).json(), {
    policyId: dayPolicy.id,
  });

  const withDefaultResponse = await request(delivery, { key: device.key, ifNoneMatch: firstEtag });
  assert.equal(withDefaultResponse.status, 200);
  const withDefault = await withDefaultResponse.json();
  assert.deepEqual(withDefault.pollingPolicy, {
    id: dayPolicy.id, name: 'Day', version: 1, updatedAt: dayPolicy.updatedAt, json: dayPolicy.json,
  });
  assert.deepEqual(withDefault.assignments, JSON.parse(firstRaw).assignments);
  const defaultEtag = withDefaultResponse.headers.get('etag');
  assert.notEqual(defaultEtag, firstEtag);
  assert.equal((await request(delivery, {
    key: device.key, ifNoneMatch: defaultEtag,
  })).status, 304);

  await new Promise((resolve) => setTimeout(resolve, 5));
  const updatedPolicy = await (await request('/api/polling-policies/' + dayPolicy.id, {
    key, method: 'PUT', body: JSON.stringify({ json: { baseIntervalMinutes: 120, windows: [] } }),
  })).json();
  assert.equal(updatedPolicy.version, 2);
  const changedResponse = await request(delivery, { key: device.key, ifNoneMatch: defaultEtag });
  assert.equal(changedResponse.status, 200);
  const changed = await changedResponse.json();
  assert.equal(changed.pollingPolicy.version, 2);
  assert.deepEqual(changed.pollingPolicy.json, { baseIntervalMinutes: 120, windows: [] });
  const changedEtag = changedResponse.headers.get('etag');
  assert.notEqual(changedEtag, defaultEtag);
  assert.equal((await request(delivery, {
    key: device.key, ifNoneMatch: changedEtag,
  })).status, 304);

  const nightPolicy = await createPolicy('Night', {
    baseIntervalMinutes: 30,
    windows: [{ start: '22:00', end: '07:00', intervalMinutes: 240 }],
  });
  const devicePolicyPath = '/api/devices/' + device.id + '/polling-policy';
  assert.equal((await request(devicePolicyPath, {
    key: device.key, method: 'PUT', body: JSON.stringify({ policyId: nightPolicy.id }),
  })).status, 401);
  assert.equal((await request(devicePolicyPath, {
    key, method: 'PUT', body: '{}',
  })).status, 400);
  assert.equal((await request(devicePolicyPath, {
    key, method: 'PUT', body: JSON.stringify({ policyId: 'missing' }),
  })).status, 404);
  const selected = await request(devicePolicyPath, {
    key, method: 'PUT', body: JSON.stringify({ policyId: nightPolicy.id }),
  });
  assert.equal(selected.status, 200);
  assert.deepEqual(await selected.json(), { id: device.id, pollingPolicyId: nightPolicy.id });
  const stored = (await (await request('/api/devices', { key })).json())
    .find(({ id }) => id === device.id);
  assert.equal(stored.pollingPolicyId, nightPolicy.id);
  assert.equal(stored.effectivePollingPolicyId, nightPolicy.id);
  const nightResponse = await request(delivery, { key: device.key, ifNoneMatch: changedEtag });
  assert.equal(nightResponse.status, 200);
  const night = await nightResponse.json();
  assert.equal(night.pollingPolicy.id, nightPolicy.id);
  assert.deepEqual(night.pollingPolicy.json, nightPolicy.json);
  const nightEtag = nightResponse.headers.get('etag');

  const cleared = await request(devicePolicyPath, {
    key, method: 'PUT', body: JSON.stringify({ policyId: null }),
  });
  assert.equal(cleared.status, 200);
  const backToDefault = await request(delivery, { key: device.key, ifNoneMatch: nightEtag });
  assert.equal(backToDefault.status, 200);
  const fallback = await backToDefault.json();
  assert.equal(fallback.pollingPolicy.id, dayPolicy.id);
  assert.equal(fallback.pollingPolicy.version, 2);
  const fallbackEtag = backToDefault.headers.get('etag');

  await request('/api/devices/' + device.id + '/archive', { key, method: 'POST' });
  assert.equal((await request(devicePolicyPath, {
    key, method: 'PUT', body: JSON.stringify({ policyId: nightPolicy.id }),
  })).status, 409);
  assert.equal((await request(devicePolicyPath, {
    key, method: 'PUT', body: JSON.stringify({ policyId: null }),
  })).status, 409);

  const secondDevice = await (await request('/api/devices', {
    key, body: JSON.stringify({ name: 'Laptop' }),
  })).json();
  await request('/api/devices/' + secondDevice.id + '/polling-policy', {
    key, method: 'PUT', body: JSON.stringify({ policyId: nightPolicy.id }),
  });
  await request('/api/polling-policies/' + nightPolicy.id + '/archive', {
    key, method: 'POST',
  });
  const afterArchive = (await (await request('/api/devices', { key })).json())
    .find(({ id }) => id === secondDevice.id);
  assert.equal(afterArchive.pollingPolicyId, null);
  assert.equal(afterArchive.effectivePollingPolicyId, dayPolicy.id);
  const archivedDelivery = (await (await request(delivery, {
    key: secondDevice.key, ifNoneMatch: fallbackEtag,
  })).json()).pollingPolicy;
  assert.equal(archivedDelivery.id, dayPolicy.id);
  assert.equal((await request('/api/devices/' + secondDevice.id + '/polling-policy', {
    key, method: 'PUT', body: JSON.stringify({ policyId: nightPolicy.id }),
  })).status, 404);
  assert.equal((await request('/api/polling-policies/default', {
    key, method: 'PUT', body: JSON.stringify({ policyId: nightPolicy.id }),
  })).status, 404);
});

test('owner creates, updates, archives and selects Polling Policies in the UI', async () => {
  const request = setup();
  const list = await request('/polling-policies', { owner: true });
  assert.equal(list.status, 200);
  const listHtml = await list.text();
  assert.match(listHtml, /Create a polling policy/);
  assert.match(listHtml, /No polling policies yet/);

  const invalid = await request('/polling-policies', {
    owner: true,
    form: {
      name: 'Overlap',
      json: JSON.stringify({
        baseIntervalMinutes: 60,
        windows: [
          { start: '22:00', end: '03:00', intervalMinutes: 15 },
          { start: '02:00', end: '04:00', intervalMinutes: 15 },
        ],
      }),
    },
  });
  assert.equal(invalid.status, 400);
  assert.match(await invalid.text(), /Polling windows must not overlap/);
  const deep = '{"baseIntervalMinutes":60,"extra":'
    + '['.repeat(1000) + '0' + ']'.repeat(1000) + '}';
  const tooDeep = await request('/polling-policies', {
    owner: true, form: { name: 'Deep', json: deep },
  });
  assert.equal(tooDeep.status, 400);
  assert.match(await tooDeep.text(), /JSON exceeds the nesting limit/);

  const source = JSON.stringify({
    baseIntervalMinutes: 60,
    windows: [{ start: '22:00', end: '07:00', intervalMinutes: 240 }],
  });
  const created = await request('/polling-policies', {
    owner: true, form: { name: 'Quiet <hours>', json: source },
  });
  assert.equal(created.status, 303);
  const location = created.headers.get('location');
  const detail = await (await request(location, { owner: true })).text();
  assert.match(detail, /Version 1[\s\S]*Quiet &lt;hours&gt;/);
  assert.match(detail, /Update polling policy/);

  const updateInvalid = await request(location, {
    owner: true, form: { name: 'Quiet', json: '{"baseIntervalMinutes":0}' },
  });
  assert.equal(updateInvalid.status, 400);
  assert.match(await updateInvalid.text(), /baseIntervalMinutes must be a positive integer/);
  const updated = await request(location, {
    owner: true,
    form: {
      name: 'Quiet',
      json: JSON.stringify({ baseIntervalMinutes: 90 }),
    },
  });
  assert.equal(updated.status, 303);
  const updatedDetail = await (await request(location, { owner: true })).text();
  assert.match(updatedDetail, /Version 2/);

  const policyId = location.split('/').at(-1);
  const setDefault = await request('/polling-policies/default', {
    owner: true, form: { policyId },
  });
  assert.equal(setDefault.status, 303);
  const afterDefault = await (await request('/polling-policies', { owner: true })).text();
  assert.match(afterDefault, /Quiet[\s\S]*Default/);

  const register = await request('/devices', {
    owner: true, origin: 'null', fetchSite: 'same-origin', form: { name: 'Mac' },
  });
  assert.equal(register.status, 201);
  const key = (await register.text()).match(/<pre>([0-9a-f]{64})<\/pre>/)[1];
  const devicesHtml = await (await request('/devices', { owner: true })).text();
  assert.match(devicesHtml, /Polling policy: Default \(Quiet\) · Effective: Quiet \(version 2\)/);
  const deviceId = devicesHtml.match(/action="\/devices\/([^"]+)\/archive"/)[1];
  const selected = await request('/devices/' + deviceId + '/polling-policy', {
    owner: true, form: { policyId },
  });
  assert.equal(selected.status, 303);
  const selectedHtml = await (await request('/devices', { owner: true })).text();
  assert.match(selectedHtml, /<option value="[^"]+" selected>Quiet \(version 2\)<\/option>/);
  const delivery = await (await request('/api/device/assignments', { key })).json();
  assert.deepEqual(delivery.pollingPolicy.json, { baseIntervalMinutes: 90 });

  const archived = await request(location + '/archive', { owner: true, form: {} });
  assert.equal(archived.status, 303);
  const archivedDetail = await (await request(location, { owner: true })).text();
  assert.match(archivedDetail, /Archived <time/);
  assert.doesNotMatch(archivedDetail, /Update polling policy/);
  const afterArchive = await (await request('/api/device/assignments', { key })).json();
  assert.equal(afterArchive.pollingPolicy, null);
  const devicesAfter = await (await request('/devices', { owner: true })).text();
  assert.match(devicesAfter, /Polling policy: Default \(None\) · Effective: None/);
});

test('administrative key API replaces and revokes the administrative key', async () => {
  const request = setup();
  const key = await issueAdminKey(request);
  const api = '/api/admin-key';
  assert.equal((await request(api)).status, 401);
  assert.equal((await request(api, { method: 'POST' })).status, 401);
  const replaced = await request(api, { key, method: 'POST' });
  assert.equal(replaced.status, 201);
  const newKey = (await replaced.json()).key;
  assert.match(newKey, /^[0-9a-f]{64}$/);
  assert.notEqual(newKey, key);
  assert.equal((await request('/api/configurations', { key })).status, 401);
  assert.equal((await request('/api/configurations', { key: newKey })).status, 200);
  assert.equal((await request(api, { key: newKey, method: 'PUT' })).status, 405);
  const revoked = await request(api, { key: newKey, method: 'DELETE' });
  assert.equal(revoked.status, 204);
  assert.equal(await revoked.text(), '');
  assert.equal((await request('/api/configurations', { key: newKey })).status, 401);
  assert.equal((await request(api, { key: newKey, method: 'DELETE' })).status, 401);
  assert.equal((await request(api, { key: newKey, method: 'GET' })).status, 401);
});
