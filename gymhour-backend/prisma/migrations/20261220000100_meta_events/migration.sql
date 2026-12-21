-- Medición para Meta Ads: eventos reservados (evita repetirlos) y origen del registro de cada gimnasio.
-- Solo agrega tablas: no modifica ninguna existente.
CREATE TABLE `MetaEvent` (
  `id` VARCHAR(36) NOT NULL,
  `tenantId` INTEGER NOT NULL,
  `eventName` VARCHAR(40) NOT NULL,
  `dedupeKey` VARCHAR(191) NOT NULL,
  `status` VARCHAR(20) NOT NULL DEFAULT 'PENDIENTE',
  `attempts` INTEGER NOT NULL DEFAULT 0,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `sentAt` DATETIME(3) NULL,
  UNIQUE INDEX `MetaEvent_dedupeKey_key`(`dedupeKey`),
  INDEX `MetaEvent_tenantId_createdAt_idx`(`tenantId`, `createdAt`),
  INDEX `MetaEvent_status_createdAt_idx`(`status`, `createdAt`),
  PRIMARY KEY (`id`),
  CONSTRAINT `MetaEvent_tenantId_fkey` FOREIGN KEY (`tenantId`) REFERENCES `Tenant`(`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `MetaAttribution` (
  `tenantId` INTEGER NOT NULL,
  `fbp` VARCHAR(100) NULL,
  `fbc` VARCHAR(500) NULL,
  `clientIp` VARCHAR(45) NULL,
  `userAgent` VARCHAR(500) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,
  PRIMARY KEY (`tenantId`),
  CONSTRAINT `MetaAttribution_tenantId_fkey` FOREIGN KEY (`tenantId`) REFERENCES `Tenant`(`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
