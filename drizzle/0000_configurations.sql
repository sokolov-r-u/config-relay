CREATE TABLE configurations (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  body TEXT NOT NULL CHECK (json_valid(body)),
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE admin_key (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  digest TEXT NOT NULL
);
