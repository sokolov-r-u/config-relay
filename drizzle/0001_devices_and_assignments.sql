CREATE TABLE devices (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  key_digest TEXT NOT NULL UNIQUE,
  last_contact TEXT
);
--> statement-breakpoint
CREATE TABLE assignments (
  id TEXT PRIMARY KEY NOT NULL,
  device_id TEXT NOT NULL REFERENCES devices(id),
  configuration_id TEXT NOT NULL REFERENCES configurations(id),
  UNIQUE (device_id, configuration_id)
);
