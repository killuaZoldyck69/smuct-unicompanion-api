import { Request, Response, NextFunction } from "express";
import { fromNodeHeaders } from "better-auth/node";
import { auth } from "../lib/auth";
import { authenticatedUserLimiter } from "./rateLimit.middleware";
import type { SystemRoleType } from "./role.middleware";

export interface AuthenticatedUser {
  id: string;
  email: string;
  name: string;
  role: SystemRoleType;
  emailVerified: boolean;
  isRestricted?: boolean | null;
  image?: string | null;
  phoneNumber?: string | null;
  bloodGroup?: string | null;
  ugcTermsAcceptedAt?: Date | string | null;
}

declare global {
  namespace Express {
    interface Request {
      user: AuthenticatedUser;
    }
  }
}

function sendAuthError(res: Response, status: number, message: string): void {
  res.status(status).json({
    success: false,
    message,
    error: message,
  });
}

export const requireAuth = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const session = await auth.api.getSession({
      headers: fromNodeHeaders(req.headers),
    });

    if (!session || !session.user) {
      sendAuthError(res, 401, "Unauthorized. Please log in first.");
      return;
    }

    if (!session.user.emailVerified) {
      sendAuthError(
        res,
        403,
        "Forbidden. Email verification is required before accessing this service.",
      );
      return;
    }

    if (session.user.isRestricted) {
      sendAuthError(
        res,
        403,
        "Forbidden. Your account has been restricted by an administrator.",
      );
      return;
    }

    req.user = session.user as AuthenticatedUser;
    authenticatedUserLimiter(req, res, next);
    return;
  } catch (error) {
    console.error(
      "[Auth Middleware Error]:",
      error instanceof Error ? error.message : "Unknown error",
    );
    sendAuthError(
      res,
      500,
      "Internal server error during authentication validation.",
    );
  }
};
