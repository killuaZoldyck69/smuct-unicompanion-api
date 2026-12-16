import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../generated/prisma/client";
import { envConfig } from "../config/env";

const adapter = new PrismaPg({
  connectionString: envConfig.DATABASE_URL,
  max: 5,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
});
const prisma = new PrismaClient({ adapter });

export { prisma };
