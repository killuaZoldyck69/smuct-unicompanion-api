CREATE INDEX IF NOT EXISTS "user_role_createdAt_id_idx" ON "user"("role", "createdAt" DESC, "id" DESC);
