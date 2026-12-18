const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const columns = 'id, name, version, updated_at AS updatedAt';
const failureColumns = `f.id, f.assignment_id AS assignmentId,
  f.configuration_version AS version, f.code, f.message,
  f.first_at AS firstAt, f.last_at AS lastAt,
  f.attempt_count AS count, f.cleared_at AS clearedAt`;
const failureRetentionMs = 30 * 24 * 60 * 60 * 1000;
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
<body><header><nav aria-label="Main"><a href="/">Config Relay</a> · <a href="/devices">Devices</a></nav></header><main><h1>${escape(title)}</h1>${content}</main></body></html>`, {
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

async function list(db) {
  const { results } = await db.prepare(
    `SELECT ${columns} FROM configurations ORDER BY updated_at DESC, id`,
  ).all();
  return results;
}

async function read(db, id) {
  return db.prepare(`SELECT ${columns}, body FROM configurations WHERE id = ?`).bind(id).first();
}

async function validJson(db, source) {
  const { valid } = await db.prepare('SELECT json_valid(?) AS valid').bind(source).first();
  return valid === 1;
}

async function create(db, name, body) {
  if (typeof name !== 'string' || !name.trim()) return null;
  return db.prepare(`INSERT INTO configurations (id, name, body, updated_at) VALUES (?, ?, ?, ?)
    RETURNING ${columns}, body`)
    .bind(crypto.randomUUID(), name.trim(), body, new Date().toISOString()).first();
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

async function update(db, id, name, body) {
  return db.prepare(`UPDATE configurations
    SET name = COALESCE(?, name), body = ?, version = version + 1, updated_at = ?
    WHERE id = ?
    RETURNING ${columns}, body`)
    .bind(name === undefined ? null : name.trim(), body, new Date().toISOString(), id).first();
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
    const configuration = await update(db, id, payload.name, body);
    return configuration
      ? configurationResponse(configuration)
      : json({ error: 'Configuration not found' }, 404);
  }
  return json({ error: 'Method not allowed' }, 405, { Allow: id ? 'GET, PUT' : 'GET, POST' });
}

function formatVersionAndUpdateTime(configuration) {
  const timestamp = escape(configuration.updatedAt);
  return `Version ${configuration.version} · Updated <time datetime="${timestamp}">${timestamp}</time>`;
}

async function configurationList(db, error = '', name = '', source = '') {
  const configurations = await list(db);
  const items = configurations.map((configuration) =>
    `<li><a href="/configurations/${configuration.id}">${escape(configuration.name)}</a><br>${formatVersionAndUpdateTime(configuration)}</li>`).join('');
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
  return page(configuration.name, `
    ${error ? `<p role="alert">${escape(error)}</p>` : ''}
    <p>${formatVersionAndUpdateTime(configuration)}</p><pre>${escape(configuration.body)}</pre>
    <section><h2>Edit configuration</h2>
      <form method="post" action="/configurations/${escape(configuration.id)}">
        <label for="edit-name">Name</label><input id="edit-name" name="name" value="${escape(name)}" required>
        <label for="edit-json">JSON</label><textarea id="edit-json" name="json" rows="8" required>${escape(source)}</textarea>
        <button>Update configuration</button>
      </form>
    </section>`, status);
}

async function submitConfigurationUpdate(request, db, id) {
  const configuration = await read(db, id);
  if (!configuration) return page('Page not found', '', 404);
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

async function listDevices(db) {
  const [{ results: devices }, { results: assignments }] = await Promise.all([
    db.prepare('SELECT id, name, last_contact AS lastContact FROM devices ORDER BY name, id').all(),
    db.prepare(`
      SELECT a.device_id AS deviceId, a.id, a.configuration_id AS configurationId,
        c.name AS configurationName, c.version AS desiredVersion,
        a.applied_version AS appliedVersion, a.applied_at AS appliedAt
      FROM assignments a JOIN configurations c ON c.id = a.configuration_id
      ORDER BY a.id
    `).all(),
  ]);
  return devices.map((device) => ({
    ...device,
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
  const assignment = await db.prepare(`
    INSERT INTO assignments (id, device_id, configuration_id)
    SELECT ?, d.id, c.id FROM devices d CROSS JOIN configurations c
    WHERE d.id = ? AND c.id = ?
    ON CONFLICT(device_id, configuration_id) DO NOTHING
    RETURNING id, device_id AS deviceId, configuration_id AS configurationId
  `).bind(crypto.randomUUID(), deviceId, configurationId).first();
  if (assignment) return { assignment, status: 201 };
  const existing = await db.prepare(
    'SELECT id FROM assignments WHERE device_id = ? AND configuration_id = ?',
  ).bind(deviceId, configurationId).first();
  return existing
    ? { error: 'Configuration is already assigned to this device', status: 409 }
    : { error: 'Device or configuration not found', status: 404 };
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

async function authenticateAndTouchDevice(request, db) {
  const key = bearerKey(request);
  if (!key) return null;
  const now = new Date().toISOString();
  return db.prepare(`
    UPDATE devices SET last_contact = MAX(COALESCE(last_contact, ?1), ?1)
    WHERE key_digest = ?2 RETURNING id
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
    WHERE a.device_id = ? ORDER BY a.id
  `).bind(device.id).all();
  const assignments = results.map(({ assignmentId, ...configuration }) =>
    '{"id":' + JSON.stringify(assignmentId) + ',"configuration":' + configurationJson(configuration) + '}');
  const payload = '[' + assignments.join(',') + ']';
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
    WHERE failure_id IN (SELECT id FROM application_failures WHERE last_at < ?)
  `).bind(cutoff).run();
  await db.prepare('DELETE FROM application_failures WHERE last_at < ?').bind(cutoff).run();
}

