import { z } from "zod";
import {
  DIRECTORY_LIMITS,
  parseDepartmentFilterValues,
} from "./directory.domain";

export const getTeachersDirectoryQuerySchema = z.object({
  query: z.object({
    search: z
      .string()
      .trim()
      .max(
        DIRECTORY_LIMITS.searchMax,
        `Search query must be at most ${DIRECTORY_LIMITS.searchMax} characters.`,
      )
      .optional()
      .transform((val) => (val && val.length > 0 ? val : undefined)),
    department: z
      .union([
        z
          .string()
          .max(
            DIRECTORY_LIMITS.rawDepartmentMaxLength,
            `Department filter string must be at most ${DIRECTORY_LIMITS.rawDepartmentMaxLength} characters.`,
          ),
        z
          .array(
            z
              .string()
              .max(
                DIRECTORY_LIMITS.departmentItemMax,
                `Each department filter must be at most ${DIRECTORY_LIMITS.departmentItemMax} characters.`,
              ),
          )
          .max(
            DIRECTORY_LIMITS.maxDepartments,
            `At most ${DIRECTORY_LIMITS.maxDepartments} departments can be filtered at once.`,
          ),
      ])
      .optional()
      .transform((val) => parseDepartmentFilterValues(val))
      .refine(
        (items) => items.length <= DIRECTORY_LIMITS.maxDepartments,
        {
          message: `At most ${DIRECTORY_LIMITS.maxDepartments} departments can be filtered at once.`,
        },
      )
      .refine(
        (items) =>
          items.every((item) => item.length <= DIRECTORY_LIMITS.departmentItemMax),
        {
          message: `Each department filter must be at most ${DIRECTORY_LIMITS.departmentItemMax} characters.`,
        },
      ),
    page: z.coerce
      .number()
      .int()
      .min(1)
      .max(DIRECTORY_LIMITS.maxPage)
      .default(1),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(DIRECTORY_LIMITS.maxLimit)
      .default(DIRECTORY_LIMITS.defaultLimit),
  }),
});

export type GetTeachersDirectoryQuery = z.infer<
  typeof getTeachersDirectoryQuerySchema
>["query"];
