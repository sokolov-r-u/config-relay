import { minutesOfDay, validatePollingPolicy } from '../shared/polling-policy.js';

const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const configurationKind = 'configuration';
const pollingPolicyKind = 'polling_policy';
const columns = 'id, name, version, updated_at AS updatedAt, archived_at AS archivedAt';
const failureColumns = (prefix = '') => `${prefix}id, ${prefix}assignment_id AS assignmentId,
  ${prefix}configuration_version AS version, ${prefix}code, ${prefix}message,
  ${prefix}first_at AS firstAt, ${prefix}last_at AS lastAt,
  ${prefix}attempt_count AS count, ${prefix}cleared_at AS clearedAt`;
const failureRetentionMs = 30 * 24 * 60 * 60 * 1000;

function groupBy(items, key) {
  const groups = new Map();
  for (const item of items) {
    const value = key(item);
    if (!groups.has(value)) groups.set(value, []);
    groups.get(value).push(item);
  }
  return groups;
}

const escape = (value) => String(value).replace(/[&<>"']/g, (char) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]
));

function json(value, status = 200, extra = {}) {
  return Response.json(value, { status, headers: { ...headers, ...extra } });
}

function page(title, content, status = 200) {
  return new Response(`<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)} · Config Relay</title>
<style>
  :root { color-scheme: light dark; font: 1rem/1.5 system-ui, sans-serif; }
  body { max-width: 62rem; margin: auto; padding: 2rem 1rem; }
  header { border-bottom: 1px solid GrayText; margin-bottom: 2rem; padding-bottom: .75rem; }
  header a { font-weight: 700; }
  section { margin-block: 2rem; }
  label { display: block; font-weight: 600; margin-top: .75rem; }
  input, textarea, button { font: inherit; padding: .5rem; border-radius: .35rem; }
  input, textarea { box-sizing: border-box; width: 100%; }
  textarea, pre, code { font-family: ui-monospace, monospace; }
  pre, code { overflow-wrap: anywhere; white-space: pre-wrap; }
  pre { background: color-mix(in srgb, CanvasText 8%, Canvas); padding: 1rem; border-radius: .5rem; }
  button { margin-top: .75rem; cursor: pointer; }
  li { margin-block: .5rem; }
</style>
<body><header><nav aria-label="Main"><a href="/">Config Relay</a> · <a href="/devices">Devices</a> · <a href="/polling-policies">Polling policies</a></nav></header><main><h1>${escape(title)}</h1>${content}</main></body></html>`, {
    status,
    headers: {
      ...headers,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      'Referrer-Policy': 'no-referrer',
    },
  });
}

function redirect(location) {
  return new Response(null, { status: 303, headers: { ...headers, Location: location } });
}

async function list(db, kind = configurationKind) {
  const { results } = await db.prepare(
    `SELECT ${columns} FROM configurations WHERE kind = ? ORDER BY updated_at DESC, id`,
  ).bind(kind).all();
  return results;
}

async function read(db, id, kind = configurationKind) {
  return db.prepare(`SELECT ${columns}, body FROM configurations WHERE id = ? AND kind = ?`)
    .bind(id, kind).first();
}

async function validJson(db, source) {
  const { valid } = await db.prepare('SELECT json_valid(?) AS valid').bind(source).first();
  return valid === 1;
}

async function create(db, name, body, kind = configurationKind) {
  if (typeof name !== 'string' || !name.trim()) return null;
  return db.prepare(`INSERT INTO configurations (id, name, body, updated_at, kind) VALUES (?, ?, ?, ?, ?)
    RETURNING ${columns}, body`)
    .bind(crypto.randomUUID(), name.trim(), body, new Date().toISOString(), kind).first();
}

function configurationJson({ body, ...metadata }) {
  // Embed the validated JSON text without converting its numbers to JavaScript values.
  const envelope = JSON.stringify(metadata);
  return envelope.slice(0, -1) + ',"json":' + body + '}';
}

function configurationResponse(configuration, status = 200, extra = {}) {
  return new Response(configurationJson(configuration), {
    status,
    headers: { ...headers, 'Content-Type': 'application/json', ...extra },
  });
}

async function digest(key) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function bearerKey(request) {
  return request.headers.get('authorization')?.match(/^Bearer ([0-9a-f]{64})$/i)?.[1];
}

function generateKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function unauthorized() {
  return json({ error: 'Unauthorized' }, 401, { 'WWW-Authenticate': 'Bearer' });
}

async function validAdminKey(request, db) {
  const key = bearerKey(request);
  if (!key) return false;
  const row = await db.prepare('SELECT digest FROM admin_key WHERE id = 1').first();
  if (!row) return false;
  const candidate = await digest(key);
  let difference = 0;
  for (let i = 0; i < candidate.length; i++) difference |= candidate.charCodeAt(i) ^ row.digest.charCodeAt(i);
  return difference === 0;
}

async function configurationPayload(db, source, missingJsonError = 'Expected name and json') {
  let payload;
  try {
    payload = JSON.parse(source);
  } catch {
    return { error: 'Invalid JSON' };
  }
  if (!payload || !Object.hasOwn(payload, 'json')) return { error: missingJsonError };
  if (!await validJson(db, source)) return { error: 'JSON exceeds the nesting limit' };
  const { body, duplicates } = await db.prepare(`
    SELECT ?1 -> '$.json' AS body,
      COUNT(*) > COUNT(DISTINCT key) AS duplicates
    FROM json_each(?1) WHERE key IN ('name', 'json')
  `).bind(source).first();
  if (duplicates) return { error: 'Send one name and one json field' };
  return { payload, body };
}

async function update(db, id, name, body, kind = configurationKind) {
  return db.prepare(`UPDATE configurations
    SET name = COALESCE(?, name), body = ?, version = version + 1, updated_at = ?
    WHERE id = ? AND kind = ?
    RETURNING ${columns}, body`)
    .bind(name === undefined ? null : name.trim(), body, new Date().toISOString(), id, kind).first();
}

async function api(request, db, id) {
  if (!await validAdminKey(request, db)) {
    return unauthorized();
  }
  if (request.method === 'GET') {
    if (!id) return json(await list(db));
    const configuration = await read(db, id);
    return configuration ? configurationResponse(configuration) : json({ error: 'Configuration not found' }, 404);
  }
  if (request.method === 'POST' && !id) {
    const source = await request.text();
    const { payload, body, error } = await configurationPayload(db, source);
    if (error) return json({ error }, 400);
    const configuration = await create(db, payload.name, body);
    return configuration
      ? configurationResponse(configuration, 201, { Location: '/api/configurations/' + configuration.id })
      : json({ error: 'Name is required' }, 400);
  }
  if (request.method === 'PUT' && id) {
    const source = await request.text();
    const { payload, body, error } = await configurationPayload(db, source, 'Expected json');
    if (error) return json({ error }, 400);
    if (payload.name !== undefined && (typeof payload.name !== 'string' || !payload.name.trim())) {
      return json({ error: 'Name is required' }, 400);
    }
    const existing = await read(db, id);
    if (!existing) return json({ error: 'Configuration not found' }, 404);
    if (existing.archivedAt) return json({ error: 'Configuration is archived' }, 409);
    const configuration = await update(db, id, payload.name, body);
    return configuration
      ? configurationResponse(configuration)
      : json({ error: 'Configuration not found' }, 404);
  }
  return json({ error: 'Method not allowed' }, 405, { Allow: id ? 'GET, PUT' : 'GET, POST' });
}

