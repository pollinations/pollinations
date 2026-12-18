-- The dashboard can show the sign-in photo without changing the public account profile.
ALTER TABLE session ADD COLUMN sign_in_image TEXT;
