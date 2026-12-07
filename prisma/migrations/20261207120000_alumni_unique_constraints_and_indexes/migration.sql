-- Ensure drifted columns exist on fresh deployments
ALTER TABLE "Alumni" ADD COLUMN IF NOT EXISTS "studentId" TEXT;
ALTER TABLE "Alumni" ADD COLUMN IF NOT EXISTS "phone" TEXT;

-- Normalize blank optional identifiers and lowercase emails prior to unique indexing
UPDATE "Alumni"
SET
  "studentId" = NULLIF(REGEXP_REPLACE(BTRIM("studentId"), '\s+', '', 'g'), ''),
  "email" = NULLIF(LOWER(BTRIM("email")), '')
WHERE
  ("studentId" IS NOT NULL AND ("studentId" <> BTRIM("studentId") OR "studentId" ~ '\s' OR BTRIM("studentId") = ''))
  OR ("email" IS NOT NULL AND ("email" <> LOWER(BTRIM("email")) OR BTRIM("email") = ''));

-- Drop superseded non-unique indexes if present
DROP INDEX IF EXISTS "Alumni_studentId_idx";
DROP INDEX IF EXISTS "Alumni_email_idx";
DROP INDEX IF EXISTS "Alumni_department_idx";
DROP INDEX IF EXISTS "Alumni_graduationYear_createdAt_idx";

-- Enforce database-level uniqueness on non-null studentId and email (API-20)
CREATE UNIQUE INDEX IF NOT EXISTS "Alumni_studentId_key" ON "Alumni"("studentId");
CREATE UNIQUE INDEX IF NOT EXISTS "Alumni_email_key" ON "Alumni"("email");

-- Add deterministic pagination and department-filtered composite indexes (API-12)
CREATE INDEX IF NOT EXISTS "Alumni_department_graduationYear_createdAt_id_idx"
  ON "Alumni"("department", "graduationYear" DESC, "createdAt" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "Alumni_graduationYear_createdAt_id_idx"
  ON "Alumni"("graduationYear" DESC, "createdAt" DESC, "id" DESC);