async function archiveRecord(db, id, kind) {
  const archivedAt = new Date().toISOString();
  return db.prepare(`
    UPDATE configurations SET archived_at = COALESCE(archived_at, ?)
    WHERE id = ? AND kind = ? RETURNING ${columns}, body
  `).bind(archivedAt, id, kind).first();
}

async function archiveConfigurationApi(request, db, id) {
  if (!await validAdminKey(request, db)) return unauthorized();
  if (request.method !== 'POST') {
    return json({ error: 'Method not allowed' }, 405, { Allow: 'POST' });
  }
  const archived = await archiveRecord(db, id, configurationKind);
  return archived
    ? configurationResponse(archived)
    : json({ error: 'Configuration not found' }, 404);
}

function policyBodyError(body) {
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { error: 'Invalid Polling Policy JSON' };
  }
  return validatePollingPolicy(parsed);
}

async function pollingPoliciesApi(request, db, id) {
  if (!await validAdminKey(request, db)) return unauthorized();
  if (request.method === 'GET') {
    if (!id) return json(await list(db, pollingPolicyKind));
    const policy = await read(db, id, pollingPolicyKind);
    return policy
      ? configurationResponse(policy)
      : json({ error: 'Polling policy not found' }, 404);
  }
  if (request.method === 'POST' && !id) {
    const source = await request.text();
    const { payload, body, error } = await configurationPayload(db, source);
    if (error) return json({ error }, 400);
    if (!Object.hasOwn(payload, 'name') || typeof payload.name !== 'string' || !payload.name.trim()) {
      return json({ error: 'Name is required' }, 400);
    }
    const parsed = policyBodyError(body);
    if (parsed.error) return json({ error: parsed.error }, 400);
    const policy = await create(db, payload.name, body, pollingPolicyKind);
    return configurationResponse(policy, 201, { Location: '/api/polling-policies/' + policy.id });
  }
  if (request.method === 'PUT' && id) {
    const source = await request.text();
    const { payload, body, error } = await configurationPayload(db, source, 'Expected json');
    if (error) return json({ error }, 400);
    if (payload.name !== undefined && (typeof payload.name !== 'string' || !payload.name.trim())) {
      return json({ error: 'Name is required' }, 400);
    }
    const parsed = policyBodyError(body);
    if (parsed.error) return json({ error: parsed.error }, 400);
    const existing = await read(db, id, pollingPolicyKind);
    if (!existing) return json({ error: 'Polling policy not found' }, 404);
    if (existing.archivedAt) return json({ error: 'Polling policy is archived' }, 409);
    const policy = await update(db, id, payload.name, body, pollingPolicyKind);
    return policy
      ? configurationResponse(policy)
      : json({ error: 'Polling policy not found' }, 404);
  }
  return json({ error: 'Method not allowed' }, 405, { Allow: id ? 'GET, PUT' : 'GET, POST' });
}

async function clearArchivedPolicyReferences(db, id) {
  await db.prepare('UPDATE devices SET polling_policy_id = NULL WHERE polling_policy_id = ?')
    .bind(id).run();
  await db.prepare(`
    UPDATE relay_settings SET default_polling_policy_id = NULL WHERE default_polling_policy_id = ?
  `).bind(id).run();
}

async function archivePollingPolicy(db, id) {
  const archived = await archiveRecord(db, id, pollingPolicyKind);
  if (archived) await clearArchivedPolicyReferences(db, id);
  return archived;
}

async function archivePollingPolicyApi(request, db, id) {
  if (!await validAdminKey(request, db)) return unauthorized();
  if (request.method !== 'POST') {
    return json({ error: 'Method not allowed' }, 405, { Allow: 'POST' });
  }
  const archived = await archivePollingPolicy(db, id);
  return archived
    ? configurationResponse(archived)
    : json({ error: 'Polling policy not found' }, 404);
}

async function getDefaultPolicyId(db) {
  const row = await db.prepare(`
    SELECT default_polling_policy_id AS policyId FROM relay_settings WHERE id = 1
  `).first();
  return row?.policyId ?? null;
}

async function setDefaultPolicy(db, policyId) {
  await db.prepare(`
    INSERT INTO relay_settings (id, default_polling_policy_id) VALUES (1, ?)
    ON CONFLICT(id) DO UPDATE SET default_polling_policy_id = excluded.default_polling_policy_id
  `).bind(policyId).run();
}

async function getActivePolicy(db, id) {
  if (!id) return null;
  return db.prepare(`
    SELECT id, name, version, updated_at AS updatedAt, body FROM configurations
    WHERE id = ? AND kind = ? AND archived_at IS NULL
  `).bind(id, pollingPolicyKind).first();
}

async function parsePolicyIdRequest(request) {
  let payload;
  try {
    payload = await request.json();
  } catch {
    return { error: 'Invalid JSON', status: 400 };
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !Object.hasOwn(payload, 'policyId')) {
    return { error: 'Expected policyId', status: 400 };
  }
  const policyId = payload.policyId;
  if (policyId !== null && (typeof policyId !== 'string' || !policyId)) {
    return { error: 'Expected policyId', status: 400 };
  }
  return { policyId };
}

async function setDevicePolicy(db, id, policyId) {
  const existing = await db.prepare('SELECT archived_at AS archivedAt FROM devices WHERE id = ?')
    .bind(id).first();
  if (!existing) return { error: 'Device not found', status: 404 };
  if (existing.archivedAt) return { error: 'Device is archived', status: 409 };
  if (policyId !== null && !await getActivePolicy(db, policyId)) {
    return { error: 'Polling policy not found', status: 404 };
  }
  await db.prepare('UPDATE devices SET polling_policy_id = ? WHERE id = ?')
    .bind(policyId, id).run();
  return { id, pollingPolicyId: policyId };
}

async function defaultPollingPolicyApi(request, db) {
  if (!await validAdminKey(request, db)) return unauthorized();
  if (request.method === 'GET') {
    return json({ policyId: await getDefaultPolicyId(db) });
  }
  if (request.method !== 'PUT') {
    return json({ error: 'Method not allowed' }, 405, { Allow: 'GET, PUT' });
  }
  const parsed = await parsePolicyIdRequest(request);
  if (parsed.error) return json({ error: parsed.error }, parsed.status);
  if (parsed.policyId !== null && !await getActivePolicy(db, parsed.policyId)) {
    return json({ error: 'Polling policy not found' }, 404);
  }
  await setDefaultPolicy(db, parsed.policyId);
  return json({ policyId: parsed.policyId });
}

function formatVersionAndUpdateTime(configuration) {
  const timestamp = escape(configuration.updatedAt);
  return `Version ${configuration.version} · Updated <time datetime="${timestamp}">${timestamp}</time>`;
}

async function configurationList(db, error = '', name = '', source = '') {
  const configurations = await list(db);
  const items = configurations.map((configuration) => {
    const archived = configuration.archivedAt ? ' · Archived' : '';
    return `<li><a href="/configurations/${configuration.id}">${escape(configuration.name)}</a><br>${formatVersionAndUpdateTime(configuration)}${archived}</li>`;
  }).join('');
  return page('Configurations', `
    ${items ? `<ul>${items}</ul>` : '<p>No configurations yet.</p>'}
    <section><h2>Create a configuration</h2>
      ${error ? `<p role="alert">${escape(error)}</p>` : ''}
      <form method="post" action="/configurations">
        <label for="name">Name</label><input id="name" name="name" value="${escape(name)}" required>
        <label for="json">JSON</label><textarea id="json" name="json" rows="8" required>${escape(source)}</textarea>
        <button>Create configuration</button>
      </form>
    </section>
    <p><a href="/admin-key">Administrative API key</a></p>`, error ? 400 : 200);
}

