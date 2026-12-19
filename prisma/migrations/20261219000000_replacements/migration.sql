-- CreateEnum
CREATE TYPE "OrderType" AS ENUM ('REGULAR', 'REPLACEMENT');

-- CreateEnum
CREATE TYPE "ReplacementStatus" AS ENUM ('SHIPPED', 'PENDING', 'UNDER_REVIEW', 'MORE_INFO_REQUIRED', 'AWAITING_STOCK', 'APPROVED', 'REJECTED', 'CANCELLED', 'COMPLETED');

-- CreateEnum
CREATE TYPE "ReplacementReason" AS ENUM ('DAMAGED_PRODUCT', 'BROKEN_PRODUCT', 'DEFECTIVE_PRODUCT', 'WRONG_PRODUCT', 'MISSING_PARTS', 'NOT_AS_DESCRIBED', 'MANUFACTURING_DEFECT', 'OTHER');

-- AlterEnum
ALTER TYPE "PaymentStatus" ADD VALUE 'NOT_REQUIRED';

-- AlterEnum
ALTER TYPE "PaymentMethod" ADD VALUE 'NOT_REQUIRED';

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "order_type" "OrderType" NOT NULL DEFAULT 'REGULAR';

-- CreateTable
CREATE TABLE "replacement_requests" (
    "id" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "reason" "ReplacementReason" NOT NULL,
    "description" TEXT NOT NULL,
    "status" "ReplacementStatus" NOT NULL DEFAULT 'PENDING',
    "replacementId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "replacement_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "replacement_media" (
    "id" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "mime" TEXT NOT NULL,
    "content" BYTEA NOT NULL,

    CONSTRAINT "replacement_media_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "replacement_events" (
    "id" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "status" "ReplacementStatus" NOT NULL,
    "message" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "retryAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "replacement_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "replacement_requests_number_key" ON "replacement_requests"("number");

-- CreateIndex
CREATE UNIQUE INDEX "replacement_requests_replacementId_key" ON "replacement_requests"("replacementId");

-- CreateIndex
CREATE INDEX "replacement_requests_itemId_status_idx" ON "replacement_requests"("itemId", "status");

-- CreateIndex
CREATE INDEX "replacement_requests_status_createdAt_idx" ON "replacement_requests"("status", "createdAt");

-- CreateIndex
CREATE INDEX "replacement_media_requestId_idx" ON "replacement_media"("requestId");

-- CreateIndex
CREATE INDEX "replacement_events_requestId_createdAt_idx" ON "replacement_events"("requestId", "createdAt");

-- CreateIndex
CREATE INDEX "replacement_events_sentAt_retryAt_idx" ON "replacement_events"("sentAt", "retryAt");

-- AddForeignKey
ALTER TABLE "replacement_requests" ADD CONSTRAINT "replacement_requests_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "order_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "replacement_requests" ADD CONSTRAINT "replacement_requests_replacementId_fkey" FOREIGN KEY ("replacementId") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "replacement_media" ADD CONSTRAINT "replacement_media_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "replacement_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "replacement_events" ADD CONSTRAINT "replacement_events_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "replacement_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
