import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../generated/prisma/client";
import { envConfig } from "../config/env";

const adapter = new PrismaPg({
  connectionString: envConfig.DATABASE_URL,
  connectionTimeoutMillis: 10_000,
});
const prisma = new PrismaClient({ adapter });

export { prisma };
