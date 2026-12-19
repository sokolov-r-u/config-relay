# config-relay
A small control plane for syncing device configuration and tracking applied state.

[MVP specification](docs/mvp.md) · [Domain glossary](GLOSSARY.md)

## First configuration

Open the owner-private Config Relay Site, sign in with ChatGPT, and create a
configuration by entering its name and JSON. Open its name in the list to view
the JSON, version, and update time, and use the edit form to update it. Each
update advances the version and records only the current JSON body.

Under **Administrative API key**, issue a key and copy it when shown. Replacing
or revoking it invalidates the previous key. Keep the Site owner-private.
For service requests, send both headers:

- `OAI-Sites-Authorization: Bearer <Sites service token>` for Sites dispatch.
- `Authorization: Bearer <application key>` for Config Relay.

| Method and path | Result |
| --- | --- |
| `POST /api/configurations` | Accepts a JSON body such as `{"name":"Router","json":{"enabled":true}}`. Returns the configuration and its `Location` with status 201. |
| `GET /api/configurations` | Lists configuration metadata. |
| `GET /api/configurations/{id}` | Reads configuration metadata and its `json` value. |
| `PUT /api/configurations/{id}` | Accepts a JSON body such as `{"json":{"enabled":false}}` with an optional `name`. Advances the version and update time and returns the updated configuration. |

The initial version is 1. Update times use UTC ISO 8601. The configuration body can be an object, array, scalar, or null, within the
D1 JSON nesting limit. Use **Archive configuration** on the detail page or the archive endpoint to stop delivery; archived configurations are read-only and cannot be assigned to new devices.

## Devices and assignments

Open **Devices** as the signed-in owner, register a device, and save its key
when shown. Choose an active configuration on the device's card and assign
it. The card lists its assignments and shows **Last Contact** once a request
has authenticated with the device key. Use the card actions to remove an
assignment, replace or revoke the device key, or archive the device.
Archiving a device also revokes its key. Application records and failures
remain in history after assignments are removed and records are archived.

Use the same two headers described above for headless requests. Send the
administrative key for management and the issued device key for delivery.
The administrative key can be replaced or revoked from **Administrative API
key** or through the API; replacing it returns the new key once and
invalidates the previous key.

| Key | Method and path | Result |
| --- | --- | --- |
| Administrative | `POST /api/admin-key` | Replaces the administrative key and returns its one-time `key`. |
| Administrative | `DELETE /api/admin-key` | Revokes the administrative key. |
| Administrative | `POST /api/configurations/{id}/archive` | Archives a configuration and returns it with `archivedAt`; archiving again is idempotent. |
| Administrative | `POST /api/devices` | Accepts `{"name":"Router"}` and returns `id`, `name`, `lastContact`, and the one-time `key`. |
| Administrative | `GET /api/devices` | Lists registered and archived devices with `lastContact` (`null` before first contact), `archivedAt`, `keyRevokedAt`, and active `assignments`. Each assignment includes `id`, `configurationId`, `configurationName`, `desiredVersion`, `appliedVersion`, and `appliedAt`. |
| Administrative | `POST /api/devices/{id}/key` | Replaces the device key, preserving the Device, its Assignments, and history. Returns `id` and the one-time `key`; archived devices return 409. |
| Administrative | `DELETE /api/devices/{id}/key` | Revokes the device key without archiving the Device. |
| Administrative | `POST /api/devices/{id}/archive` | Archives the Device, revokes its key, and returns the Device with `archivedAt` and `keyRevokedAt`. |
| Administrative | `POST /api/assignments` | Accepts `deviceId` and `configurationId`, and returns the assignment's `id` and both IDs. Assigning the same configuration to the same device again returns 409. |
| Administrative | `DELETE /api/assignments/{id}` | Removes the Assignment so delivery stops while applied settings stay on the Device. Returns 204. |
| Device | `GET /api/device/assignments` | Returns the device's active assignments as objects with `id` and `configuration`. Each configuration includes its `id`, `name`, `version`, `updatedAt`, and `json`. Removed assignments and archived configurations are omitted. The response carries an `ETag`; sending it as `If-None-Match` returns 304 with no body while assignments and versions are unchanged. |
| Device | `POST /api/device/assignments/{id}/applied` | Accepts `{"version":2}` for the device's own assignment and records its Applied State. Duplicate reports and late reports for older versions preserve the latest Applied State; reports newer than the desired version are rejected. A successful report clears the active Application Failure for versions up to the reported version while keeping its history. |
| Device | `POST /api/device/assignments/{id}/failed` | Accepts `{"version":2,"code":"invalid_json","message":"Settings failed validation","attemptId":"..."}` for the device's own assignment. Equivalent failures for the same Device, Assignment, Configuration Version, code, and message are grouped with first time, last time, and attempt count. Replaying the same `attemptId` for the Assignment does not increment the count; reusing it with a different report returns 409. `code` is at most 64 characters, `message` at most 200, and `attemptId` at most 128. Send only diagnostic details, never tokens, Configuration values, or full script output. |
| Administrative | `GET /api/failures` | Lists grouped Application Failures, including cleared history, with Device and Configuration names. Active failures stay visible until a successful retry; cleared history is retained for 30 days. |

The Devices page shows each assignment's desired version, Applied State,
application time, and current failure, plus the Application Failure history.
Revoked keys and archived devices are rejected with 401. Polling interval
configuration is delivered separately as a Polling Policy.

## Local checks

With Node.js 24 or later, run `node --test` for HTTP tests backed by SQLite.
Run `sh build.sh` to build the Sites Worker. The Sites deployment packages
`drizzle/` for the D1 migrations and binds the database as `DB`.
