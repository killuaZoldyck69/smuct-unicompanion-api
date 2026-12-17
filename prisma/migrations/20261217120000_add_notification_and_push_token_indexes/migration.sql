-- Additive non-destructive indexes for inbox pagination, TTL retention cleanup, and push token pruning.
CREATE INDEX IF NOT EXISTS "notification_userId_createdAt_id_idx"
ON "notification"("userId", "createdAt" DESC, "id" DESC);

CREATE INDEX IF NOT EXISTS "notification_createdAt_idx"
ON "notification"("createdAt");

CREATE INDEX IF NOT EXISTS "push_token_userId_updatedAt_id_idx"
ON "push_token"("userId", "updatedAt" DESC, "id" DESC);
