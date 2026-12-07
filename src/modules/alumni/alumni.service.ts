import { Prisma } from "../../../generated/prisma/client";
import { appCache } from "../../lib/cache";
import { AppError } from "../../utils/AppError";
import {
  ALUMNI_CACHE_PATTERN,
  ALUMNI_DEPARTMENTS_CACHE_KEY,
  SkippedRecord,
  aggregateNormalizedDepartments,
  deduplicateBulkAlumniBatch,
  expandAlumniDepartmentFilter,
  normalizeAlumniPagination,
  resolveAlumniListCacheKey,
} from "./alumni.domain";
import * as alumniRepository from "./alumni.repository";
import {
  CreateAlumniPayload,
  GetAlumniQuery,
  UpdateAlumniPayload,
} from "./alumni.schema";

const ALUMNI_LIST_CACHE_TTL_SEC = 60;
const ALUMNI_DEPARTMENTS_CACHE_TTL_SEC = 300;

export function mapAlumniUniqueConstraintError(err: unknown): AppError | null {
  if (
    !(err instanceof Prisma.PrismaClientKnownRequestError) ||
    err.code !== "P2002"
  ) {
    return null;
  }

  const meta = err.meta as Record<string, unknown> | undefined;
  const rawTarget = meta?.target;
  const targets: string[] = Array.isArray(rawTarget)
    ? rawTarget.map(String)
    : typeof rawTarget === "string"
      ? [rawTarget]
      : [];

  const driverErr = meta?.driverAdapterError as
    | { cause?: { constraint?: { fields?: unknown } } }
    | undefined;
  const adapterFields = driverErr?.cause?.constraint?.fields;
  if (Array.isArray(adapterFields)) {
    for (const field of adapterFields) {
      targets.push(String(field));
    }
  }

  if (targets.some((t) => t.toLowerCase().includes("studentid"))) {
    return new AppError(
      "An alumnus with this Student ID is already registered.",
      409,
    );
  }
  if (targets.some((t) => t.toLowerCase().includes("email"))) {
    return new AppError(
      "An alumnus with this email is already registered.",
      409,
    );
  }

  return new AppError(
    "An alumnus with this Student ID or email is already registered.",
    409,
  );
}

function isPrismaNotFoundError(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2025"
  );
}

async function assertNoAlumniIdentifierConflict(params: {
  studentId?: string | null;
  email?: string | null;
  excludeId?: string;
}): Promise<void> {
  const studentIds = params.studentId ? [params.studentId] : [];
  const emails = params.email ? [params.email.toLowerCase()] : [];
  if (studentIds.length === 0 && emails.length === 0) return;

  const rawConflicts = await alumniRepository.findExistingAlumniByIdentifiers(
    studentIds,
    emails,
  );
  const conflicts = params.excludeId
    ? rawConflicts.filter((c) => c.id !== params.excludeId)
    : rawConflicts;
  const isUpdate = Boolean(params.excludeId);

  if (
    params.studentId &&
    conflicts.some((c) => c.studentId === params.studentId)
  ) {
    throw new AppError(
      isUpdate
        ? `Another alumnus is already registered with Student ID ${params.studentId}.`
        : `An alumnus with Student ID ${params.studentId} is already registered.`,
      409,
    );
  }

  if (
    params.email &&
    conflicts.some(
      (c) => c.email?.toLowerCase() === params.email?.toLowerCase(),
    )
  ) {
    throw new AppError(
      isUpdate
        ? `Another alumnus is already registered with email ${params.email}.`
        : `An alumnus with email ${params.email} is already registered.`,
      409,
    );
  }
}

export const getAllAlumniService = async (query?: Partial<GetAlumniQuery>) => {
  const { page, limit } = normalizeAlumniPagination(query);
  const skip = (page - 1) * limit;
  const cacheKey = resolveAlumniListCacheKey({
    department: query?.department,
    search: query?.search,
    page,
    limit,
  });

  const andConditions: Prisma.AlumniWhereInput[] = [];
  const expandedDepts = expandAlumniDepartmentFilter(query?.department);
  if (expandedDepts.length > 0) {
    andConditions.push({
      department: { in: expandedDepts, mode: "insensitive" },
    });
  }

  if (query?.search?.trim()) {
    const q = query.search.trim();
    andConditions.push({
      OR: [
        { name: { contains: q, mode: "insensitive" } },
        { studentId: { contains: q, mode: "insensitive" } },
        { email: { contains: q, mode: "insensitive" } },
        { currentCompany: { contains: q, mode: "insensitive" } },
        { currentPosition: { contains: q, mode: "insensitive" } },
        { degree: { contains: q, mode: "insensitive" } },
        { batch: { contains: q, mode: "insensitive" } },
        { department: { contains: q, mode: "insensitive" } },
        { skills: { has: q } },
      ],
    });
  }

  const where: Prisma.AlumniWhereInput =
    andConditions.length > 0 ? { AND: andConditions } : {};

  const fetchPage = async () => {
    let alumni;
    let total: number;
    if (page === 1) {
      alumni = await alumniRepository.findAllAlumni(where, skip, limit);
      total =
        alumni.length < limit
          ? alumni.length
          : await alumniRepository.countAlumni(where);
    } else {
      [alumni, total] = await Promise.all([
        alumniRepository.findAllAlumni(where, skip, limit),
        alumniRepository.countAlumni(where),
      ]);
    }
    const totalPages = Math.ceil(total / limit);

    return {
      data: alumni,
      meta: {
        page,
        limit,
        total,
        totalPages,
        hasMore: page < totalPages,
      },
    };
  };

  if (cacheKey) {
    return await appCache.getOrSet(
      cacheKey,
      fetchPage,
      ALUMNI_LIST_CACHE_TTL_SEC,
    );
  }

  return await fetchPage();
};

