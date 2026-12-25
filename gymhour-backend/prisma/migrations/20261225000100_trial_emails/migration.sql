-- Mails de la prueba gratuita: registro de envíos por gimnasio y baja del admin.
ALTER TABLE `User` ADD COLUMN `trialEmailsOptOutAt` DATETIME(3) NULL;

CREATE TABLE `TrialEmail` (
  `id` INTEGER NOT NULL AUTO_INCREMENT,
  `tenantId` INTEGER NOT NULL,
  `step` VARCHAR(20) NOT NULL,
  `recipients` INTEGER NOT NULL DEFAULT 0,
  `sentAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE INDEX `TrialEmail_tenantId_step_key`(`tenantId`, `step`),
  INDEX `TrialEmail_tenantId_sentAt_idx`(`tenantId`, `sentAt`),
  PRIMARY KEY (`id`),
  CONSTRAINT `TrialEmail_tenantId_fkey` FOREIGN KEY (`tenantId`) REFERENCES `Tenant`(`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
