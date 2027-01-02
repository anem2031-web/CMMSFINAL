-- Reference only. Already applied manually to cmms. Do not rerun there.
-- For a new environment, create document_year_sequences first.
ALTER TABLE `cmms`.`pmv2_tasks`
  ADD COLUMN `displayNumber` VARCHAR(20) NULL DEFAULT NULL;

ALTER TABLE `cmms`.`pmv2_tasks`
  ADD UNIQUE KEY `uq_pmv2_tasks_display_number` (`displayNumber`);

SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY
FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA='cmms' AND TABLE_NAME='pmv2_tasks'
  AND COLUMN_NAME IN ('taskNumber','displayNumber');
