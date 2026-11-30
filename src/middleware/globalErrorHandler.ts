import { Request, Response, NextFunction } from "express";
import { ZodError } from "zod";
import { Prisma } from "../../generated/prisma/client";
import { AppError } from "../utils/AppError";
import { envConfig } from "../config/env";

export interface ErrorSource {
  path?: string | number | symbol;
  message: string;
}

export interface ErrorPayload {
  statusCode: number;
  body: {
    success: false;
    message: string;
    code?: string;
    errorSources: ErrorSource[];
    stack?: string;
  };
}

function isErrorRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Normalize errors into safe HTTP payloads and sanitize unhandled 500 messages in production.
 */
export const formatErrorResponse = (
  err: unknown,
  req: Pick<Request, "method" | "originalUrl">,
  nodeEnv: string = envConfig.NODE_ENV,
): ErrorPayload => {
  const errRecord = isErrorRecord(err) ? err : {};
  const rawStatusCode =
    typeof errRecord.statusCode === "number"
      ? errRecord.statusCode
      : typeof errRecord.status === "number"
        ? errRecord.status
        : undefined;

  let statusCode =
    rawStatusCode !== undefined && rawStatusCode >= 400 ? rawStatusCode : 500;
  let message =
    typeof errRecord.message === "string" && errRecord.message.trim().length > 0
      ? errRecord.message
      : "Internal Server Error";
  let errorSources: ErrorSource[] = [];
  let code: string | undefined;
  let isExpectedOperational = false;

  const safePath = (req.originalUrl || "").split("?")[0];

  // Handle Zod Validation Errors without logging sensitive request values or query params
  if (err instanceof ZodError) {
    isExpectedOperational = true;
    statusCode = 400;
    const errorDetails = err.issues.map((i) => i.message).filter(Boolean);
    message =
      errorDetails.length > 0 ? errorDetails.join(". ") : "Validation Error";
    console.error(
      `[Zod Validation Error on ${req.method} ${safePath}]:`,
      JSON.stringify(
        err.issues.map((i) => ({ path: i.path.join("."), code: i.code })),
      ),
    );
    errorSources = err.issues.map((issue) => ({
      path: issue.path[issue.path.length - 1],
      message: issue.message,
    }));
  }
  // Handle Prisma Constraint, Pool & Not-Found Errors cleanly without exposing schema details
  else if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === "P2002") {
      isExpectedOperational = true;
      statusCode = 409;
      console.warn(
        "[Prisma P2002 Conflict]:",
        err.meta?.target ?? "unknown_target",
      );
      message = "A conflicting record already exists.";
      errorSources = [
        { message: "Duplicate value conflicts with an existing record." },
      ];
    } else if (err.code === "P2025" || err.code === "P2003") {
      isExpectedOperational = true;
      statusCode = 404;
      message = "Requested resource was not found.";
    } else if (err.code === "P2024") {
      isExpectedOperational = true;
      statusCode = 503;
      message = "Database temporarily busy. Please try again shortly.";
    } else {
      statusCode = 500;
    }
  }
  // Handle Custom AppErrors
  else if (err instanceof AppError) {
    isExpectedOperational = true;
    statusCode = err.statusCode;
    message = err.message;
    code = err.code;
  }
  // Handle Multer upload limit/format errors safely as 400 Bad Request
  else if (errRecord.name === "MulterError") {
    isExpectedOperational = true;
    statusCode = 400;
    if (errRecord.code === "LIMIT_FILE_SIZE") {
      message = "Uploaded file exceeds the maximum allowed size limit.";
    } else if (
      errRecord.code === "LIMIT_FILE_COUNT" ||
      errRecord.code === "LIMIT_UNEXPECTED_FILE"
    ) {
      message = "Too many or unexpected upload fields provided.";
    } else {
      message =
        typeof errRecord.message === "string" && errRecord.message.trim()
          ? errRecord.message
          : "Invalid file upload payload.";
    }
  } else if (errRecord.type === "entity.parse.failed") {
    isExpectedOperational = true;
    statusCode = 400;
    message = "Malformed JSON request body.";
  } else if (
    errRecord.type === "entity.too.large" ||
    errRecord.statusCode === 413 ||
    errRecord.status === 413
  ) {
    isExpectedOperational = true;
    statusCode = 413;
    message = "Request payload exceeds the maximum allowed size limit.";
  }

  if (!isExpectedOperational && statusCode >= 500) {
    console.error(
      `[Unhandled Error on ${req.method} ${safePath}]:`,
      err instanceof Error ? err.message : "Unknown error",
    );
    if (nodeEnv === "production") {
      message = "Internal Server Error";
    }
  }

  return {
    statusCode,
    body: {
      success: false,
      message,
      ...(code ? { code } : {}),
      errorSources,
      stack:
        nodeEnv === "development" && err instanceof Error
          ? err.stack
          : undefined,
    },
  };
};

export const globalErrorHandler = (
  err: unknown,
  req: Request,
  res: Response,
  next: NextFunction,
): void => {
  if (res.headersSent) {
    next(err);
    return;
  }
  const { statusCode, body } = formatErrorResponse(
    err,
    req,
    envConfig.NODE_ENV,
  );
  res.status(statusCode).json(body);
};
