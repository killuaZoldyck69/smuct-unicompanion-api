-- Drop superseded single-column and incomplete indexes on Complaint
DROP INDEX IF EXISTS "Complaint_userId_idx";
DROP INDEX IF EXISTS "Complaint_deletedAt_idx";
DROP INDEX IF EXISTS "Complaint_status_createdAt_idx";

-- Add composite indexes aligned with soft-delete filtering, stats grouping, and deterministic pagination (API-12)
CREATE INDEX IF NOT EXISTS "Complaint_userId_deletedAt_createdAt_id_idx"
  ON "Complaint"("userId", "deletedAt", "createdAt" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "Complaint_userId_deletedAt_status_createdAt_id_idx"
  ON "Complaint"("userId", "deletedAt", "status", "createdAt" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "Complaint_deletedAt_createdAt_id_idx"
  ON "Complaint"("deletedAt", "createdAt" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "Complaint_deletedAt_status_createdAt_id_idx"
  ON "Complaint"("deletedAt", "status", "createdAt" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "Complaint_deletedAt_category_createdAt_id_idx"
  ON "Complaint"("deletedAt", "category", "createdAt" DESC, "id" DESC);
