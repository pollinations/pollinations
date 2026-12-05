-- Key defaults a device-flow client asks for, like the models, budget and
-- expiry query parameters of /authorize. The consent page pre-fills them and
-- the user can still change them.
ALTER TABLE device_code ADD COLUMN models TEXT;
ALTER TABLE device_code ADD COLUMN budget REAL;
ALTER TABLE device_code ADD COLUMN expiry_days REAL;
