/*
  Warnings:

  - A unique constraint covering the columns `[productId,customerName]` on the table `Feedback` will be added. If there are existing duplicate values, this will fail.

*/
-- CreateIndex
CREATE UNIQUE INDEX "Feedback_productId_customerName_key" ON "Feedback"("productId", "customerName");
