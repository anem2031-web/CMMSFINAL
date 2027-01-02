-- Reference for other environments. Already applied manually on cmms.
CREATE TABLE `cmms`.`document_save_requests` (
  `actorId` INT NOT NULL,
  `requestKey` CHAR(36) NOT NULL,
  `actionCode` VARCHAR(160) NOT NULL,
  `documentNumber` VARCHAR(50) NOT NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`actorId`, `requestKey`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

SHOW CREATE TABLE `cmms`.`document_save_requests`;
