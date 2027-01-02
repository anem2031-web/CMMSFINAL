-- Run once, manually, before deployment. Do not reset existing counters.
CREATE TABLE `cmms`.`document_year_sequences` (
  `series` VARCHAR(16) NOT NULL,
  `sequenceYear` SMALLINT UNSIGNED NOT NULL,
  `lastNumber` INT UNSIGNED NOT NULL,
  PRIMARY KEY (`series`, `sequenceYear`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
