-- Set while a site is published or deleted, so its name can't change owner
-- until Cloudflare has finished. Expires if the request dies midway.
ALTER TABLE site ADD COLUMN locked_until INTEGER;
--> statement-breakpoint
-- Set while an account's sites are removed, so it can't claim new ones.
ALTER TABLE user ADD COLUMN sites_locked_until INTEGER;
