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
      const message = "Unauthorized. Please log in first.";
      res.status(401).json({
        success: false,
        message,
        error: message,
      });
      return;
    }

    // Defense-in-depth: Require verified email on all authenticated application routes
    if (!session.user.emailVerified) {
      const message =
        "Forbidden. Email verification is required before accessing this service.";
      res.status(403).json({
        success: false,
        message,
        error: message,
      });
      return;
    }

    // Defense-in-depth: Block restricted accounts from accessing any authenticated route
    if (session.user.isRestricted) {
      const message =
        "Forbidden. Your account has been restricted by an administrator.";
      res.status(403).json({
        success: false,
        message,
        error: message,
      });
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
    const message = "Internal server error during authentication validation.";
    res.status(500).json({
      success: false,
      message,
      error: message,
    });
  }
};
