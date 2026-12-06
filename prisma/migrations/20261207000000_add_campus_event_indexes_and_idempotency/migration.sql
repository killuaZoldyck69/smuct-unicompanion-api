ALTER TABLE "CampusEvent" ADD COLUMN IF NOT EXISTS "idempotencyKey" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "CampusEvent_idempotencyKey_key" ON "CampusEvent"("idempotencyKey");
CREATE INDEX IF NOT EXISTS "CampusEvent_eventDate_id_idx" ON "CampusEvent"("eventDate", "id");
CREATE INDEX IF NOT EXISTS "CampusEvent_category_eventDate_id_idx" ON "CampusEvent"("category", "eventDate", "id");
