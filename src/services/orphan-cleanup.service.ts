import { envConfig } from "../config/env";
import { prisma } from "../lib/prisma";
import cloudinary, { extractPublicIdFromUrl } from "../lib/cloudinary";

export interface OrphanCleanupReport {
  scannedCount: number;
  orphanCount: number;
  deletedCount: number;
  freedBytes: number;
  olderThanHours: number;
  cutoffTime: string;
}

interface CloudinaryResourceItem {
  public_id: string;
  secure_url: string;
  created_at: string;
  bytes?: number;
}

interface CloudinaryResourcesPage {
  resources?: CloudinaryResourceItem[];
  next_cursor?: string;
}

const CLOUDINARY_BATCH_SIZE = 100;
const DB_BATCH_SIZE = 500;
export const MAX_CLOUDINARY_PAGES = 50;

function addReferencedUrl(identifiers: Set<string>, url: string | null): void {
  const trimmed = url?.trim();
  if (!trimmed) return;

  identifiers.add(trimmed);
  const publicId = extractPublicIdFromUrl(trimmed);
  if (publicId) {
    identifiers.add(publicId);
  }
}

export function hasCloudinaryCredentials(
  cfg: Pick<
    typeof envConfig,
    "CLOUDINARY_CLOUD_NAME" | "CLOUDINARY_API_KEY" | "CLOUDINARY_API_SECRET"
  > = envConfig,
): boolean {
  return Boolean(
    cfg.CLOUDINARY_CLOUD_NAME.trim() &&
      cfg.CLOUDINARY_API_KEY.trim() &&
      cfg.CLOUDINARY_API_SECRET.trim(),
  );
}

export async function cleanupOrphanImages(params: {
  prefix: string;
  logTag: string;
  olderThanHours: number;
  dryRun: boolean;
  collectReferencedIdentifiers: () => Promise<Set<string>>;
  hasCredentials?: () => boolean;
}): Promise<OrphanCleanupReport> {
  const {
    prefix,
    logTag,
    olderThanHours,
    dryRun,
    collectReferencedIdentifiers,
    hasCredentials = () => hasCloudinaryCredentials(),
  } = params;
  // Cutoff protects in-flight client uploads that have not yet been persisted to PostgreSQL.
  const cutoffDate = new Date(Date.now() - olderThanHours * 60 * 60 * 1000);

  if (!hasCredentials()) {
    console.warn(`[${logTag}] Cloudinary credentials not configured. Skipping orphan cleanup.`);
    return {
      scannedCount: 0,
      orphanCount: 0,
      deletedCount: 0,
      freedBytes: 0,
      olderThanHours,
      cutoffTime: cutoffDate.toISOString(),
    };
  }

  const referenced = await collectReferencedIdentifiers();

  let scannedCount = 0;
  let freedBytes = 0;
  const orphanCandidates: Array<{ publicId: string; bytes: number }> = [];
  let nextCursor: string | undefined;
  let pagesScanned = 0;

  do {
    const response = (await cloudinary.api.resources({
      type: "upload",
      prefix,
      max_results: CLOUDINARY_BATCH_SIZE,
      ...(nextCursor ? { next_cursor: nextCursor } : {}),
    })) as CloudinaryResourcesPage;

    const resources = response.resources ?? [];
    scannedCount += resources.length;
    pagesScanned += 1;

    for (const resource of resources) {
      if (new Date(resource.created_at) >= cutoffDate) continue;
      if (
        referenced.has(resource.public_id) ||
        referenced.has(resource.secure_url)
      )
        continue;

      orphanCandidates.push({
        publicId: resource.public_id,
        bytes: resource.bytes ?? 0,
      });
    }

    nextCursor = response.next_cursor;
    if (nextCursor && pagesScanned >= MAX_CLOUDINARY_PAGES) {
      console.warn(
        `[${logTag}] Reached MAX_CLOUDINARY_PAGES (${MAX_CLOUDINARY_PAGES}); remaining assets deferred to next cycle.`,
      );
      break;
    }
  } while (nextCursor);

  let deletedCount = 0;
  if (dryRun) {
    for (const candidate of orphanCandidates) {
      freedBytes += candidate.bytes;
    }
  } else {
    for (let i = 0; i < orphanCandidates.length; i += CLOUDINARY_BATCH_SIZE) {
      const batch = orphanCandidates.slice(i, i + CLOUDINARY_BATCH_SIZE);
      const batchIds = batch.map((c) => c.publicId);
      try {
        const res = (await cloudinary.api.delete_resources(batchIds)) as {
          deleted?: Record<string, string>;
        };
        const deleted = res.deleted ?? {};
        for (const candidate of batch) {
          if (
            deleted[candidate.publicId] === "deleted" ||
            deleted[candidate.publicId] === "not_found"
          ) {
            deletedCount++;
            freedBytes += candidate.bytes;
          }
        }
      } catch (err) {
        console.warn(
          `[${logTag}] Error deleting batch of ${batch.length} files:`,
          err,
        );
      }
    }
  }

  return {
    scannedCount,
    orphanCount: orphanCandidates.length,
    deletedCount,
    freedBytes,
    olderThanHours,
    cutoffTime: cutoffDate.toISOString(),
  };
}