async function jsonSourceError(db, source) {
  if (typeof source !== 'string') return 'Enter JSON.';
  try {
    JSON.parse(source);
  } catch {
    return 'Invalid JSON.';
  }
  if (!await validJson(db, '{"json":' + source + '}')) return 'JSON exceeds the nesting limit.';
  return '';
}

async function submitConfiguration(request, db) {
  const form = await request.formData();
  const name = form.get('name');
  const source = form.get('json');
  const error = await jsonSourceError(db, source);
  if (error) return configurationList(db, error, name ?? '', typeof source === 'string' ? source : '');
  const configuration = await create(db, name, source);
  return configuration
    ? redirect('/configurations/' + configuration.id)
    : configurationList(db, 'Name is required.', '', source);
}

function configurationDetail(configuration, {
  error = '', name = configuration.name, source = configuration.body, status = 200,
} = {}) {
  const archived = configuration.archivedAt
    ? ` · Archived <time datetime="${escape(configuration.archivedAt)}">${escape(configuration.archivedAt)}</time>`
    : '';
  const editing = configuration.archivedAt
    ? '<p>This configuration is archived and is no longer delivered to Devices.</p>'
    : `<form method="post" action="/configurations/${escape(configuration.id)}">
        <label for="edit-name">Name</label><input id="edit-name" name="name" value="${escape(name)}" required>
        <label for="edit-json">JSON</label><textarea id="edit-json" name="json" rows="8" required>${escape(source)}</textarea>
        <button>Update configuration</button>
      </form>`;
  const archiving = configuration.archivedAt
    ? ''
    : `<form method="post" action="/configurations/${escape(configuration.id)}/archive">
        <button>Archive configuration</button>
      </form>`;
  return page(configuration.name, `
    ${error ? `<p role="alert">${escape(error)}</p>` : ''}
    <p>${formatVersionAndUpdateTime(configuration)}${archived}</p><pre>${escape(configuration.body)}</pre>
    <section><h2>Edit configuration</h2>${editing}</section>
    ${archiving}`, status);
}

async function submitConfigurationUpdate(request, db, id) {
  const configuration = await read(db, id);
  if (!configuration) return page('Page not found', '', 404);
  if (configuration.archivedAt) {
    return configurationDetail(configuration, {
      error: 'Archived configurations cannot be edited', status: 409,
    });
  }
  let form;
  try {
    form = await request.formData();
  } catch {
    return configurationDetail(configuration, {
      error: 'Invalid form data', name: configuration.name, source: configuration.body, status: 400,
    });
  }
  const name = form.get('name');
  const source = form.get('json');
  const error = await jsonSourceError(db, source);
  if (error) {
    return configurationDetail(configuration, {
      error, name: name ?? '', source: typeof source === 'string' ? source : '', status: 400,
    });
  }
  if (typeof name !== 'string' || !name.trim()) {
    return configurationDetail(configuration, { error: 'Name is required.', name: '', source, status: 400 });
  }
  const updated = await update(db, id, name, source);
  return redirect('/configurations/' + updated.id);
}

async function archiveConfiguration(db, id) {
  return archiveRecord(db, id, configurationKind);
}

async function policyFormError(db, source) {
  if (typeof source !== 'string') return { error: 'Enter a Polling Policy JSON object.' };
  let parsed;
  try {
    parsed = JSON.parse(source);
  } catch {
    return { error: 'Invalid JSON.' };
  }
  if (!await validJson(db, '{"json":' + source + '}')) {
    return { error: 'JSON exceeds the nesting limit.' };
  }
  const result = validatePollingPolicy(parsed);
  return result.error ? { error: result.error + '.' } : {};
}

const policyExample = '{"baseIntervalMinutes":60,"windows":[{"start":"22:00","end":"07:00","intervalMinutes":240}]}';

async function pollingPolicyListPage(db, {
  error = '', name = '', source = '', status = 200,
} = {}) {
  const [policies, defaultPolicyId] = await Promise.all([
    list(db, pollingPolicyKind),
    getDefaultPolicyId(db),
  ]);
  const activePolicies = policies.filter((policy) => !policy.archivedAt);
  const items = policies.map((policy) => {
    const archived = policy.archivedAt ? ' · Archived' : '';
    const isDefault = policy.id === defaultPolicyId ? ' · Default' : '';
    return `<li><a href="/polling-policies/${escape(policy.id)}">${escape(policy.name)}</a><br>${formatVersionAndUpdateTime(policy)}${isDefault}${archived}</li>`;
  }).join('');
  const defaultOptions = activePolicies.map((policy) =>
    `<option value="${escape(policy.id)}"${policy.id === defaultPolicyId ? ' selected' : ''}>${escape(policy.name)}</option>`).join('');
  return page('Polling policies', `
    ${error ? `<p role="alert">${escape(error)}</p>` : ''}
    ${items ? `<ul>${items}</ul>` : '<p>No polling policies yet.</p>'}
    <section><h2>Default polling policy</h2>
      <form method="post" action="/polling-policies/default">
        <label>Policy <select name="policyId">
          <option value=""${defaultPolicyId ? '' : ' selected'}>No default policy</option>
          ${defaultOptions}
        </select></label>
        <button>Save default policy</button>
      </form>
    </section>
    <section><h2>Create a polling policy</h2>
      <form method="post" action="/polling-policies">
        <label for="policy-name">Name</label><input id="policy-name" name="name" value="${escape(name)}" required>
        <label for="policy-json">Policy JSON</label>
        <textarea id="policy-json" name="json" rows="8" required placeholder="${escape(policyExample)}">${escape(source)}</textarea>
        <p>Use <code>baseIntervalMinutes</code> and optional daily local-time <code>windows</code> with <code>start</code>, <code>end</code>, and <code>intervalMinutes</code>.</p>
        <button>Create polling policy</button>
      </form>
    </section>`, status);
}

function pollingPolicyDetail(policy, {
  error = '', name = policy.name, source = policy.body, status = 200,
} = {}) {
  const archived = policy.archivedAt
    ? ` · Archived <time datetime="${escape(policy.archivedAt)}">${escape(policy.archivedAt)}</time>`
    : '';
  const editing = policy.archivedAt
    ? '<p>This polling policy is archived and is no longer delivered to Devices.</p>'
    : `<form method="post" action="/polling-policies/${escape(policy.id)}">
        <label for="edit-policy-name">Name</label><input id="edit-policy-name" name="name" value="${escape(name)}" required>
        <label for="edit-policy-json">Policy JSON</label><textarea id="edit-policy-json" name="json" rows="8" required>${escape(source)}</textarea>
        <button>Update polling policy</button>
      </form>`;
  const archiving = policy.archivedAt
    ? ''
    : `<form method="post" action="/polling-policies/${escape(policy.id)}/archive">
        <button>Archive polling policy</button>
      </form>`;
  return page(policy.name, `
    ${error ? `<p role="alert">${escape(error)}</p>` : ''}
    <p>${formatVersionAndUpdateTime(policy)}${archived}</p><pre>${escape(policy.body)}</pre>
    <section><h2>Edit polling policy</h2>${editing}</section>
    ${archiving}`, status);
}

