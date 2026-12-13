-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "BusDirection" AS ENUM ('TO_CAMPUS', 'FROM_CAMPUS');
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

-- AlterTable
ALTER TABLE "BusSchedule"
  ADD COLUMN IF NOT EXISTS "direction" "BusDirection" NOT NULL DEFAULT 'TO_CAMPUS',
  ADD COLUMN IF NOT EXISTS "departureMinutes" INTEGER NOT NULL DEFAULT 480,
  ADD COLUMN IF NOT EXISTS "operatingDays" TEXT[] NOT NULL DEFAULT ARRAY['SUN', 'MON', 'TUE', 'WED', 'THU']::TEXT[],
  ADD COLUMN IF NOT EXISTS "driverName" TEXT,
  ADD COLUMN IF NOT EXISTS "driverPhone" TEXT,
  ADD COLUMN IF NOT EXISTS "notes" TEXT,
  ADD COLUMN IF NOT EXISTS "isActive" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- Backfill direction from legacy route naming conventions
UPDATE "BusSchedule"
SET "direction" = 'FROM_CAMPUS'
WHERE LOWER("route") LIKE 'campus to%'
   OR LOWER("route") LIKE '%from campus%';

-- Backfill departureMinutes from canonical 12-hour departureTime strings (e.g. "07:30 AM", "4:15 PM")
UPDATE "BusSchedule"
SET "departureMinutes" = (
  CASE
    WHEN UPPER(matches[3]) = 'AM' THEN
      (CASE WHEN matches[1]::int = 12 THEN 0 ELSE matches[1]::int END) * 60 + matches[2]::int
    ELSE
      (CASE WHEN matches[1]::int = 12 THEN 12 ELSE matches[1]::int + 12 END) * 60 + matches[2]::int
  END
)
FROM (
  SELECT
    id,
    regexp_match(trim("departureTime"), '^([0-9]{1,2}):([0-9]{2})\s*(AM|PM)$', 'i') AS matches
  FROM "BusSchedule"
) AS parsed
WHERE "BusSchedule".id = parsed.id
  AND parsed.matches IS NOT NULL
  AND parsed.matches[1]::int BETWEEN 1 AND 12
  AND parsed.matches[2]::int BETWEEN 0 AND 59;

-- CreateIndex
CREATE INDEX IF NOT EXISTS "BusSchedule_isActive_direction_departureMinutes_id_idx"
  ON "BusSchedule"("isActive", "direction", "departureMinutes", "id");
CREATE INDEX IF NOT EXISTS "BusSchedule_direction_departureMinutes_id_idx"
  ON "BusSchedule"("direction", "departureMinutes", "id");
CREATE INDEX IF NOT EXISTS "BusSchedule_departureMinutes_id_idx"
  ON "BusSchedule"("departureMinutes", "id");
