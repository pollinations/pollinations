-- Deleting a key (or a user, which cascades to its keys) checks both foreign
-- keys. Without these indexes, each deleted key scans both tables.
CREATE INDEX sandbox_keep_api_key_id_idx ON sandbox_keep(api_key_id);
CREATE INDEX sandbox_port_api_key_id_idx ON sandbox_port(api_key_id);
