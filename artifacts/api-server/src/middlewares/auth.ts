import type { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";

export const JWT_SECRET = process.env.SESSION_SECRET ?? "fallback-dev-secret";

export interface AuthUser {
  id: number;
  username: string;
  role: "admin" | "user";
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  // Primary: Authorization: Bearer <token> header.
  // Fallback: ?token= query param — needed for SSE (EventSource doesn't support custom headers).
  const header = req.headers.authorization;
  let rawToken: string | null = null;
  if (header?.startsWith("Bearer ")) {
    rawToken = header.slice(7);
  } else if (typeof req.query.token === "string" && req.query.token) {
    rawToken = req.query.token;
  }

  if (!rawToken) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  try {
    const payload = jwt.verify(rawToken, JWT_SECRET) as AuthUser;
    req.user = payload;
    next();
  } catch {
    res.status(401).json({ error: "Invalid or expired token" });
  }
}

export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  requireAuth(req, res, () => {
    if (req.user?.role !== "admin") {
      res.status(403).json({ error: "Forbidden — admin only" });
      return;
    }
    next();
  });
}
