const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const columns = 'id, name, version, updated_at AS updatedAt';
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
    let payload;
    try {
      payload = JSON.parse(source);
    } catch {
      return json({ error: 'Invalid JSON' }, 400);
    }
    if (!payload || !Object.hasOwn(payload, 'json')) return json({ error: 'Expected name and json' }, 400);
    if (!await validJson(db, source)) return json({ error: 'JSON exceeds the nesting limit' }, 400);
    const { body, duplicates } = await db.prepare(`
      SELECT ?1 -> '$.json' AS body,
        COUNT(*) > COUNT(DISTINCT key) AS duplicates
      FROM json_each(?1) WHERE key IN ('name', 'json')
    `).bind(source).first();
    if (duplicates) return json({ error: 'Send one name and one json field' }, 400);
    const configuration = await create(db, payload.name, body);
    return configuration
      ? configurationResponse(configuration, 201, { Location: '/api/configurations/' + configuration.id })
      : json({ error: 'Name is required' }, 400);
  }
  return json({ error: 'Method not allowed' }, 405, { Allow: id ? 'GET' : 'GET, POST' });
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

async function submitConfiguration(request, db) {
  const form = await request.formData();
  const name = form.get('name');
  const source = form.get('json');
  if (typeof source !== 'string') return configurationList(db, 'Enter JSON.');
  try {
    JSON.parse(source);
  } catch {
    return configurationList(db, 'Invalid JSON.', name ?? '', source);
  }
  if (!await validJson(db, '{"json":' + source + '}')) {
    return configurationList(db, 'JSON exceeds the nesting limit.', name ?? '', source);
  }
  const configuration = await create(db, name, source);
  return configuration
    ? redirect('/configurations/' + configuration.id)
    : configurationList(db, 'Name is required.', '', source);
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
  const { results } = await db.prepare(
    'SELECT id, name, last_contact AS lastContact FROM devices ORDER BY name, id',
  ).all();
  return results;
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

async function deviceAssignmentsApi(request, db) {
  const key = bearerKey(request);
  if (!key) return unauthorized();
  const now = new Date().toISOString();
  const device = await db.prepare(`
    UPDATE devices SET last_contact = MAX(COALESCE(last_contact, ?1), ?1)
    WHERE key_digest = ?2 RETURNING id
  `).bind(now, await digest(key)).first();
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
  return new Response('[' + assignments.join(',') + ']', {
    headers: { ...headers, 'Content-Type': 'application/json' },
  });
}

async function devicesPage(db, error = '', status = 200) {
  const [devices, configurations, { results: assignments }] = await Promise.all([
    listDevices(db),
    list(db),
    db.prepare(`
      SELECT a.device_id AS deviceId, c.id, c.name
      FROM assignments a JOIN configurations c ON c.id = a.configuration_id
      ORDER BY c.name, c.id
    `).all(),
  ]);
  const assignedByDevice = new Map();
  for (const assignment of assignments) {
    if (!assignedByDevice.has(assignment.deviceId)) assignedByDevice.set(assignment.deviceId, []);
    assignedByDevice.get(assignment.deviceId).push(assignment);
  }
  const items = devices.map((device) => {
    const assigned = assignedByDevice.get(device.id) ?? [];
    const assignedIds = new Set(assigned.map(({ id }) => id));
    const links = assigned.map(({ id, name }) =>
      `<li><a href="/configurations/${escape(id)}">${escape(name)}</a></li>`).join('');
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
  return page('Devices', `
    ${error ? `<p role="alert">${escape(error)}</p>` : ''}
    ${items || '<p>No devices registered.</p>'}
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
    if (configuration) return page(configuration.name,
      `<p>${formatVersionAndUpdateTime(configuration)}</p><pre>${escape(configuration.body)}</pre>`);
  }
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
