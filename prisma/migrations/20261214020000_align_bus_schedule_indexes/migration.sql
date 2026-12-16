-- DropIndex
DROP INDEX IF EXISTS "BusSchedule_isActive_direction_departureMinutes_id_idx";
DROP INDEX IF EXISTS "BusSchedule_direction_departureMinutes_id_idx";
DROP INDEX IF EXISTS "BusSchedule_departureMinutes_id_idx";

-- CreateIndex
CREATE INDEX IF NOT EXISTS "BusSchedule_isActive_departureMinutes_route_id_idx"
  ON "BusSchedule"("isActive", "departureMinutes", "route", "id");
CREATE INDEX IF NOT EXISTS "BusSchedule_isActive_direction_departureMinutes_route_id_idx"
  ON "BusSchedule"("isActive", "direction", "departureMinutes", "route", "id");
CREATE INDEX IF NOT EXISTS "BusSchedule_departureMinutes_route_id_idx"
  ON "BusSchedule"("departureMinutes", "route", "id");
