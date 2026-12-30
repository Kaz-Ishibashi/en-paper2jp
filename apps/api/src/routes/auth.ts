import crypto from "node:crypto";
import { zValidator } from "@hono/zod-validator";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import {
  ChangePasswordInputSchema,
  LoginInputSchema,
  RegisterInputSchema,
} from "@en-paper2jp/schema";
import { hashPassword, verifyDummyPassword, verifyPassword } from "../auth/password.js";
import {
  createSession,
  destroySession,
  getUserFromSession,
  pruneExpiredSessions,
  setSessionCookie,
} from "../auth/session.js";
import { requireAuth, type AppBindings } from "../auth/middleware.js";
import { authIdentities, sessions, users } from "../db/schema.js";

function safeSecretEquals(provided: string, expected: string): boolean {
  const a = crypto.createHash("sha256").update(provided, "utf8").digest();
  const b = crypto.createHash("sha256").update(expected, "utf8").digest();
  return crypto.timingSafeEqual(a, b);
}

const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQUESTS = 30;
const authBuckets = new Map<string, { count: number; resetAt: number }>();

function checkAuthRateLimit(ip: string): boolean {
  if (process.env.DISABLE_RATE_LIMIT === "true") return true;
  const now = Date.now();
  const bucket = authBuckets.get(ip);
  if (!bucket || now >= bucket.resetAt) {
    authBuckets.set(ip, { count: 1, resetAt: now + RATE_WINDOW_MS });
    if (authBuckets.size > 2000) {
      for (const [k, v] of authBuckets) {
        if (now >= v.resetAt) authBuckets.delete(k);
      }
    }
    return true;
  }
  if (bucket.count >= RATE_MAX_REQUESTS) {
    return false;
  }
  bucket.count += 1;
  return true;
}

export function getClientKey(headers: Headers): string {
  // nginx overwrites X-Real-IP with $remote_addr, so it cannot be spoofed by clients.
  const realIp = headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  // The leftmost X-Forwarded-For entry is client-controlled; only trust the hop
  // appended by the nearest proxy (rightmost).
  const fwd = headers.get("x-forwarded-for");
  if (fwd) {
    const hops = fwd
      .split(",")
      .map((h) => h.trim())
      .filter(Boolean);
    return hops[hops.length - 1] ?? "unknown";
  }
  return "local";
}

function isPgUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: string; cause?: { code?: string } };
  return e.code === "23505" || e.cause?.code === "23505";
}

