-- Hibernate creates the legacy tables before this idempotent PostgreSQL migration.
ALTER TABLE sync_queue ADD COLUMN IF NOT EXISTS payload_hash varchar(64);
CREATE UNIQUE INDEX IF NOT EXISTS uq_sync_student_action ON sync_queue(student_id, client_queue_item_id) WHERE payload_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_sync_legacy_lookup ON sync_queue(student_id, client_queue_item_id) WHERE payload_hash IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_xp_completion ON student_xp_transactions(student_id, activity_id) WHERE activity_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS student_active_days (
    student_id bigint REFERENCES students(id) ON DELETE CASCADE,
    activity_date date NOT NULL,
    PRIMARY KEY(student_id, activity_date)
);
CREATE TABLE IF NOT EXISTS student_login_days (
    student_id bigint REFERENCES students(id) ON DELETE CASCADE,
    login_date date NOT NULL,
    PRIMARY KEY(student_id, login_date)
);
