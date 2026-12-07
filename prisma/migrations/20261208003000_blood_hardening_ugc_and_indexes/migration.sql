-- Add BLOOD_POST to UGC report target enum (idempotent)
ALTER TYPE "UgcReportTargetType" ADD VALUE IF NOT EXISTS 'BLOOD_POST';

-- Add moderation visibility columns to BloodPost (idempotent)
ALTER TABLE "BloodPost"
  ADD COLUMN IF NOT EXISTS "isHiddenByModeration" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "hiddenAt" TIMESTAMP(3);

-- Add donor-matching composite index on user (API-12)
CREATE INDEX IF NOT EXISTS "user_bloodGroup_isRestricted_emailVerified_idx"
  ON "user"("bloodGroup", "isRestricted", "emailVerified");

-- Add composite pagination, moderation, and filter indexes on BloodPost (API-12, API-18)
CREATE INDEX IF NOT EXISTS "BloodPost_isHiddenByModeration_createdAt_id_idx"
  ON "BloodPost"("isHiddenByModeration", "createdAt" DESC, "id" DESC);

CREATE INDEX IF NOT EXISTS "BloodPost_isHiddenByModeration_isFulfilled_createdAt_id_idx"
  ON "BloodPost"("isHiddenByModeration", "isFulfilled", "createdAt" DESC, "id" DESC);

CREATE INDEX IF NOT EXISTS "BloodPost_isHiddenByModeration_isFulfilled_urgency_createdAt_id_idx"
  ON "BloodPost"("isHiddenByModeration", "isFulfilled", "urgency", "createdAt" DESC, "id" DESC);

CREATE INDEX IF NOT EXISTS "BloodPost_isHiddenByModeration_bloodGroup_isFulfilled_createdAt_id_idx"
  ON "BloodPost"("isHiddenByModeration", "bloodGroup", "isFulfilled", "createdAt" DESC, "id" DESC);

CREATE INDEX IF NOT EXISTS "BloodPost_authorId_createdAt_id_idx"
  ON "BloodPost"("authorId", "createdAt" DESC, "id" DESC);

-- Add ordered volunteer response lookup index on BloodResponse
CREATE INDEX IF NOT EXISTS "BloodResponse_postId_createdAt_id_idx"
  ON "BloodResponse"("postId", "createdAt" ASC, "id" ASC);