export const authRoutes = new Hono<AppBindings>()
  .get("/config", (c) => {
    const config = c.get("config");
    return c.json({
      inviteRequired: Boolean(config.labInviteCode),
      allowedEmailDomains: config.allowedEmailDomains,
    });
  })
  .post("/register", zValidator("json", RegisterInputSchema), async (c) => {
    if (!checkAuthRateLimit(getClientKey(c.req.raw.headers))) {
      return c.json({ error: "試行回数が多すぎます。少し待ってから再試行してください" }, 429);
    }
    const db = c.get("db");
    const config = c.get("config");
    const input = c.req.valid("json");
    const email = input.email.toLowerCase();

    if (
      config.labInviteCode &&
      !safeSecretEquals(input.inviteCode ?? "", config.labInviteCode)
    ) {
      return c.json({ error: "招待コードが正しくありません" }, 403);
    }
    if (config.allowedEmailDomains.length > 0) {
      const atIdx = email.lastIndexOf("@");
      const domain = atIdx >= 0 ? email.slice(atIdx + 1) : "";
      if (!config.allowedEmailDomains.includes(domain)) {
        return c.json({ error: "許可されたメールドメインのみ登録できます" }, 403);
      }
    }

    const existing = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, email))
      .limit(1);
    if (existing.length > 0) {
      return c.json({ error: "このメールアドレスは既に登録されています" }, 409);
    }

    const passwordHash = await hashPassword(input.password);
    let createdUser: { id: string; email: string; displayName: string; role: string };
    try {
      createdUser = await db.transaction(async (tx) => {
        const [user] = await tx
          .insert(users)
          .values({
            email,
            displayName: input.displayName,
            role: "member",
          })
          .returning({
            id: users.id,
            email: users.email,
            displayName: users.displayName,
            role: users.role,
          });

        if (!user) {
          throw new Error("Failed to create user");
        }

        await tx.insert(authIdentities).values({
          userId: user.id,
          provider: "password",
          providerAccountId: email,
          passwordHash,
        });

        return user;
      });
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        return c.json({ error: "このメールアドレスは既に登録されています" }, 409);
      }
      throw err;
    }

    void pruneExpiredSessions(db).catch(() => undefined);
    const { token, expiresAt } = await createSession(
      db,
      createdUser.id,
      config.sessionTtlDays,
    );
    setSessionCookie(c, token, expiresAt, config.cookieSecure);
    return c.json({ user: createdUser }, 201);
  })
  .post("/login", zValidator("json", LoginInputSchema), async (c) => {
    if (!checkAuthRateLimit(getClientKey(c.req.raw.headers))) {
      return c.json({ error: "試行回数が多すぎます。少し待ってから再試行してください" }, 429);
    }
    const db = c.get("db");
    const config = c.get("config");
    const input = c.req.valid("json");
    const email = input.email.toLowerCase();

    const rows = await db
      .select({
        userId: users.id,
        email: users.email,
        displayName: users.displayName,
        role: users.role,
        passwordHash: authIdentities.passwordHash,
      })
      .from(authIdentities)
      .innerJoin(users, eq(authIdentities.userId, users.id))
      .where(
        and(
          eq(authIdentities.provider, "password"),
          eq(authIdentities.providerAccountId, email),
        ),
      )
      .limit(1);

    const record = rows[0];
    if (!record || !record.passwordHash) {
      await verifyDummyPassword(input.password);
      return c.json({ error: "メールアドレスまたはパスワードが正しくありません" }, 401);
    }

    const ok = await verifyPassword(input.password, record.passwordHash);
    if (!ok) {
      return c.json({ error: "メールアドレスまたはパスワードが正しくありません" }, 401);
    }

    await destroySession(c, db, config.cookieSecure);
    void pruneExpiredSessions(db).catch(() => undefined);
    const { token, expiresAt } = await createSession(
      db,
      record.userId,
      config.sessionTtlDays,
    );
    setSessionCookie(c, token, expiresAt, config.cookieSecure);
    return c.json({
      user: {
        id: record.userId,
        email: record.email,
        displayName: record.displayName,
        role: record.role,
      },
    });
  })
  .post(
    "/password",
    requireAuth,
    zValidator("json", ChangePasswordInputSchema),
    async (c) => {
      if (!checkAuthRateLimit(getClientKey(c.req.raw.headers))) {
        return c.json({ error: "試行回数が多すぎます。少し待ってから再試行してください" }, 429);
      }
      const db = c.get("db");
      const config = c.get("config");
      const user = c.get("user");
      const input = c.req.valid("json");

      const idRows = await db
        .select({ id: authIdentities.id, passwordHash: authIdentities.passwordHash })
        .from(authIdentities)
        .where(
          and(eq(authIdentities.userId, user.id), eq(authIdentities.provider, "password")),
        )
        .limit(1);
      const identity = idRows[0];
      if (!identity || !identity.passwordHash) {
        return c.json({ error: "パスワード認証情報が見つかりません" }, 404);
      }

      const valid = await verifyPassword(input.currentPassword, identity.passwordHash);
      if (!valid) {
        return c.json({ error: "現在のパスワードが正しくありません" }, 401);
      }

      const nextHash = await hashPassword(input.newPassword);
      await db.transaction(async (tx) => {
        await tx
          .update(authIdentities)
          .set({ passwordHash: nextHash })
          .where(eq(authIdentities.id, identity.id));
        await tx.delete(sessions).where(eq(sessions.userId, user.id));
      });

      const { token, expiresAt } = await createSession(
        db,
        user.id,
        config.sessionTtlDays,
      );
      setSessionCookie(c, token, expiresAt, config.cookieSecure);
      return c.json({ ok: true });
    },
  )
  .post("/logout", async (c) => {
    const config = c.get("config");
    await destroySession(c, c.get("db"), config.cookieSecure);
    return c.json({ ok: true });
  })
  .get("/me", async (c) => {
    const user = await getUserFromSession(c, c.get("db"));
    if (!user) {
      return c.json({ error: "ログインしていません" }, 401);
    }
    return c.json({ user });
  });
