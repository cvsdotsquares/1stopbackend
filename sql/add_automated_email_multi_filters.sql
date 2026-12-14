-- Automated Emails: allow several courses and several result choices per rule.
-- course_id is kept (first selected course) so the legacy PHP cron keeps working.
ALTER TABLE automated_emails
  ADD COLUMN course_ids VARCHAR(1000) NOT NULL DEFAULT ''
    COMMENT 'Comma-separated courses.id list' AFTER course_id,
  ADD COLUMN result_ids VARCHAR(255) NOT NULL DEFAULT '1'
    COMMENT 'Comma-separated itinary_result_options.id list (1 = Passed)' AFTER course_ids;

UPDATE automated_emails SET course_ids = CAST(course_id AS CHAR) WHERE course_ids = '' AND course_id > 0;
