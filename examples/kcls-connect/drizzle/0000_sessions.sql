CREATE TABLE library_sessions (
  viewer TEXT PRIMARY KEY,
  sealed TEXT NOT NULL,
  expires INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE login_limits (
  viewer TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL,
  reset_at INTEGER NOT NULL
);
