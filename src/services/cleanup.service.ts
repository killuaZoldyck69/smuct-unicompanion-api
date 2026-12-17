import { prisma } from "../lib/prisma";
import { deleteImageFromCloudinary } from "../lib/cloudinary";
import { appCache } from "../lib/cache";
import { AppError } from "../utils/AppError";
import { invalidateSystemDiagnosticsCache } from "../modules/admin/system-diagnostics.service";
import {
  cleanupMarketplaceOrphanImages,
  cleanupLostFoundOrphanImages,
  cleanupMemeOrphanImages,
} from "./orphan-cleanup.service";

const CLEANUP_BATCH_SIZE = 1000;
const MAX_EXPIRED_CLEANUP_BATCHES = 10;
export const NOTIFICATION_RETENTION_DAYS = 90;

let staleCleanupInFlight = false;
let notificationCleanupInFlight = false;

export interface CleanupResult {
  unverifiedUsersDeleted: number;
  expiredVerificationsDeleted: number;
  expiredSessionsDeleted: number;
  cutoffTime: string;
}

async function deleteExpiredRecordsInBatches(
  model: {
    findMany: (args: {
      where: { expiresAt: { lt: Date } };
      select: { id: true };
      take: number;
    }) => Promise<Array<{ id: string }>>;
    deleteMany: (args: {
      where: { id: { in: string[] } };
    }) => Promise<{ count: number }>;
  },
  cutoffDate: Date,
): Promise<number> {
  let totalDeleted = 0;
  for (let i = 0; i < MAX_EXPIRED_CLEANUP_BATCHES; i += 1) {
    const batch = await model.findMany({
      where: { expiresAt: { lt: cutoffDate } },
      select: { id: true },
      take: CLEANUP_BATCH_SIZE,
    });
    if (batch.length === 0) break;

    const deleted = await model.deleteMany({
      where: { id: { in: batch.map((row) => row.id) } },
    });
    totalDeleted += deleted.count;

    if (batch.length < CLEANUP_BATCH_SIZE) break;
  }
  return totalDeleted;
}

export interface NotificationCleanupResult {
  deletedCount: number;
  cutoffTime: string;
}

export async function cleanupExpiredNotifications(
  retentionDays: number = NOTIFICATION_RETENTION_DAYS,
): Promise<NotificationCleanupResult> {
  const safeDays = Math.max(1, Math.trunc(retentionDays));
  const cutoff = new Date(Date.now() - safeDays * 24 * 60 * 60 * 1000);

  if (notificationCleanupInFlight) {
    return {
      deletedCount: 0,
      cutoffTime: cutoff.toISOString(),
    };
  }

  notificationCleanupInFlight = true;
  try {
    let deletedCount = 0;
    for (let i = 0; i < MAX_EXPIRED_CLEANUP_BATCHES; i += 1) {
      const batch = await prisma.notification.findMany({
        where: { createdAt: { lt: cutoff } },
        select: { id: true },
        take: CLEANUP_BATCH_SIZE,
      });
      if (batch.length === 0) break;

      const deleted = await prisma.notification.deleteMany({
        where: { id: { in: batch.map((row) => row.id) } },
      });
      deletedCount += deleted.count;

      if (batch.length < CLEANUP_BATCH_SIZE) break;
    }

    return {
      deletedCount,
      cutoffTime: cutoff.toISOString(),
    };
  } finally {
    notificationCleanupInFlight = false;
  }
}

/**
 * Purges unverified accounts, expired OTP tokens, and stale sessions.
 * @param olderThanHours Threshold in hours after which unverified users are considered abandoned (default: 24h)
 */
export async function cleanupStaleData(
  olderThanHours: number = 24,
  options: { throwIfInFlight?: boolean } = {},
): Promise<CleanupResult> {
  const cutoff = new Date(Date.now() - olderThanHours * 60 * 60 * 1000);

  if (staleCleanupInFlight) {
    if (options.throwIfInFlight) {
      throw new AppError("A maintenance cleanup pass is already running.", 409);
    }
    return {
      unverifiedUsersDeleted: 0,
      expiredVerificationsDeleted: 0,
      expiredSessionsDeleted: 0,
      cutoffTime: cutoff.toISOString(),
    };
  }

  staleCleanupInFlight = true;

  try {
    const eligibilityWhere = {
      emailVerified: false,
      createdAt: { lt: cutoff },
      studentProfile: null,
      teacherProfile: null,
      role: { not: "ADMIN" as const },
    };

    const { unverifiedUsersDeleted, deletedImages } = await prisma.$transaction(
      async (tx) => {
        const candidates = await tx.user.findMany({
          where: eligibilityWhere,
          orderBy: { createdAt: "asc" },
          take: 500,
          select: {
            id: true,
            image: true,
          },
        });

        if (candidates.length === 0) {
          return { unverifiedUsersDeleted: 0, deletedImages: [] as string[] };
        }

        const candidateIds = candidates.map((u) => u.id);
        const deleteOp = await tx.user.deleteMany({
          where: {
            id: { in: candidateIds },
            ...eligibilityWhere,
          },
        });

        if (deleteOp.count === 0) {
          return { unverifiedUsersDeleted: 0, deletedImages: [] as string[] };
        }

        let survivingIds = new Set<string>();
        if (deleteOp.count < candidates.length) {
          const remaining = await tx.user.findMany({
            where: { id: { in: candidateIds } },
            select: { id: true },
          });
          survivingIds = new Set(remaining.map((r) => r.id));
        }

        const imagesToDelete = candidates
          .filter((u) => Boolean(u.image) && !survivingIds.has(u.id))
          .map((u) => u.image as string);

        return {
          unverifiedUsersDeleted: deleteOp.count,
          deletedImages: imagesToDelete,
        };
      },
    );

    if (unverifiedUsersDeleted > 0) {
      for (const imageUrl of deletedImages) {
        deleteImageFromCloudinary(imageUrl).catch(() => {});
      }
      appCache.delPattern(/^users:list/);
      appCache.del("admin:dashboard-stats");

      console.log(
        `[Security-Cleanup] Successfully purged ${unverifiedUsersDeleted} abandoned unverified users older than ${olderThanHours} hours.`,
      );
    }

    const now = new Date();
    const expiredVerificationsDeleted = await deleteExpiredRecordsInBatches(
      prisma.verification,
      now,
    );
    const expiredSessionsDeleted = await deleteExpiredRecordsInBatches(
      prisma.session,
      now,
    );

    invalidateSystemDiagnosticsCache();

    return {
      unverifiedUsersDeleted,
      expiredVerificationsDeleted,
      expiredSessionsDeleted,
      cutoffTime: cutoff.toISOString(),
    };
  } finally {
    staleCleanupInFlight = false;
  }
}

