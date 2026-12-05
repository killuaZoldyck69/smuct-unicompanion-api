CREATE INDEX IF NOT EXISTS "Notice_createdAt_id_idx" ON "Notice"("createdAt" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "Notice_category_createdAt_id_idx" ON "Notice"("category", "createdAt" DESC, "id" DESC);
