import { Router, type Request, type Response } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { db, usersTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { requireAuth, requireAdmin, JWT_SECRET } from "../middlewares/auth.js";

const router = Router();

// ---------------------------------------------------------------------------
// Seed — ensure default admin exists on startup
// ---------------------------------------------------------------------------
export async function seedAdmin(): Promise<void> {
  try {
    const existing = await db
      .select()
      .from(usersTable)
      .where(eq(usersTable.role, "admin"))
      .limit(1);

    if (existing.length === 0) {
      const passwordHash = await bcrypt.hash("4824", 12);
      await db.insert(usersTable).values({
        username: "Black4824",
        passwordHash,
        role: "admin",
        status: "active",
      });
      console.log("[auth] Default admin account created (Black4824)");
    }
  } catch (err) {
    console.error("[auth] Failed to seed admin:", err);
  }
}

// ---------------------------------------------------------------------------
// POST /api/auth/login
// ---------------------------------------------------------------------------
router.post("/login", async (req: Request, res: Response) => {
  const { username, password } = req.body as { username?: string; password?: string };
  if (!username?.trim() || !password) {
    res.status(400).json({ error: "Username and password are required" });
    return;
  }

  try {
    const [user] = await db
      .select()
      .from(usersTable)
      .where(eq(usersTable.username, username.trim()))
      .limit(1);

    if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
      res.status(401).json({ error: "Invalid username or password" });
      return;
    }

    if (user.status === "disabled") {
      res.status(403).json({ error: "Account is disabled. Contact your administrator." });
      return;
    }

    const token = jwt.sign(
      { id: user.id, username: user.username, role: user.role },
      JWT_SECRET,
      { expiresIn: "7d" }
    );

    res.json({ token, role: user.role, username: user.username });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// ---------------------------------------------------------------------------
// GET /api/auth/me
// ---------------------------------------------------------------------------
router.get("/me", requireAuth, (req: Request, res: Response) => {
  res.json(req.user);
});

// ---------------------------------------------------------------------------
// GET /api/auth/users  (admin only)
// ---------------------------------------------------------------------------
router.get("/users", requireAdmin, async (_req: Request, res: Response) => {
  try {
    const users = await db
      .select({
        id: usersTable.id,
        username: usersTable.username,
        role: usersTable.role,
        status: usersTable.status,
        createdAt: usersTable.createdAt,
      })
      .from(usersTable)
      .orderBy(usersTable.createdAt);
    res.json(users);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// ---------------------------------------------------------------------------
// POST /api/auth/users  (admin only)
// ---------------------------------------------------------------------------
router.post("/users", requireAdmin, async (req: Request, res: Response) => {
  const { username, password, role } = req.body as {
    username?: string;
    password?: string;
    role?: string;
  };

  if (!username?.trim() || !password) {
    res.status(400).json({ error: "Username and password are required" });
    return;
  }

  const assignedRole = role === "admin" ? "admin" : "user";

  try {
    const passwordHash = await bcrypt.hash(password, 12);
    const [created] = await db
      .insert(usersTable)
      .values({ username: username.trim(), passwordHash, role: assignedRole, status: "active" })
      .returning({ id: usersTable.id, username: usersTable.username, role: usersTable.role });
    res.status(201).json(created);
  } catch (err) {
    const msg = (err as Error).message;
    if (msg.includes("unique")) {
      res.status(409).json({ error: "Username already exists" });
    } else {
      res.status(500).json({ error: msg });
    }
  }
});

// ---------------------------------------------------------------------------
// PUT /api/auth/users/:id  (admin only — edit username/role)
// ---------------------------------------------------------------------------
router.put("/users/:id", requireAdmin, async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const { username, role } = req.body as { username?: string; role?: string };

  if (!username?.trim()) {
    res.status(400).json({ error: "Username is required" });
    return;
  }

  try {
    const [updated] = await db
      .update(usersTable)
      .set({
        username: username.trim(),
        ...(role === "admin" || role === "user" ? { role } : {}),
      })
      .where(eq(usersTable.id, id))
      .returning({ id: usersTable.id, username: usersTable.username, role: usersTable.role });

    if (!updated) { res.status(404).json({ error: "User not found" }); return; }
    res.json(updated);
  } catch (err) {
    const msg = (err as Error).message;
    if (msg.includes("unique")) {
      res.status(409).json({ error: "Username already exists" });
    } else {
      res.status(500).json({ error: msg });
    }
  }
});

// ---------------------------------------------------------------------------
// DELETE /api/auth/users/:id  (admin only)
// ---------------------------------------------------------------------------
router.delete("/users/:id", requireAdmin, async (req: Request, res: Response) => {
  const id = Number(req.params.id);

  // Prevent self-deletion
  if (id === req.user!.id) {
    res.status(400).json({ error: "You cannot delete your own account" });
    return;
  }

  try {
    const [deleted] = await db
      .delete(usersTable)
      .where(eq(usersTable.id, id))
      .returning({ id: usersTable.id });

    if (!deleted) { res.status(404).json({ error: "User not found" }); return; }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// ---------------------------------------------------------------------------
// PUT /api/auth/users/:id/password  (admin only)
// ---------------------------------------------------------------------------
router.put("/users/:id/password", requireAdmin, async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const { password } = req.body as { password?: string };

  if (!password) {
    res.status(400).json({ error: "New password is required" });
    return;
  }

  try {
    const passwordHash = await bcrypt.hash(password, 12);
    const [updated] = await db
      .update(usersTable)
      .set({ passwordHash })
      .where(eq(usersTable.id, id))
      .returning({ id: usersTable.id });

    if (!updated) { res.status(404).json({ error: "User not found" }); return; }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// ---------------------------------------------------------------------------
// PUT /api/auth/users/:id/status  (admin only)
// ---------------------------------------------------------------------------
router.put("/users/:id/status", requireAdmin, async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const { status } = req.body as { status?: string };

  if (status !== "active" && status !== "disabled") {
    res.status(400).json({ error: "Status must be 'active' or 'disabled'" });
    return;
  }

  // Prevent self-disable
  if (id === req.user!.id) {
    res.status(400).json({ error: "You cannot change your own account status" });
    return;
  }

  try {
    const [updated] = await db
      .update(usersTable)
      .set({ status })
      .where(eq(usersTable.id, id))
      .returning({ id: usersTable.id, status: usersTable.status });

    if (!updated) { res.status(404).json({ error: "User not found" }); return; }
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

export default router;
