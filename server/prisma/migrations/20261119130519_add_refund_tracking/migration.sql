-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "refundError" TEXT,
ADD COLUMN     "refundId" TEXT,
ADD COLUMN     "refundStatus" TEXT,
ALTER COLUMN "status" SET DEFAULT 'PAYMENT_VERIFIED';
