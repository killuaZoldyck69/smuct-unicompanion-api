ALTER TABLE "Notice" ADD COLUMN IF NOT EXISTS "idempotencyKey" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "Notice_idempotencyKey_key" ON "Notice"("idempotencyKey");
