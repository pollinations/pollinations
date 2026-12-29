-- Amounts in 1e-8 Pollen. Each hold can consume the allowance only once.
CREATE TABLE empty_answer_waiver (
    hold_id TEXT PRIMARY KEY NOT NULL,
    day TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
    units INTEGER NOT NULL CHECK (units > 0)
);
CREATE INDEX empty_answer_account ON empty_answer_waiver(user_id, day);

-- Keep the global check constant-time, even if accounts are deleted.
CREATE TABLE empty_answer_spend (
    day TEXT PRIMARY KEY NOT NULL,
    units INTEGER NOT NULL
);
CREATE TRIGGER count_empty_answer_waiver AFTER INSERT ON empty_answer_waiver
BEGIN
    INSERT INTO empty_answer_spend(day, units) VALUES (NEW.day, NEW.units)
    ON CONFLICT(day) DO UPDATE SET units = units + excluded.units;
END;