async function submitPollingPolicy(request, db) {
  let form;
  try {
    form = await request.formData();
  } catch {
    return pollingPolicyListPage(db, { error: 'Invalid form data', status: 400 });
  }
  const name = form.get('name');
  const source = form.get('json');
  const parsed = await policyFormError(db, source);
  if (parsed.error) {
    return pollingPolicyListPage(db, {
      error: parsed.error, name: name ?? '', source: typeof source === 'string' ? source : '', status: 400,
    });
  }
  const policy = await create(db, name, source, pollingPolicyKind);
  return policy
    ? redirect('/polling-policies/' + policy.id)
    : pollingPolicyListPage(db, {
      error: 'Name is required.', name: '', source: typeof source === 'string' ? source : '', status: 400,
    });
}

async function submitPollingPolicyUpdate(request, db, id) {
  const policy = await read(db, id, pollingPolicyKind);
  if (!policy) return page('Page not found', '', 404);
  if (policy.archivedAt) {
    return pollingPolicyDetail(policy, {
      error: 'Archived polling policies cannot be edited', status: 409,
    });
  }
  let form;
  try {
    form = await request.formData();
  } catch {
    return pollingPolicyDetail(policy, {
      error: 'Invalid form data', name: policy.name, source: policy.body, status: 400,
    });
  }
  const name = form.get('name');
  const source = form.get('json');
  const parsed = await policyFormError(db, source);
  if (parsed.error) {
    return pollingPolicyDetail(policy, {
      error: parsed.error, name: name ?? '', source: typeof source === 'string' ? source : '', status: 400,
    });
  }
  if (typeof name !== 'string' || !name.trim()) {
    return pollingPolicyDetail(policy, {
      error: 'Name is required.', name: '', source, status: 400,
    });
  }
  const updated = await update(db, id, name, source, pollingPolicyKind);
  return redirect('/polling-policies/' + updated.id);
}

async function submitDefaultPollingPolicy(form, db) {
  const rawPolicyId = form.get('policyId');
  const policyId = typeof rawPolicyId === 'string' && rawPolicyId ? rawPolicyId : null;
  if (policyId && !await getActivePolicy(db, policyId)) {
    return pollingPolicyListPage(db, { error: 'Polling policy not found', status: 404 });
  }
  await setDefaultPolicy(db, policyId);
  return redirect('/polling-policies');
}

async function submitDevicePollingPolicy(form, db, id) {
  const rawPolicyId = form.get('policyId');
  const policyId = typeof rawPolicyId === 'string' && rawPolicyId ? rawPolicyId : null;
  const result = await setDevicePolicy(db, id, policyId);
  if (result.error) return devicesPage(db, result.error, result.status);
  return redirect('/devices');
}

async function manageKey(request, db) {
  if (request.method === 'GET') {
    const active = await db.prepare('SELECT id FROM admin_key WHERE id = 1').first();
    return page('Administrative API key', `
      <p>${active ? 'A key is active.' : 'No key is active.'}</p>
      <form method="post">
        <button name="action" value="issue">${active ? 'Replace key' : 'Issue key'}</button>
        ${active ? '<button name="action" value="revoke">Revoke key</button>' : ''}
      </form>`);
  }
  const action = (await request.formData()).get('action');
  if (action === 'revoke') {
    await db.prepare('DELETE FROM admin_key WHERE id = 1').run();
    return redirect('/admin-key');
  }
  if (action !== 'issue') return page('Invalid key action', '', 400);
  const key = generateKey();
  await db.prepare('INSERT INTO admin_key (id, digest) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET digest = excluded.digest')
    .bind(await digest(key)).run();
  return page('Copy your administrative API key', `<p>This key appears only on this page.</p><pre>${key}</pre>
    <p><a href="/admin-key">Manage key</a></p>`);
}

async function adminKeyApi(request, db) {
  if (!await validAdminKey(request, db)) return unauthorized();
  if (request.method === 'POST') {
    const key = generateKey();
    await db.prepare(`INSERT INTO admin_key (id, digest) VALUES (1, ?)
      ON CONFLICT(id) DO UPDATE SET digest = excluded.digest`)
      .bind(await digest(key)).run();
    return json({ key }, 201);
  }
  if (request.method === 'DELETE') {
    await db.prepare('DELETE FROM admin_key WHERE id = 1').run();
    return new Response(null, { status: 204, headers });
  }
  return json({ error: 'Method not allowed' }, 405, { Allow: 'POST, DELETE' });
}

async function listDevices(db) {
  const [{ results: devices }, { results: assignments }, { results: policies }, defaultPolicyId] = await Promise.all([
    db.prepare(`SELECT id, name, last_contact AS lastContact,
      archived_at AS archivedAt, key_revoked_at AS keyRevokedAt,
      polling_policy_id AS pollingPolicyId
      FROM devices ORDER BY name, id`).all(),
    db.prepare(`
      SELECT a.device_id AS deviceId, a.id, a.configuration_id AS configurationId,
        c.name AS configurationName, c.version AS desiredVersion,
        a.applied_version AS appliedVersion, a.applied_at AS appliedAt
      FROM assignments a JOIN configurations c ON c.id = a.configuration_id
      WHERE a.removed_at IS NULL
      ORDER BY a.id
    `).all(),
    db.prepare(`
      SELECT id FROM configurations WHERE kind = '${pollingPolicyKind}' AND archived_at IS NULL
    `).all(),
    getDefaultPolicyId(db),
  ]);
  const activePolicyIds = new Set(policies.map(({ id }) => id));
  const effectivePolicyId = (device) => {
    const selected = activePolicyIds.has(device.pollingPolicyId) ? device.pollingPolicyId : null;
    return selected ?? (activePolicyIds.has(defaultPolicyId) ? defaultPolicyId : null);
  };
  return devices.map((device) => ({
    ...device,
    effectivePollingPolicyId: effectivePolicyId(device),
    assignments: assignments.filter(({ deviceId }) => deviceId === device.id)
      .map(({ deviceId, ...assignment }) => assignment),
  }));
}

async function registerDevice(db, name) {
  if (typeof name !== 'string' || !name.trim()) return null;
  const key = generateKey();
  const device = await db.prepare(`
    INSERT INTO devices (id, name, key_digest) VALUES (?, ?, ?)
    RETURNING id, name, last_contact AS lastContact
  `).bind(crypto.randomUUID(), name.trim(), await digest(key)).first();
  return { ...device, key };
}

