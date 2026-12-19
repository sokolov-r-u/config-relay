ALTER TABLE configurations ADD COLUMN kind TEXT NOT NULL DEFAULT 'configuration';
--> statement-breakpoint
ALTER TABLE devices ADD COLUMN polling_policy_id TEXT REFERENCES configurations(id);
--> statement-breakpoint
CREATE TABLE relay_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  default_polling_policy_id TEXT REFERENCES configurations(id)
);