export function cleanupMarketplaceOrphanImages(
  olderThanHours = 24,
  dryRun = false,
): Promise<OrphanCleanupReport> {
  return cleanupOrphanImages({
    prefix: "smuct-unicompanion/campus-hub/marketplace",
    logTag: "Cloudinary-Orphan-Cleanup",
    olderThanHours,
    dryRun,
    collectReferencedIdentifiers: async () => {
      const identifiers = new Set<string>();
      let cursor: string | undefined;
      while (true) {
        const posts = await prisma.marketplacePost.findMany({
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
          take: DB_BATCH_SIZE,
          orderBy: { id: "asc" },
          select: { id: true, images: true },
        });
        for (const post of posts) {
          for (const url of post.images) addReferencedUrl(identifiers, url);
        }
        if (posts.length < DB_BATCH_SIZE) break;
        cursor = posts[posts.length - 1].id;
      }
      return identifiers;
    },
  });
}

export function cleanupLostFoundOrphanImages(
  olderThanHours = 24,
  dryRun = false,
): Promise<OrphanCleanupReport> {
  return cleanupOrphanImages({
    prefix: "smuct-unicompanion/campus-hub/lost-found",
    logTag: "Cloudinary-LostFound-Cleanup",
    olderThanHours,
    dryRun,
    collectReferencedIdentifiers: async () => {
      const identifiers = new Set<string>();

      let postCursor: string | undefined;
      while (true) {
        const posts = await prisma.lostFoundPost.findMany({
          ...(postCursor ? { cursor: { id: postCursor }, skip: 1 } : {}),
          take: DB_BATCH_SIZE,
          orderBy: { id: "asc" },
          select: { id: true, images: true },
        });
        for (const post of posts) {
          for (const url of post.images) addReferencedUrl(identifiers, url);
        }
        if (posts.length < DB_BATCH_SIZE) break;
        postCursor = posts[posts.length - 1].id;
      }

      let claimCursor: string | undefined;
      while (true) {
        const claims = await prisma.lostFoundClaim.findMany({
          where: { proofImage: { not: null } },
          ...(claimCursor ? { cursor: { id: claimCursor }, skip: 1 } : {}),
          take: DB_BATCH_SIZE,
          orderBy: { id: "asc" },
          select: { id: true, proofImage: true },
        });
        for (const claim of claims)
          addReferencedUrl(identifiers, claim.proofImage);
        if (claims.length < DB_BATCH_SIZE) break;
        claimCursor = claims[claims.length - 1].id;
      }

      return identifiers;
    },
  });
}

export function cleanupMemeOrphanImages(
  olderThanHours = 24,
  dryRun = false,
): Promise<OrphanCleanupReport> {
  return cleanupOrphanImages({
    prefix: "smuct-unicompanion/campus-hub/memes",
    logTag: "Cloudinary-Memes-Cleanup",
    olderThanHours,
    dryRun,
    collectReferencedIdentifiers: async () => {
      const identifiers = new Set<string>();
      let cursor: string | undefined;
      while (true) {
        const memes = await prisma.meme.findMany({
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
          take: DB_BATCH_SIZE,
          orderBy: { id: "asc" },
          select: { id: true, imageUrl: true },
        });
        for (const meme of memes) {
          addReferencedUrl(identifiers, meme.imageUrl);
        }
        if (memes.length < DB_BATCH_SIZE) break;
        cursor = memes[memes.length - 1].id;
      }
      return identifiers;
    },
  });
}
