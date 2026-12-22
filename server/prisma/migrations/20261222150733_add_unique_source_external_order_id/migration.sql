/*
  Warnings:

  - A unique constraint covering the columns `[source,externalOrderId]` on the table `Orders` will be added. If there are existing duplicate values, this will fail.

*/
-- CreateIndex
CREATE UNIQUE INDEX "Orders_source_externalOrderId_key" ON "Orders"("source", "externalOrderId");
