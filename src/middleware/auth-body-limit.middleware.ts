import { Request, Response, NextFunction } from "express";

export const AUTH_MAX_BODY_BYTES = 64 * 1024; // 64 KB

/**
 * Rejects oversized `/api/auth/*` request bodies (including chunked streams
 * without a Content-Length header) before Better Auth buffers them into memory.
 */
export function createAuthBodySizeGuard(
  maxBytes: number = AUTH_MAX_BODY_BYTES,
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.method === "GET" || req.method === "HEAD") {
      return next();
    }

    const contentLength = Number(req.headers["content-length"]);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      res.status(413).json({
        success: false,
        message: "Request payload too large.",
      });
      return;
    }

    let received = 0;
    const cleanup = () => {
      req.off("data", onData);
      req.off("end", cleanup);
      res.off("close", cleanup);
    };

    const onData = (chunk: Buffer | string) => {
      received += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
      if (received > maxBytes) {
        cleanup();
        if (!res.headersSent) {
          res.status(413).json({
            success: false,
            message: "Request payload too large.",
          });
        }
        req.destroy();
      }
    };

    // Preserve pause/non-flowing state until the downstream body reader attaches.
    const wasFlowing = req.readableFlowing;
    req.prependListener("data", onData);
    if (wasFlowing === null || wasFlowing === false) {
      req.pause();
    }

    req.once("end", cleanup);
    res.once("close", cleanup);
    next();
  };
}

export const authBodySizeGuard = createAuthBodySizeGuard();
