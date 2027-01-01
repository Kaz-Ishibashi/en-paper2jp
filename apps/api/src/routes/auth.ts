import { zValidator } from "@hono/zod-validator";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { LoginInputSchema, RegisterInputSchema } from "@en-paper2jp/schema";
import { hashPassword, verifyPassword } from "../auth/password.js";
import {
  createSession,
  destroySession,
  getUserFromSession,
  setSessionCookie,
} from "../auth/session.js";
import type { AppBindings } from "../auth/middleware.js";
import { authIdentities, users } from "../db/schema.js";

export const authRoutes = new Hono<AppBindings>()
  .post("/register", zValidator("json", RegisterInputSchema), async (c) => {
    const db = c.get("db");
    const config = c.get("config");
    const input = c.req.valid("json");
    const email = input.email.toLowerCase();

    const existing = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, email))
      .limit(1);
    if (existing.length > 0) {
      return c.json({ error: "このメールアドレスは既に登録されています" }, 409);
    }

    const passwordHash = await hashPassword(input.password);
    const createdUser = await db.transaction(async (tx) => {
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

    const { token, expiresAt } = await createSession(
      db,
      createdUser.id,
      config.sessionTtlDays,
    );
    setSessionCookie(c, token, expiresAt, config.cookieSecure);
    return c.json({ user: createdUser }, 201);
  })
  .post("/login", zValidator("json", LoginInputSchema), async (c) => {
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
      return c.json({ error: "メールアドレスまたはパスワードが正しくありません" }, 401);
    }

    const ok = await verifyPassword(input.password, record.passwordHash);
    if (!ok) {
      return c.json({ error: "メールアドレスまたはパスワードが正しくありません" }, 401);
    }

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
  .post("/logout", async (c) => {
    await destroySession(c, c.get("db"));
    return c.json({ ok: true });
  })
  .get("/me", async (c) => {
    const user = await getUserFromSession(c, c.get("db"));
    if (!user) {
      return c.json({ error: "ログインしていません" }, 401);
    }
    return c.json({ user });
  });
