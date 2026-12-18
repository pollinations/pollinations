-- Only new, verified Google sign-ins can open internal apps.
ALTER TABLE session ADD COLUMN google_verified INTEGER NOT NULL DEFAULT 0;