async function listFailures(db) {
  await purgeExpiredFailures(db, new Date().toISOString());
  const { results } = await db.prepare(`
    SELECT ${failureColumns}, a.device_id AS deviceId, d.name AS deviceName,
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

async function reportFailureApi(request, db, assignmentId) {
  const device = await authenticateAndTouchDevice(request, db);
  if (!device) return unauthorized();
  if (request.method !== 'POST') {
    return json({ error: 'Method not allowed' }, 405, { Allow: 'POST' });
  }
  let payload;
  try {
    payload = await request.json();
  } catch {
    return json({ error: 'Invalid JSON' }, 400);
  }
  const version = payload?.version;
  if (!Number.isInteger(version) || version < 1) {
    return json({ error: 'Expected a positive integer version' }, 400);
  }
  const code = shortDiagnostic(payload?.code, 64, /^[A-Za-z0-9][A-Za-z0-9._-]*$/);
  if (!code) return json({ error: 'Expected a short diagnostic code' }, 400);
  const message = shortDiagnostic(payload?.message, 200);
  if (!message) return json({ error: 'Expected a short diagnostic message' }, 400);
  const attemptId = shortDiagnostic(payload?.attemptId, 128);
  if (!attemptId) return json({ error: 'Expected an attemptId' }, 400);
  const assignment = await db.prepare(`
    SELECT c.version AS desiredVersion
    FROM assignments a JOIN configurations c ON c.id = a.configuration_id
    WHERE a.id = ? AND a.device_id = ?
  `).bind(assignmentId, device.id).first();
  if (!assignment) return json({ error: 'Assignment not found' }, 404);
  if (version > assignment.desiredVersion) {
    return json({ error: 'Version exceeds the current configuration version' }, 400);
  }
  const now = new Date().toISOString();
  await purgeExpiredFailures(db, now);
  const prior = await db.prepare(`
    SELECT ${failureColumns}
    FROM failure_attempts t JOIN application_failures f ON f.id = t.failure_id
    WHERE t.attempt_id = ?
  `).bind(attemptId).first();
  if (prior) {
    if (prior.assignmentId !== assignmentId) {
      return json({ error: 'attemptId already used for another assignment' }, 409);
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
      WHERE id = ? RETURNING ${failureColumns.replaceAll('f.', '')}
    `).bind(now, existing.id).first()
    : await db.prepare(`
      INSERT INTO application_failures
        (id, assignment_id, configuration_version, code, message, first_at, last_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      RETURNING ${failureColumns.replaceAll('f.', '')}
    `).bind(crypto.randomUUID(), assignmentId, version, code, message, now, now).first();
  await db.prepare('INSERT INTO failure_attempts (attempt_id, failure_id) VALUES (?, ?)')
    .bind(attemptId, failure.id).run();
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
  const device = await authenticateAndTouchDevice(request, db);
  if (!device) return unauthorized();
  if (request.method !== 'POST') {
    return json({ error: 'Method not allowed' }, 405, { Allow: 'POST' });
  }
  let payload;
  try {
    payload = await request.json();
  } catch {
    return json({ error: 'Invalid JSON' }, 400);
  }
  const version = payload?.version;
  if (!Number.isInteger(version) || version < 1) {
    return json({ error: 'Expected a positive integer version' }, 400);
  }
  const assignment = await db.prepare(`
    SELECT c.version AS desiredVersion
    FROM assignments a JOIN configurations c ON c.id = a.configuration_id
    WHERE a.id = ? AND a.device_id = ?
  `).bind(assignmentId, device.id).first();
  if (!assignment) return json({ error: 'Assignment not found' }, 404);
  if (version > assignment.desiredVersion) {
    return json({ error: 'Version exceeds the current configuration version' }, 400);
  }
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

function formatFailure(failure, includeTarget = false) {
  const target = includeTarget
    ? `${escape(failure.deviceName)} · <a href="/configurations/${escape(failure.configurationId)}">${escape(failure.configurationName)}</a> · `
    : '';
  const cleared = failure.clearedAt
    ? ` · Cleared <time datetime="${escape(failure.clearedAt)}">${escape(failure.clearedAt)}</time>`
    : '';
  return `${target}<code>${escape(failure.code)}</code> ${escape(failure.message)}
    (version ${failure.version}, ${failure.count} attempt${failure.count === 1 ? '' : 's'},
    first <time datetime="${escape(failure.firstAt)}">${escape(failure.firstAt)}</time>,
    last <time datetime="${escape(failure.lastAt)}">${escape(failure.lastAt)}</time>${cleared})`;
}

async function devicesPage(db, error = '', status = 200) {
  const [devices, configurations, { results: assignments }] = await Promise.all([
    listDevices(db),
    list(db),
    db.prepare(`
      SELECT a.device_id AS deviceId, a.id AS assignmentId, c.id, c.name, c.version AS desiredVersion,
        a.applied_version AS appliedVersion, a.applied_at AS appliedAt
      FROM assignments a JOIN configurations c ON c.id = a.configuration_id
      ORDER BY c.name, c.id
    `).all(),
  ]);
  const failures = await listFailures(db);
  const assignedByDevice = new Map();
  for (const assignment of assignments) {
    if (!assignedByDevice.has(assignment.deviceId)) assignedByDevice.set(assignment.deviceId, []);
    assignedByDevice.get(assignment.deviceId).push(assignment);
  }
  const activeByAssignment = new Map();
  for (const failure of failures) {
    if (failure.clearedAt) continue;
    if (!activeByAssignment.has(failure.assignmentId)) activeByAssignment.set(failure.assignmentId, []);
    activeByAssignment.get(failure.assignmentId).push(failure);
  }
  const items = devices.map((device) => {
    const assigned = assignedByDevice.get(device.id) ?? [];
    const assignedIds = new Set(assigned.map(({ id }) => id));
    const links = assigned.map(({ id, assignmentId, name, desiredVersion, appliedVersion, appliedAt }) => {
      const applied = appliedVersion == null
        ? 'Not applied yet'
        : `Applied version ${appliedVersion} at <time datetime="${escape(appliedAt)}">${escape(appliedAt)}</time>`;
      const current = (activeByAssignment.get(assignmentId) ?? [])
        .map((failure) => `<br>Current failure: ${formatFailure(failure)}`).join('');
      return `<li><a href="/configurations/${escape(id)}">${escape(name)}</a><br>Desired version ${desiredVersion} · ${applied}${current}</li>`;
    }).join('');
    const options = configurations.filter(({ id }) => !assignedIds.has(id)).map(({ id, name }) =>
      `<option value="${escape(id)}">${escape(name)}</option>`).join('');
    const contact = device.lastContact
      ? `<time datetime="${escape(device.lastContact)}">${escape(device.lastContact)}</time>` : 'Never';
    return `
    <section>
      <h2>${escape(device.name)}</h2>
      <p>Last Contact: ${contact}</p>
      ${links ? `<ul aria-label="Assigned configurations">${links}</ul>` : '<p>No configurations assigned.</p>'}
      ${options ? `
        <form method="post" action="/assignments">
          <input type="hidden" name="deviceId" value="${escape(device.id)}">
          <label>Configuration <select name="configurationId" required>${options}</select></label>
          <button>Assign configuration</button>
        </form>` : ''}
    </section>`;
  }).join('');
  const history = failures.map((failure) =>
    `<li>${formatFailure(failure, true)}</li>`).join('');
  return page('Devices', `
    ${error ? `<p role="alert">${escape(error)}</p>` : ''}
    ${items || '<p>No devices registered.</p>'}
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

async function route(request, db) {
  const { pathname, origin } = new URL(request.url);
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
  if (pathname === '/admin-key' && ['GET', 'POST'].includes(request.method)) return manageKey(request, db);
  if (pathname === '/configurations' && request.method === 'POST') return submitConfiguration(request, db);
  if (pathname === '/' && request.method === 'GET') return configurationList(db);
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
