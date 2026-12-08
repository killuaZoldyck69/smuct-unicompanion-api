-- Drop superseded incomplete indexes on FieldBooking
DROP INDEX IF EXISTS "FieldBooking_userId_idx";
DROP INDEX IF EXISTS "FieldBooking_status_bookingDate_idx";

-- Add composite indexes aligned with overlap checks, schedule reads, and deterministic pagination (API-12)
CREATE INDEX IF NOT EXISTS "FieldBooking_status_startTime_endTime_idx"
  ON "FieldBooking"("status", "startTime", "endTime");
CREATE INDEX IF NOT EXISTS "FieldBooking_userId_bookingDate_startTime_id_idx"
  ON "FieldBooking"("userId", "bookingDate" DESC, "startTime" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "FieldBooking_userId_status_bookingDate_startTime_id_idx"
  ON "FieldBooking"("userId", "status", "bookingDate" DESC, "startTime" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "FieldBooking_bookingDate_startTime_id_idx"
  ON "FieldBooking"("bookingDate" DESC, "startTime" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "FieldBooking_status_bookingDate_startTime_id_idx"
  ON "FieldBooking"("status", "bookingDate" DESC, "startTime" DESC, "id" DESC);
