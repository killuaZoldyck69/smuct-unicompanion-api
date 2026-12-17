import app from "./app";
import { prisma } from "./lib/prisma";
import { envConfig } from "./config/env";
import { Server } from "http";

import { startCleanupScheduler } from "./services/cleanup.service";
import { startAcademicReminderScheduler } from "./services/academic-reminder.service";
import { drainPendingPushDispatches } from "./services/push-notification.service";

const SHUTDOWN_TIMEOUT_MS = 10_000;
const RENDER_KEEP_ALIVE_TIMEOUT_MS = 120_000;
const RENDER_HEADERS_TIMEOUT_MS = 125_000;

let server: Server | undefined;
let stopCleanup: (() => void) | undefined;
let stopReminders: (() => void) | undefined;
let isShuttingDown = false;

const disconnectDatabaseSafely = async (): Promise<void> => {
  try {
    await prisma.$disconnect();
    console.log("🗄️ Database disconnected cleanly.");
  } catch (error) {
    console.error("❌ Error while disconnecting database:", error);
  }
};

const handleShutdown = async (
  signal: string,
  exitCode: number = 0,
): Promise<void> => {
  if (isShuttingDown) return;
  isShuttingDown = true;

  console.log(`\n🛑 Received ${signal}. Starting graceful shutdown...`);
  stopCleanup?.();
  stopReminders?.();

  const forceExitTimer = setTimeout(() => {
    console.error("⏱️ Graceful shutdown timed out. Forcing exit.");
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  if (forceExitTimer.unref) {
    forceExitTimer.unref();
  }

  const finalize = async (code: number) => {
    await drainPendingPushDispatches(3_000);
    await disconnectDatabaseSafely();
    clearTimeout(forceExitTimer);
    process.exit(code);
  };

  if (server) {
    server.close((err) => {
      if (err) {
        console.error("❌ Error closing HTTP server:", err);
        void finalize(1);
        return;
      }
      console.log("🔌 HTTP server closed.");
      void finalize(exitCode);
    });
    server.closeIdleConnections?.();
  } else {
    await finalize(exitCode);
  }
};

const startServer = async () => {
  try {
    await prisma.$connect();
    console.log("✅ PostgreSQL Database connected successfully via Prisma.");

    stopCleanup = startCleanupScheduler();
    stopReminders = startAcademicReminderScheduler();

    server = app.listen(envConfig.PORT, "0.0.0.0", () => {
      console.log(
        `🚀 SMUCT UniCompanion Backend listening on 0.0.0.0:${envConfig.PORT} (NODE_ENV=${envConfig.NODE_ENV})`,
      );
      console.log(
        `🔒 BetterAuth endpoints mounted at /api/auth (port ${envConfig.PORT})`,
      );
    });

    // Align timeouts above Render's proxy idle timeout to avoid spurious 502 keep-alive races
    server.keepAliveTimeout = RENDER_KEEP_ALIVE_TIMEOUT_MS;
    server.headersTimeout = RENDER_HEADERS_TIMEOUT_MS;

    server.on("error", (err) => {
      console.error("❌ HTTP server error:", err);
      void handleShutdown("serverError", 1);
    });
  } catch (error) {
    console.error("❌ Failed to start the server:");
    console.error(error);

    await disconnectDatabaseSafely();
    process.exit(1);
  }
};

process.on("SIGINT", () => void handleShutdown("SIGINT", 0));
process.on("SIGTERM", () => void handleShutdown("SIGTERM", 0));
process.on("unhandledRejection", (reason) => {
  console.error("❌ Unhandled Promise Rejection:", reason);
  void handleShutdown("unhandledRejection", 1);
});
process.on("uncaughtException", (err) => {
  console.error("❌ Uncaught Exception:", err);
  void handleShutdown("uncaughtException", 1);
});

void startServer();
