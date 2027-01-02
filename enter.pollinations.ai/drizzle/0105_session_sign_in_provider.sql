-- Display the provider that opened this session, even when both accounts are linked.
ALTER TABLE session ADD COLUMN sign_in_provider TEXT;
