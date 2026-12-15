# config-relay
A small control plane for syncing device configuration and tracking applied state.

[MVP specification](docs/mvp.md) · [Domain glossary](GLOSSARY.md)

## First configuration

Open the owner-private Config Relay Site, sign in with ChatGPT, and create a
configuration by entering its name and JSON. Open its name in the list to view
the JSON, version, and update time.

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

The initial version is 1. Update times use UTC ISO 8601. The configuration body can be an object, array, scalar, or null, within the
D1 JSON nesting limit.

## Local checks

With Node.js 24 or later, run `node --test` for HTTP tests backed by SQLite.
Run `sh build.sh` to build the Sites Worker. The Sites deployment packages
`drizzle/` for the D1 migration and binds the database as `DB`.
