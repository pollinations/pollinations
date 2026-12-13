-- One purpose-limited marker, removed with its reward. No provider mapping.
ALTER TABLE rewards ADD COLUMN linked_identity_key text;
--> statement-breakpoint
CREATE INDEX idx_rewards_linked_identity_key ON rewards (linked_identity_key)
    WHERE linked_identity_key IS NOT NULL;
