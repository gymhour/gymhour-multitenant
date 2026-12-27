-- CRM del backoffice: ficha, etiquetas, responsables e historial de cada gimnasio.
-- Solo agrega tablas: no modifica ninguna existente.
CREATE TABLE `CrmLabel` (
  `id` INTEGER NOT NULL AUTO_INCREMENT,
  `kind` VARCHAR(10) NOT NULL,
  `name` VARCHAR(40) NOT NULL,
  `color` VARCHAR(20) NOT NULL DEFAULT 'gray',
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE INDEX `CrmLabel_kind_name_key`(`kind`, `name`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `TenantCrm` (
  `tenantId` INTEGER NOT NULL,
  `ownerId` INTEGER NULL,
  `gymName` VARCHAR(120) NULL,
  `contactName` VARCHAR(120) NULL,
  `contactPhone` VARCHAR(40) NULL,
  `contactEmail` VARCHAR(191) NULL,
  `location` VARCHAR(191) NULL,
  `summary` TEXT NULL,
  `followUpOn` DATE NULL,
  `followUpNote` VARCHAR(200) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,
  INDEX `TenantCrm_ownerId_idx`(`ownerId`),
  PRIMARY KEY (`tenantId`),
  CONSTRAINT `TenantCrm_tenantId_fkey` FOREIGN KEY (`tenantId`) REFERENCES `Tenant`(`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `TenantCrm_ownerId_fkey` FOREIGN KEY (`ownerId`) REFERENCES `CrmLabel`(`id`) ON DELETE SET NULL ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `TenantCrmTag` (
  `tenantId` INTEGER NOT NULL,
  `labelId` INTEGER NOT NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX `TenantCrmTag_labelId_idx`(`labelId`),
  PRIMARY KEY (`tenantId`, `labelId`),
  CONSTRAINT `TenantCrmTag_tenantId_fkey` FOREIGN KEY (`tenantId`) REFERENCES `Tenant`(`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `TenantCrmTag_labelId_fkey` FOREIGN KEY (`labelId`) REFERENCES `CrmLabel`(`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `CrmActivity` (
  `id` INTEGER NOT NULL AUTO_INCREMENT,
  `tenantId` INTEGER NOT NULL,
  `kind` VARCHAR(20) NOT NULL,
  `body` TEXT NOT NULL,
  `authorEmail` VARCHAR(191) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `editedAt` DATETIME(3) NULL,
  INDEX `CrmActivity_tenantId_createdAt_idx`(`tenantId`, `createdAt`),
  INDEX `CrmActivity_kind_tenantId_idx`(`kind`, `tenantId`),
  PRIMARY KEY (`id`),
  CONSTRAINT `CrmActivity_tenantId_fkey` FOREIGN KEY (`tenantId`) REFERENCES `Tenant`(`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- Punto de partida. Desde el backoffice se renombran, se borran y se agregan otras.
INSERT INTO `CrmLabel` (`kind`, `name`, `color`) VALUES
  ('TAG', 'Contactado por WhatsApp', 'green'),
  ('TAG', 'Reunión agendada', 'blue'),
  ('OWNER', 'Pedro', 'violet'),
  ('OWNER', 'Valentino', 'teal');