/**
 * Initializes the automated periodic cleanup scheduler.
 * Runs on startup (after a brief stabilization delay) and then every hour.
 */
export function startCleanupScheduler(
  intervalMs: number = 60 * 60 * 1000,
): () => void {
  let orphanCleanupInFlight = false;

  const runStaleCleanup = async () => {
    if (staleCleanupInFlight) return;
    try {
      await cleanupStaleData();
    } catch (err) {
      console.warn("[Security-Cleanup] Scheduled cleanup encountered an issue:", err);
    }
  };

  // Initial run 5 seconds after server boot
  const initialTimer = setTimeout(() => {
    void runStaleCleanup();
  }, 5000);

  if (initialTimer.unref) {
    initialTimer.unref();
  }

  // Recurring background interval
  const recurringTimer = setInterval(() => {
    void runStaleCleanup();
  }, intervalMs);

  if (recurringTimer.unref) {
    recurringTimer.unref();
  }

  // Daily Cloudinary orphan cleanup for Campus Hub (scans assets older than 24h)
  const orphanIntervalMs = 24 * 60 * 60 * 1000;
  const runCampusHubOrphanCleanups = async () => {
    if (orphanCleanupInFlight) return;
    orphanCleanupInFlight = true;
    try {
      try {
        const marketReport = await cleanupMarketplaceOrphanImages(24);
        console.log(
          `🧹 [Marketplace-Cleanup] Scanned ${marketReport.scannedCount} images, purged ${marketReport.deletedCount} orphans (${(marketReport.freedBytes / (1024 * 1024)).toFixed(2)} MB freed).`
        );
      } catch (err) {
        console.warn("[Marketplace-Cleanup] Cleanup encountered an issue:", err);
      }

      try {
        const lostFoundReport = await cleanupLostFoundOrphanImages(24);
        console.log(
          `🧹 [LostFound-Cleanup] Scanned ${lostFoundReport.scannedCount} images, purged ${lostFoundReport.deletedCount} orphans (${(lostFoundReport.freedBytes / (1024 * 1024)).toFixed(2)} MB freed).`
        );
      } catch (err) {
        console.warn("[LostFound-Cleanup] Cleanup encountered an issue:", err);
      }

      try {
        const memeReport = await cleanupMemeOrphanImages(24);
        console.log(
          `🧹 [Memes-Cleanup] Scanned ${memeReport.scannedCount} images, purged ${memeReport.deletedCount} orphans (${(memeReport.freedBytes / (1024 * 1024)).toFixed(2)} MB freed).`
        );
      } catch (err) {
        console.warn("[Memes-Cleanup] Cleanup encountered an issue:", err);
      }

      try {
        const notificationReport = await cleanupExpiredNotifications(
          NOTIFICATION_RETENTION_DAYS,
        );
        if (notificationReport.deletedCount > 0) {
          console.log(
            `🧹 [Notifications-Cleanup] Purged ${notificationReport.deletedCount} notifications older than ${NOTIFICATION_RETENTION_DAYS} days.`,
          );
        }
      } catch (err) {
        console.warn("[Notifications-Cleanup] Cleanup encountered an issue:", err);
      }
    } finally {
      orphanCleanupInFlight = false;
    }
  };

  const initialOrphanTimer = setTimeout(() => {
    void runCampusHubOrphanCleanups();
  }, 20000);

  if (initialOrphanTimer.unref) {
    initialOrphanTimer.unref();
  }

  const recurringOrphanTimer = setInterval(() => {
    runCampusHubOrphanCleanups();
  }, orphanIntervalMs);

  if (recurringOrphanTimer.unref) {
    recurringOrphanTimer.unref();
  }

  console.log("🛡️ Stale unverified account cleanup scheduler initialized (Interval: 1 hour).");
  console.log("🧹 Campus Hub Cloudinary orphan cleanup scheduler initialized (Interval: 24 hours).");

  return () => {
    clearTimeout(initialTimer);
    clearInterval(recurringTimer);
    clearTimeout(initialOrphanTimer);
    clearInterval(recurringOrphanTimer);
  };
}
