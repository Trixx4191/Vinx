ALTER TYPE "PaymentProvider" ADD VALUE 'WORLDPAY';

ALTER TABLE "Order" ADD COLUMN "paymentCheckoutUrl" TEXT;
ALTER TABLE "Order" ADD COLUMN "paymentReviewRequired" BOOLEAN NOT NULL DEFAULT false;
