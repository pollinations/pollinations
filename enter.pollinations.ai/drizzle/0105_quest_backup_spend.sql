-- What Quest credit spent on paid-only backups each UTC day. Those backups
-- bill us in cash, so Gen stops funding them from Quest credit once a day's
-- spend reaches its cap. One row per day.
CREATE TABLE quest_backup_spend (
    day TEXT PRIMARY KEY NOT NULL,
    amount REAL NOT NULL DEFAULT 0
);
