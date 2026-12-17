ALTER TABLE "Product" ALTER COLUMN "currency" SET DEFAULT 'USD';
ALTER TABLE "Order" ALTER COLUMN "currency" SET DEFAULT 'USD';
ALTER TABLE "VipPurchase" ALTER COLUMN "currency" SET DEFAULT 'USD';

-- The owner explicitly chose to keep numeric prices: GHS 100 becomes USD 100.
-- Integers are still cents/pesewas, so no multiplication or FX conversion.
UPDATE "Product" SET "currency" = 'USD' WHERE "currency" = 'GHS';

INSERT INTO "SiteSetting" ("key", "value", "updatedAt")
VALUES ('vipPriceCurrency', 'USD', CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO UPDATE SET "value" = 'USD', "updatedAt" = CURRENT_TIMESTAMP;

-- Existing purchases were paid/started with Paystack. Preserve their provider,
-- amount and currency; new USD memberships explicitly select Worldpay.
ALTER TABLE "VipPurchase" ADD COLUMN "paymentProvider" "PaymentProvider" NOT NULL DEFAULT 'PAYSTACK';
ALTER TABLE "VipPurchase" ADD COLUMN "paymentCheckoutUrl" TEXT;
ALTER TABLE "VipPurchase" ADD COLUMN "paymentExpiresAt" TIMESTAMP(3);
