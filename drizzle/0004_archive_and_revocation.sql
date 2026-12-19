ALTER TABLE configurations ADD COLUMN archived_at TEXT;
--> statement-breakpoint
ALTER TABLE assignments ADD COLUMN removed_at TEXT;
--> statement-breakpoint
ALTER TABLE devices ADD COLUMN archived_at TEXT;
--> statement-breakpoint
ALTER TABLE devices ADD COLUMN key_revoked_at TEXT;