async function assignConfiguration(db, deviceId, configurationId) {
  if (typeof deviceId !== 'string' || !deviceId || typeof configurationId !== 'string' || !configurationId) {
    return { error: 'Device and configuration are required', status: 400 };
  }
  const [device, configuration] = await Promise.all([
    db.prepare('SELECT id FROM devices WHERE id = ? AND archived_at IS NULL').bind(deviceId).first(),
    db.prepare(`SELECT id FROM configurations WHERE id = ? AND kind = '${configurationKind}'
      AND archived_at IS NULL`).bind(configurationId).first(),
  ]);
  if (!device || !configuration) {
    return { error: 'Device or configuration not found', status: 404 };
  }
  const existing = await db.prepare(
    'SELECT id, removed_at AS removedAt FROM assignments WHERE device_id = ? AND configuration_id = ?',
  ).bind(deviceId, configurationId).first();
  if (existing && !existing.removedAt) {
    return { error: 'Configuration is already assigned to this device', status: 409 };
  }
  const assignment = existing
    ? await db.prepare(`
      UPDATE assignments SET removed_at = NULL, applied_version = NULL, applied_at = NULL
      WHERE id = ? RETURNING id, device_id AS deviceId, configuration_id AS configurationId
    `).bind(existing.id).first()
    : await db.prepare(`
      INSERT INTO assignments (id, device_id, configuration_id)
      VALUES (?, ?, ?)
      RETURNING id, device_id AS deviceId, configuration_id AS configurationId
    `).bind(crypto.randomUUID(), deviceId, configurationId).first();
  return { assignment, status: 201 };
}

async function removeAssignment(db, id) {
  const now = new Date().toISOString();
  const removed = await db.prepare(`
    UPDATE assignments SET removed_at = ? WHERE id = ? AND removed_at IS NULL RETURNING id
  `).bind(now, id).first();
  if (removed) {
    await db.prepare(`
      UPDATE application_failures SET cleared_at = ?
      WHERE assignment_id = ? AND cleared_at IS NULL
    `).bind(now, id).run();
  }
  return removed;
}

async function assignmentApi(request, db, id) {
  if (!await validAdminKey(request, db)) return unauthorized();
  if (request.method !== 'DELETE') {
    return json({ error: 'Method not allowed' }, 405, { Allow: 'DELETE' });
  }
  const removed = await removeAssignment(db, id);
  if (!removed) return json({ error: 'Assignment not found' }, 404);
  return new Response(null, { status: 204, headers });
}

async function deviceAdministrationApi(request, db, pathname) {
  if (!await validAdminKey(request, db)) return unauthorized();
  const devices = pathname === '/api/devices';
  if (devices && request.method === 'GET') return json(await listDevices(db));
  if (request.method !== 'POST') {
    return json({ error: 'Method not allowed' }, 405, { Allow: devices ? 'GET, POST' : 'POST' });
  }
  let payload;
  try {
    payload = await request.json();
  } catch {
    return json({ error: 'Invalid JSON' }, 400);
  }
  if (devices) {
    const device = await registerDevice(db, payload?.name);
    return device ? json(device, 201) : json({ error: 'Name is required' }, 400);
  }
  const { assignment, error, status } = await assignConfiguration(db, payload?.deviceId, payload?.configurationId);
  return json(assignment ?? { error }, status);
}

async function deviceActionApi(request, db, id, action) {
  if (!await validAdminKey(request, db)) return unauthorized();
  const deviceColumns = `id, name, last_contact AS lastContact,
    archived_at AS archivedAt, key_revoked_at AS keyRevokedAt,
    polling_policy_id AS pollingPolicyId`;
  if (action === 'archive') {
    if (request.method !== 'POST') {
      return json({ error: 'Method not allowed' }, 405, { Allow: 'POST' });
    }
    const now = new Date().toISOString();
    const device = await db.prepare(`
      UPDATE devices
      SET archived_at = COALESCE(archived_at, ?1), key_revoked_at = COALESCE(key_revoked_at, ?1)
      WHERE id = ?2 RETURNING ${deviceColumns}
    `).bind(now, id).first();
    return device ? json(device) : json({ error: 'Device not found' }, 404);
  }
  if (request.method === 'POST') {
    const existing = await db.prepare('SELECT archived_at AS archivedAt FROM devices WHERE id = ?')
      .bind(id).first();
    if (!existing) return json({ error: 'Device not found' }, 404);
    if (existing.archivedAt) return json({ error: 'Device is archived' }, 409);
    const key = generateKey();
    await db.prepare('UPDATE devices SET key_digest = ?, key_revoked_at = NULL WHERE id = ?')
      .bind(await digest(key), id).run();
    return json({ id, key }, 201);
  }
  if (request.method === 'DELETE') {
    const now = new Date().toISOString();
    const revoked = await db.prepare(`
      UPDATE devices SET key_revoked_at = COALESCE(key_revoked_at, ?)
      WHERE id = ? RETURNING id
    `).bind(now, id).first();
    if (!revoked) return json({ error: 'Device not found' }, 404);
    return new Response(null, { status: 204, headers });
  }
  return json({ error: 'Method not allowed' }, 405, { Allow: 'POST, DELETE' });
}

async function devicePollingPolicyApi(request, db, id) {
  if (!await validAdminKey(request, db)) return unauthorized();
  if (request.method !== 'PUT') {
    return json({ error: 'Method not allowed' }, 405, { Allow: 'PUT' });
  }
  const parsed = await parsePolicyIdRequest(request);
  if (parsed.error) return json({ error: parsed.error }, parsed.status);
  const result = await setDevicePolicy(db, id, parsed.policyId);
  return result.error
    ? json({ error: result.error }, result.status)
    : json(result);
}

async function authenticateAndTouchDevice(request, db) {
  const key = bearerKey(request);
  if (!key) return null;
  const now = new Date().toISOString();
  return db.prepare(`
    UPDATE devices SET last_contact = MAX(COALESCE(last_contact, ?1), ?1)
    WHERE key_digest = ?2 AND archived_at IS NULL AND key_revoked_at IS NULL
    RETURNING id, polling_policy_id AS pollingPolicyId
  `).bind(now, await digest(key)).first();
}

