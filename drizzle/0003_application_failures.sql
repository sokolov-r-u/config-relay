CREATE TABLE application_failures (
  id TEXT PRIMARY KEY NOT NULL,
  assignment_id TEXT NOT NULL REFERENCES assignments(id),
  configuration_version INTEGER NOT NULL,
  code TEXT NOT NULL,
  message TEXT NOT NULL,
  first_at TEXT NOT NULL,
  last_at TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 1,
  cleared_at TEXT
);
--> statement-breakpoint
CREATE TABLE failure_attempts (
  attempt_id TEXT PRIMARY KEY NOT NULL,
  failure_id TEXT NOT NULL REFERENCES application_failures(id)
);
--> statement-breakpoint
CREATE INDEX application_failures_assignment_idx ON application_failures (assignment_id, cleared_at);
