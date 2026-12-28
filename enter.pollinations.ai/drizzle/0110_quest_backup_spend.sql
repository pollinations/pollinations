-- What paid-only backups funded by Quest credit cost us each UTC day, at the
-- serving provider's price. Those backups bill us in cash, so Gen stops
-- funding them from Quest credit once a day's cost reaches its cap. One row
-- per day.
CREATE TABLE quest_backup_spend (
    day TEXT PRIMARY KEY NOT NULL,
    amount REAL NOT NULL DEFAULT 0
);