async function deviceAssignmentsApi(request, db) {
  const device = await authenticateAndTouchDevice(request, db);
  if (!device) return unauthorized();
  if (request.method !== 'GET') {
    return json({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
  }
  const { results } = await db.prepare(`
    SELECT a.id AS assignmentId, c.id, c.name, c.version, c.updated_at AS updatedAt, c.body
    FROM assignments a JOIN configurations c ON c.id = a.configuration_id
    WHERE a.device_id = ? AND a.removed_at IS NULL AND c.archived_at IS NULL
    ORDER BY a.id
  `).bind(device.id).all();
  const assignments = results.map(({ assignmentId, ...configuration }) =>
    '{"id":' + JSON.stringify(assignmentId) + ',"configuration":' + configurationJson(configuration) + '}');
  const policy = await getActivePolicy(db, device.pollingPolicyId)
    ?? await getActivePolicy(db, await getDefaultPolicyId(db));
  const policyJson = policy
    ? '{"id":' + JSON.stringify(policy.id) + ',"name":' + JSON.stringify(policy.name)
      + ',"version":' + policy.version + ',"updatedAt":' + JSON.stringify(policy.updatedAt)
      + ',"json":' + policy.body + '}'
    : 'null';
  const payload = '{"assignments":[' + assignments.join(',') + '],"pollingPolicy":' + policyJson + '}';
  const etag = '"' + await digest(payload) + '"';
  const ifNoneMatch = request.headers.get('if-none-match');
  if (ifNoneMatch?.split(',').some((value) => value.trim() === etag)) {
    return new Response(null, { status: 304, headers: { ...headers, ETag: etag } });
  }
  return new Response(payload, {
    headers: { ...headers, 'Content-Type': 'application/json', ETag: etag },
  });
}

async function purgeExpiredFailures(db, now) {
  const cutoff = new Date(Date.parse(now) - failureRetentionMs).toISOString();
  await db.prepare(`
    DELETE FROM failure_attempts
    WHERE failure_id IN (
      SELECT id FROM application_failures
      WHERE cleared_at IS NOT NULL AND last_at < ?
    )
  `).bind(cutoff).run();
  await db.prepare(`
    DELETE FROM application_failures
    WHERE cleared_at IS NOT NULL AND last_at < ?
  `).bind(cutoff).run();
}

async function listFailures(db) {
  await purgeExpiredFailures(db, new Date().toISOString());
  const { results } = await db.prepare(`
    SELECT ${failureColumns('f.')}, a.device_id AS deviceId, d.name AS deviceName,
      c.id AS configurationId, c.name AS configurationName
    FROM application_failures f
    JOIN assignments a ON a.id = f.assignment_id
    JOIN devices d ON d.id = a.device_id
    JOIN configurations c ON c.id = a.configuration_id
    ORDER BY f.last_at DESC, f.id
  `).all();
  return results;
}

function shortDiagnostic(value, maxLength, pattern) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  if (pattern && !pattern.test(trimmed)) return null;
  return trimmed;
}

function failurePayload(payload) {
  const code = shortDiagnostic(payload?.code, 64, /^[A-Za-z0-9][A-Za-z0-9._-]*$/);
  if (!code) return { error: 'Expected a short diagnostic code' };
  const message = shortDiagnostic(payload?.message, 200);
  if (!message) return { error: 'Expected a short diagnostic message' };
  const attemptId = shortDiagnostic(payload?.attemptId, 128);
  if (!attemptId) return { error: 'Expected an attemptId' };
  return { code, message, attemptId };
}

async function deviceReportContext(request, db, assignmentId) {
  const device = await authenticateAndTouchDevice(request, db);
  if (!device) return { response: unauthorized() };
  if (request.method !== 'POST') {
    return { response: json({ error: 'Method not allowed' }, 405, { Allow: 'POST' }) };
  }
  let payload;
  try {
    payload = await request.json();
  } catch {
    return { response: json({ error: 'Invalid JSON' }, 400) };
  }
  const version = payload?.version;
  if (!Number.isInteger(version) || version < 1) {
    return { response: json({ error: 'Expected a positive integer version' }, 400) };
  }
  const assignment = await db.prepare(`
    SELECT c.version AS desiredVersion
    FROM assignments a JOIN configurations c ON c.id = a.configuration_id
    WHERE a.id = ? AND a.device_id = ?
  `).bind(assignmentId, device.id).first();
  if (!assignment) return { response: json({ error: 'Assignment not found' }, 404) };
  if (version > assignment.desiredVersion) {
    return { response: json({ error: 'Version exceeds the current configuration version' }, 400) };
  }
  return { device, payload, version };
}

async function reportFailureApi(request, db, assignmentId) {
  const context = await deviceReportContext(request, db, assignmentId);
  if (context.response) return context.response;
  const { payload, version } = context;
  const parsed = failurePayload(payload);
  if (parsed.error) return json({ error: parsed.error }, 400);
  const { code, message, attemptId } = parsed;
  const now = new Date().toISOString();
  await purgeExpiredFailures(db, now);
  const prior = await db.prepare(`
    SELECT ${failureColumns('f.')}
    FROM failure_attempts t JOIN application_failures f ON f.id = t.failure_id
    WHERE t.assignment_id = ? AND t.attempt_id = ?
  `).bind(assignmentId, attemptId).first();
  if (prior) {
    if (prior.version !== version || prior.code !== code || prior.message !== message) {
      return json({ error: 'attemptId already used for a different failure report' }, 409);
    }
    return json(prior);
  }
  const existing = await db.prepare(`
    SELECT id FROM application_failures
    WHERE assignment_id = ? AND configuration_version = ? AND code = ? AND message = ?
      AND cleared_at IS NULL
  `).bind(assignmentId, version, code, message).first();
  const failure = existing
    ? await db.prepare(`
      UPDATE application_failures SET last_at = ?, attempt_count = attempt_count + 1
      WHERE id = ? RETURNING ${failureColumns()}
    `).bind(now, existing.id).first()
    : await db.prepare(`
      INSERT INTO application_failures
        (id, assignment_id, configuration_version, code, message, first_at, last_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      RETURNING ${failureColumns()}
    `).bind(crypto.randomUUID(), assignmentId, version, code, message, now, now).first();
  await db.prepare(`
    INSERT INTO failure_attempts (assignment_id, attempt_id, failure_id) VALUES (?, ?, ?)
  `).bind(assignmentId, attemptId, failure.id).run();
  return json(failure);
}

async function failuresApi(request, db) {
  if (!await validAdminKey(request, db)) return unauthorized();
  if (request.method !== 'GET') {
    return json({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
  }
  return json(await listFailures(db));
}

async function reportAppliedApi(request, db, assignmentId) {
  const context = await deviceReportContext(request, db, assignmentId);
  if (context.response) return context.response;
  const { version } = context;
  const now = new Date().toISOString();
  await db.prepare(`
    UPDATE assignments SET applied_version = ?, applied_at = ?
    WHERE id = ? AND (applied_version IS NULL OR applied_version < ?)
  `).bind(version, now, assignmentId, version).run();
  await db.prepare(`
    UPDATE application_failures SET cleared_at = ?
    WHERE assignment_id = ? AND cleared_at IS NULL AND configuration_version <= ?
  `).bind(now, assignmentId, version).run();
  const state = await db.prepare(`
    SELECT applied_version AS appliedVersion, applied_at AS appliedAt
    FROM assignments WHERE id = ?
  `).bind(assignmentId).first();
  return json({ id: assignmentId, ...state });
}

function formatFailureDetails(failure) {
  const cleared = failure.clearedAt
    ? ` · Cleared <time datetime="${escape(failure.clearedAt)}">${escape(failure.clearedAt)}</time>`
    : '';
  return `<code>${escape(failure.code)}</code> ${escape(failure.message)}
    (version ${failure.version}, ${failure.count} attempt${failure.count === 1 ? '' : 's'},
    first <time datetime="${escape(failure.firstAt)}">${escape(failure.firstAt)}</time>,
    last <time datetime="${escape(failure.lastAt)}">${escape(failure.lastAt)}</time>${cleared})`;
}

function formatFailureHistory(failure) {
  return `${escape(failure.deviceName)} ·
    <a href="/configurations/${escape(failure.configurationId)}">${escape(failure.configurationName)}</a> ·
    ${formatFailureDetails(failure)}`;
}

async function devicesPage(db, error = '', status = 200) {
  const [devices, configurations, policies, defaultPolicyId, { results: assignments }] = await Promise.all([
    listDevices(db),
    list(db),
    list(db, pollingPolicyKind),
    getDefaultPolicyId(db),
    db.prepare(`
      SELECT a.device_id AS deviceId, a.id AS assignmentId, c.id, c.name, c.version AS desiredVersion,
        a.applied_version AS appliedVersion, a.applied_at AS appliedAt
      FROM assignments a JOIN configurations c ON c.id = a.configuration_id
      WHERE a.removed_at IS NULL
      ORDER BY c.name, c.id
    `).all(),
  ]);
  const failures = await listFailures(db);
  const policyById = new Map(policies.map((policy) => [policy.id, policy]));
  const activePolicies = policies.filter((policy) => !policy.archivedAt);
  const defaultPolicy = defaultPolicyId ? policyById.get(defaultPolicyId) : null;
  const policyLabel = (id) => {
    const policy = policyById.get(id);
    return policy ? `${policy.name} (version ${policy.version})` : 'None';
  };
  const assignedByDevice = groupBy(assignments, (assignment) => assignment.deviceId);
  const activeByAssignment = groupBy(
    failures.filter((failure) => !failure.clearedAt),
    (failure) => failure.assignmentId,
  );
  const contact = (device) => device.lastContact
    ? `<time datetime="${escape(device.lastContact)}">${escape(device.lastContact)}</time>` : 'Never';
  const assignedList = (device, removable) => {
    const assigned = assignedByDevice.get(device.id) ?? [];
    if (!assigned.length) return '<p>No configurations assigned.</p>';
    const links = assigned.map(({ id, assignmentId, name, desiredVersion, appliedVersion, appliedAt }) => {
      const applied = appliedVersion == null
        ? 'Not applied yet'
        : `Applied version ${appliedVersion} at <time datetime="${escape(appliedAt)}">${escape(appliedAt)}</time>`;
      const current = (activeByAssignment.get(assignmentId) ?? [])
        .map((failure) => `<br>Current failure: ${formatFailureDetails(failure)}`).join('');
      const remove = removable
        ? `<form method="post" action="/assignments/${escape(assignmentId)}/remove">
            <button>Remove assignment</button>
          </form>` : '';
      return `<li><a href="/configurations/${escape(id)}">${escape(name)}</a><br>Desired version ${desiredVersion} · ${applied}${current}${remove}</li>`;
    }).join('');
    return `<ul aria-label="Assigned configurations">${links}</ul>`;
  };
  const activeDevices = devices.filter((device) => !device.archivedAt);
  const archivedDevices = devices.filter((device) => device.archivedAt);
  const items = activeDevices.map((device) => {
    const assignedIds = new Set((assignedByDevice.get(device.id) ?? []).map(({ id }) => id));
    const options = configurations.filter(({ id, archivedAt }) => !archivedAt && !assignedIds.has(id))
      .map(({ id, name }) => `<option value="${escape(id)}">${escape(name)}</option>`).join('');
    const keyStatus = device.keyRevokedAt ? 'Revoked' : 'Active';
    const selectedPolicy = device.pollingPolicyId
      ? policyLabel(device.pollingPolicyId)
      : `Default (${defaultPolicy?.name ?? 'None'})`;
    const effectivePolicy = device.effectivePollingPolicyId
      ? policyLabel(device.effectivePollingPolicyId) : 'None';
    const policyOptions = activePolicies.map((policy) =>
      `<option value="${escape(policy.id)}"${policy.id === device.pollingPolicyId ? ' selected' : ''}>${escape(policyLabel(policy.id))}</option>`).join('');
    return `
    <section>
      <h2>${escape(device.name)}</h2>
      <p>Last Contact: ${contact(device)} · Key: ${keyStatus}</p>
      <p>Polling policy: ${escape(selectedPolicy)} · Effective: ${escape(effectivePolicy)}</p>
      <form method="post" action="/devices/${escape(device.id)}/polling-policy">
        <label>Polling policy <select name="policyId">
          <option value=""${device.pollingPolicyId ? '' : ' selected'}>Use default (${escape(defaultPolicy?.name ?? 'None')})</option>
          ${policyOptions}
        </select></label>
        <button>Set polling policy</button>
      </form>
      ${assignedList(device, true)}
      ${options ? `
        <form method="post" action="/assignments">
          <input type="hidden" name="deviceId" value="${escape(device.id)}">
          <label>Configuration <select name="configurationId" required>${options}</select></label>
          <button>Assign configuration</button>
        </form>` : ''}
      <form method="post" action="/devices/${escape(device.id)}/key">
        <button name="action" value="replace">${device.keyRevokedAt ? 'Issue new key' : 'Replace key'}</button>
        ${device.keyRevokedAt ? '' : '<button name="action" value="revoke">Revoke key</button>'}
      </form>
      <form method="post" action="/devices/${escape(device.id)}/archive">
        <button>Archive device</button>
      </form>
    </section>`;
  }).join('');
  const archivedItems = archivedDevices.map((device) => `
    <section>
      <h2>${escape(device.name)}</h2>
      <p>Archived <time datetime="${escape(device.archivedAt)}">${escape(device.archivedAt)}</time> · Last Contact: ${contact(device)}</p>
      ${assignedList(device, false)}
    </section>`).join('');
  const history = failures.map((failure) =>
    `<li>${formatFailureHistory(failure)}</li>`).join('');
  return page('Devices', `
    ${error ? `<p role="alert">${escape(error)}</p>` : ''}
    ${items || '<p>No devices registered.</p>'}
    ${archivedItems ? `<section><h2>Archived devices</h2>${archivedItems}</section>` : ''}
    <section><h2>Application failure history</h2>
      ${history ? `<ul>${history}</ul>` : '<p>No application failures recorded.</p>'}
    </section>
    <section><h2>Register a device</h2>
      <form method="post" action="/devices">
        <label for="device-name">Name</label><input id="device-name" name="name" required>
        <button>Register device</button>
      </form>
    </section>`, status);
}

async function submitDevice(form, db) {
  const device = await registerDevice(db, form.get('name'));
  if (!device) return devicesPage(db, 'Name is required', 400);
  return page('Copy your device key', `
    <p>Save the key for ${escape(device.name)}. It appears only on this page.</p>
    <pre>${device.key}</pre><p><a href="/devices">Back to devices</a></p>`, 201);
}

async function submitAssignment(form, db) {
  const { error, status } = await assignConfiguration(db, form.get('deviceId'), form.get('configurationId'));
  return error ? devicesPage(db, error, status) : redirect('/devices');
}

async function submitAssignmentRemoval(db, id) {
  const removed = await removeAssignment(db, id);
  return removed ? redirect('/devices') : devicesPage(db, 'Assignment not found', 404);
}

async function submitDeviceKey(form, db, id) {
  const action = form.get('action');
  if (action === 'revoke') {
    const now = new Date().toISOString();
    const revoked = await db.prepare(`
      UPDATE devices SET key_revoked_at = COALESCE(key_revoked_at, ?)
      WHERE id = ? RETURNING id
    `).bind(now, id).first();
    return revoked ? redirect('/devices') : devicesPage(db, 'Device not found', 404);
  }
  if (action !== 'replace') return devicesPage(db, 'Invalid key action', 400);
  const existing = await db.prepare('SELECT archived_at AS archivedAt FROM devices WHERE id = ?')
    .bind(id).first();
  if (!existing) return devicesPage(db, 'Device not found', 404);
  if (existing.archivedAt) return devicesPage(db, 'Device is archived', 409);
  const key = generateKey();
  const device = await db.prepare(`
    UPDATE devices SET key_digest = ?, key_revoked_at = NULL WHERE id = ? RETURNING name
  `).bind(await digest(key), id).first();
  return page('Copy your device key', `
    <p>Save the new key for ${escape(device.name)}. It appears only on this page.</p>
    <pre>${key}</pre><p><a href="/devices">Back to devices</a></p>`);
}

async function archiveDevice(db, id) {
  const now = new Date().toISOString();
  return db.prepare(`
    UPDATE devices
    SET archived_at = COALESCE(archived_at, ?1), key_revoked_at = COALESCE(key_revoked_at, ?1)
    WHERE id = ?2 RETURNING id
  `).bind(now, id).first();
}

async function route(request, db) {
  const { pathname, origin } = new URL(request.url);
  if (pathname === '/api/admin-key') return adminKeyApi(request, db);
  if (pathname === '/api/polling-policies/default') return defaultPollingPolicyApi(request, db);
  const pollingPolicyArchive = pathname.match(/^\/api\/polling-policies\/([\w-]+)\/archive$/);
  if (pollingPolicyArchive) return archivePollingPolicyApi(request, db, pollingPolicyArchive[1]);
  const pollingPolicyEndpoint = pathname.match(/^\/api\/polling-policies(?:\/([\w-]+))?$/);
  if (pollingPolicyEndpoint) return pollingPoliciesApi(request, db, pollingPolicyEndpoint[1]);
  const configurationArchive = pathname.match(/^\/api\/configurations\/([\w-]+)\/archive$/);
  if (configurationArchive) return archiveConfigurationApi(request, db, configurationArchive[1]);
  const endpoint = pathname.match(/^\/api\/configurations(?:\/([\w-]+))?$/);
  if (endpoint) return api(request, db, endpoint[1]);
  if (pathname === '/api/device/assignments') return deviceAssignmentsApi(request, db);
  const applied = pathname.match(/^\/api\/device\/assignments\/([\w-]+)\/applied$/);
  if (applied) return reportAppliedApi(request, db, applied[1]);
  const failed = pathname.match(/^\/api\/device\/assignments\/([\w-]+)\/failed$/);
  if (failed) return reportFailureApi(request, db, failed[1]);
  if (pathname === '/api/failures') return failuresApi(request, db);
  if (pathname === '/api/devices' || pathname === '/api/assignments') {
    return deviceAdministrationApi(request, db, pathname);
  }
  const assignmentEndpoint = pathname.match(/^\/api\/assignments\/([\w-]+)$/);
  if (assignmentEndpoint) return assignmentApi(request, db, assignmentEndpoint[1]);
  const deviceAction = pathname.match(/^\/api\/devices\/([\w-]+)\/(archive|key)$/);
  if (deviceAction) return deviceActionApi(request, db, deviceAction[1], deviceAction[2]);
  const devicePolicy = pathname.match(/^\/api\/devices\/([\w-]+)\/polling-policy$/);
  if (devicePolicy) return devicePollingPolicyApi(request, db, devicePolicy[1]);
  // Sites' owner-private policy admits only the owner as a signed-in visitor.
  if (!request.headers.get('oai-authenticated-user-id')) {
    if (request.method === 'GET' && pathname === '/') {
      return page('Sign in', '<a href="/signin-with-chatgpt?return_to=%2F" target="_top">Continue with ChatGPT</a>', 401);
    }
    return page('Unauthorized', '', 401);
  }
  if (request.method === 'POST') {
    // Referrer-Policy can make Origin null on native form submissions.
    const fetchSite = request.headers.get('sec-fetch-site');
    const sameOrigin = fetchSite === null
      ? request.headers.get('origin') === origin
      : fetchSite === 'same-origin';
    if (!sameOrigin) return page('Forbidden', '', 403);
  }
  if (pathname === '/devices' && request.method === 'GET') return devicesPage(db);
  if (request.method === 'POST' && (pathname === '/devices' || pathname === '/assignments')) {
    let form;
    try {
      form = await request.formData();
    } catch {
      return devicesPage(db, 'Invalid form data', 400);
    }
    return pathname === '/devices' ? submitDevice(form, db) : submitAssignment(form, db);
  }
  const assignmentRemoval = pathname.match(/^\/assignments\/([\w-]+)\/remove$/);
  if (assignmentRemoval && request.method === 'POST') {
    return submitAssignmentRemoval(db, assignmentRemoval[1]);
  }
  const deviceKey = pathname.match(/^\/devices\/([\w-]+)\/key$/);
  if (deviceKey && request.method === 'POST') {
    let form;
    try {
      form = await request.formData();
    } catch {
      return devicesPage(db, 'Invalid form data', 400);
    }
    return submitDeviceKey(form, db, deviceKey[1]);
  }
  const deviceArchive = pathname.match(/^\/devices\/([\w-]+)\/archive$/);
  if (deviceArchive && request.method === 'POST') {
    const archived = await archiveDevice(db, deviceArchive[1]);
    return archived ? redirect('/devices') : devicesPage(db, 'Device not found', 404);
  }
  const devicePolicyForm = pathname.match(/^\/devices\/([\w-]+)\/polling-policy$/);
  if (devicePolicyForm && request.method === 'POST') {
    let form;
    try {
      form = await request.formData();
    } catch {
      return devicesPage(db, 'Invalid form data', 400);
    }
    return submitDevicePollingPolicy(form, db, devicePolicyForm[1]);
  }
  if (pathname === '/polling-policies' && request.method === 'GET') {
    return pollingPolicyListPage(db);
  }
  if (pathname === '/polling-policies' && request.method === 'POST') {
    return submitPollingPolicy(request, db);
  }
  if (pathname === '/polling-policies/default' && request.method === 'POST') {
    let form;
    try {
      form = await request.formData();
    } catch {
      return pollingPolicyListPage(db, { error: 'Invalid form data', status: 400 });
    }
    return submitDefaultPollingPolicy(form, db);
  }
  const pollingPolicyArchiveForm = pathname.match(/^\/polling-policies\/([\w-]+)\/archive$/);
  if (pollingPolicyArchiveForm && request.method === 'POST') {
    const archived = await archivePollingPolicy(db, pollingPolicyArchiveForm[1]);
    return archived
      ? redirect('/polling-policies/' + archived.id)
      : page('Page not found', '', 404);
  }
  const policyPath = pathname.match(/^\/polling-policies\/([\w-]+)$/);
  if (policyPath && request.method === 'GET') {
    const policy = await read(db, policyPath[1], pollingPolicyKind);
    if (policy) return pollingPolicyDetail(policy);
  }
  if (policyPath && request.method === 'POST') {
    return submitPollingPolicyUpdate(request, db, policyPath[1]);
  }
  if (pathname === '/admin-key' && ['GET', 'POST'].includes(request.method)) return manageKey(request, db);
  if (pathname === '/configurations' && request.method === 'POST') return submitConfiguration(request, db);
  if (pathname === '/' && request.method === 'GET') return configurationList(db);
  const configurationArchiveForm = pathname.match(/^\/configurations\/([\w-]+)\/archive$/);
  if (configurationArchiveForm && request.method === 'POST') {
    const archived = await archiveConfiguration(db, configurationArchiveForm[1]);
    return archived
      ? redirect('/configurations/' + archived.id)
      : page('Page not found', '', 404);
  }
  const detail = pathname.match(/^\/configurations\/([\w-]+)$/);
  if (detail && request.method === 'GET') {
    const configuration = await read(db, detail[1]);
    if (configuration) return configurationDetail(configuration);
  }
  if (detail && request.method === 'POST') return submitConfigurationUpdate(request, db, detail[1]);
  return page('Page not found', '', 404);
}

export default {
  async fetch(request, env) {
    try {
      return await route(request, env.DB);
    } catch {
      return new URL(request.url).pathname.startsWith('/api/')
        ? json({ error: 'Request failed' }, 500)
        : page('Request failed', '<p>Try again.</p>', 500);
    }
  },
};