export const getAlumniByIdService = async (id: string) => {
  const alumni = await alumniRepository.findAlumniById(id);
  if (!alumni) throw new AppError("Alumni profile not found", 404);
  return alumni;
};

export const getAlumniDepartmentsService = async () => {
  return await appCache.getOrSet(
    ALUMNI_DEPARTMENTS_CACHE_KEY,
    async () => {
      const groups = await alumniRepository.findAlumniDepartments();
      return aggregateNormalizedDepartments(groups);
    },
    ALUMNI_DEPARTMENTS_CACHE_TTL_SEC,
  );
};

export const createAlumniService = async (data: CreateAlumniPayload) => {
  await assertNoAlumniIdentifierConflict({
    studentId: data.studentId,
    email: data.email,
  });

  try {
    const created = await alumniRepository.createAlumni(data);
    appCache.delPattern(ALUMNI_CACHE_PATTERN);
    return created;
  } catch (err) {
    const mappedConflict = mapAlumniUniqueConstraintError(err);
    if (mappedConflict) throw mappedConflict;
    throw err;
  }
};

export type { SkippedRecord };

export const bulkCreateAlumniService = async (
  rawItems: CreateAlumniPayload[],
) => {
  if (rawItems.length === 0) {
    return {
      totalReceived: 0,
      insertedCount: 0,
      skippedCount: 0,
      skippedRecords: [],
    };
  }

  const {
    candidates,
    skippedRecords,
    studentIds: studentIdsToCheck,
    emails: emailsToCheck,
  } = deduplicateBulkAlumniBatch(rawItems);

  const existingInDb = await alumniRepository.findExistingAlumniByIdentifiers(
    studentIdsToCheck,
    emailsToCheck,
  );

  const dbStudentIdSet = new Set(
    existingInDb
      .map((a) => (a.studentId ? a.studentId.trim() : null))
      .filter((v): v is string => Boolean(v)),
  );
  const dbEmailSet = new Set(
    existingInDb
      .map((a) => (a.email ? a.email.trim().toLowerCase() : null))
      .filter((v): v is string => Boolean(v)),
  );

  const toInsert: CreateAlumniPayload[] = [];

  for (const item of candidates) {
    const cleanStudentId = item.studentId ? item.studentId.trim() : null;
    const cleanEmail = item.email ? item.email.trim().toLowerCase() : null;

    if (cleanStudentId && dbStudentIdSet.has(cleanStudentId)) {
      skippedRecords.push({
        name: item.name,
        studentId: cleanStudentId,
        email: cleanEmail,
        reason: `Student ID ${cleanStudentId} already registered in database`,
      });
      continue;
    }

    if (cleanEmail && dbEmailSet.has(cleanEmail)) {
      skippedRecords.push({
        name: item.name,
        studentId: cleanStudentId,
        email: cleanEmail,
        reason: `Email ${cleanEmail} already registered in database`,
      });
      continue;
    }

    toInsert.push(item);
  }

  let insertedCount = 0;
  if (toInsert.length > 0) {
    const created = await alumniRepository.bulkCreateAlumni(toInsert);
    insertedCount = created.count;
    const concurrentSkips = Math.max(0, toInsert.length - insertedCount);
    if (concurrentSkips > 0) {
      skippedRecords.push({
        name: `${concurrentSkips} concurrent duplicate(s)`,
        studentId: null,
        email: null,
        reason: "Skipped due to concurrent duplicate Student ID or email",
      });
    }
    if (insertedCount > 0) {
      appCache.delPattern(ALUMNI_CACHE_PATTERN);
    }
  }

  const skippedCount = rawItems.length - insertedCount;

  return {
    totalReceived: rawItems.length,
    insertedCount,
    skippedCount,
    skippedRecords,
  };
};

export const updateAlumniService = async (
  id: string,
  data: UpdateAlumniPayload,
) => {
  const existing = await alumniRepository.findAlumniById(id);
  if (!existing) throw new AppError("Alumni profile not found", 404);

  await assertNoAlumniIdentifierConflict({
    studentId:
      data.studentId && data.studentId !== existing.studentId
        ? data.studentId
        : null,
    email:
      data.email &&
      data.email.toLowerCase() !== existing.email?.toLowerCase()
        ? data.email
        : null,
    excludeId: id,
  });

  try {
    const updated = await alumniRepository.updateAlumni(id, data);
    appCache.delPattern(ALUMNI_CACHE_PATTERN);
    return updated;
  } catch (err) {
    const mappedConflict = mapAlumniUniqueConstraintError(err);
    if (mappedConflict) throw mappedConflict;
    if (isPrismaNotFoundError(err)) {
      throw new AppError("Alumni profile not found", 404);
    }
    throw err;
  }
};

export const deleteAlumniService = async (id: string) => {
  try {
    const deleted = await alumniRepository.deleteAlumniById(id);
    appCache.delPattern(ALUMNI_CACHE_PATTERN);
    return deleted;
  } catch (err) {
    if (isPrismaNotFoundError(err)) {
      throw new AppError("Alumni profile not found", 404);
    }
    throw err;
  }
};
