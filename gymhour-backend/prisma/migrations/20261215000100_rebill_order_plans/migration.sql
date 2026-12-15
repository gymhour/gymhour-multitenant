-- Plan de Rebill propio de cada compra con tarjeta: identifica a la orden por su ID (y por el ID de la orden en su metadata).
ALTER TABLE `TenantBillingOrder` ADD COLUMN `rebillPlanId` VARCHAR(100) NULL;
CREATE UNIQUE INDEX `TenantBillingOrder_rebillPlanId_key` ON `TenantBillingOrder`(`rebillPlanId`);
