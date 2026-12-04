import { appCache } from "../../lib/cache";
import * as directoryRepository from "./directory.repository";
import { GetTeachersDirectoryQuery } from "./directory.schema";
import {
  normalizeDirectoryPagination,
  parseDepartmentFilterValues,
  resolveDirectoryListCacheKey,
} from "./directory.domain";

const DIRECTORY_LIST_CACHE_TTL_SEC = 60;
const DIRECTORY_DEPARTMENTS_CACHE_TTL_SEC = 300;

export const getAllTeachersService = async (
  query?: Partial<GetTeachersDirectoryQuery>,
) => {
  const departments = parseDepartmentFilterValues(query?.department);
  const { page, limit } = normalizeDirectoryPagination(query);
  const cacheKey = resolveDirectoryListCacheKey({
    search: query?.search,
    departments,
    page,
    limit,
  });

  if (!cacheKey) {
    return directoryRepository.findTeachersDirectory(query);
  }

  return appCache.getOrSet(
    cacheKey,
    () => directoryRepository.findTeachersDirectory(query),
    DIRECTORY_LIST_CACHE_TTL_SEC,
  );
};

export const getTeacherDepartmentsService = async () => {
  return appCache.getOrSet(
    "directory:teachers:departments",
    () => directoryRepository.findTeacherDepartments(),
    DIRECTORY_DEPARTMENTS_CACHE_TTL_SEC,
  );
};
