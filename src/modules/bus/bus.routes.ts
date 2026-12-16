import { NextFunction, Request, Response, Router } from "express";
import { requireAuth } from "../../middleware/auth.middleware";
import {
  createUserKeyGenerator,
  rateLimit,
} from "../../middleware/rateLimit.middleware";
import { requireAdmin } from "../../middleware/role.middleware";
import { validateRequest } from "../../middleware/validateRequest";
import {
  busIdParamSchema,
  createBusSchema,
  getBusRoutesQuerySchema,
  updateBusSchema,
} from "./bus.schema";
import {
  createBusRoute,
  deleteBusRoute,
  getBusRouteById,
  getBusRoutes,
  updateBusRoute,
} from "./bus.controller";

export const busReadLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 120,
  keyGenerator: createUserKeyGenerator("bus-read"),
  message: {
    success: false,
    message: "Too many bus schedule requests. Please try again shortly.",
  },
});

export const busWriteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  keyGenerator: createUserKeyGenerator("bus-write"),
  message: {
    success: false,
    message:
      "Too many bus schedule modification requests. Please try again shortly.",
  },
});

export const setBusNoStoreHeaders = (
  _req: Request,
  res: Response,
  next: NextFunction,
): void => {
  res.setHeader("Cache-Control", "private, no-store");
  next();
};

const router = Router();
router.use(setBusNoStoreHeaders);

router.get(
  "/",
  requireAuth,
  busReadLimiter,
  validateRequest(getBusRoutesQuerySchema),
  getBusRoutes,
);

router.get(
  "/:id",
  requireAuth,
  busReadLimiter,
  validateRequest(busIdParamSchema),
  getBusRouteById,
);

router.post(
  "/",
  requireAuth,
  requireAdmin,
  busWriteLimiter,
  validateRequest(createBusSchema),
  createBusRoute,
);

router.patch(
  "/:id",
  requireAuth,
  requireAdmin,
  busWriteLimiter,
  validateRequest(updateBusSchema),
  updateBusRoute,
);

router.delete(
  "/:id",
  requireAuth,
  requireAdmin,
  busWriteLimiter,
  validateRequest(busIdParamSchema),
  deleteBusRoute,
);

export const busRoutes = router;
