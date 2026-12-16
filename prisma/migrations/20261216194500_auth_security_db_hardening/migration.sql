-- Normalize legacy mixed-case emails when no lowercase duplicate already exists
UPDATE "user" AS u
SET "email" = LOWER(TRIM(u."email"))
WHERE u."email" <> LOWER(TRIM(u."email"))
  AND NOT EXISTS (
    SELECT 1 FROM "user" AS u2
    WHERE u2."id" <> u."id"
      AND LOWER(TRIM(u2."email")) = LOWER(TRIM(u."email"))
  );

-- Functional case-insensitive unique index matching Prisma mode: "insensitive" lookups
CREATE UNIQUE INDEX IF NOT EXISTS "user_email_lower_key" ON "user" (LOWER("email"));

-- Composite index matching active Verification lookups (identifier + expiresAt > NOW())
CREATE INDEX IF NOT EXISTS "verification_identifier_expiresAt_idx" ON "verification"("identifier", "expiresAt");
DROP INDEX IF EXISTS "verification_identifier_idx";
