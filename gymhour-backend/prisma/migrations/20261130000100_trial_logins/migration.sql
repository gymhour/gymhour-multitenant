CREATE TABLE `TrialLogin` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `tenantId` INTEGER NOT NULL,
  `userId` INTEGER NOT NULL,
  `userEmail` VARCHAR(191) NOT NULL,
  `userName` VARCHAR(191) NULL,
  `role` ENUM('ADMIN', 'TRAINER', 'STUDENT') NOT NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX `TrialLogin_tenantId_createdAt_idx`(`tenantId`, `createdAt`),
  INDEX `TrialLogin_tenantId_userId_createdAt_idx`(`tenantId`, `userId`, `createdAt`),
  PRIMARY KEY (`id`),
  CONSTRAINT `TrialLogin_tenantId_fkey` FOREIGN KEY (`tenantId`) REFERENCES `Tenant`(`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
