import { and, eq } from "drizzle-orm";
import { hashPassword } from "../auth/password.js";
import { loadConfig } from "../config.js";
import { createDatabase } from "../db/index.js";
import { authIdentities, sessions, users } from "../db/schema.js";

async function main() {
  const emailArg = (process.argv[2] ?? "").trim().toLowerCase();
  const passwordArg = process.argv[3] ?? process.env.NEW_PASSWORD ?? "";

  if (!emailArg || !emailArg.includes("@")) {
    console.error("Usage: pnpm reset-password <email> [new-password] (or set NEW_PASSWORD env)");
    process.exit(1);
  }
  if (passwordArg.length < 8 || passwordArg.length > 128) {
    console.error("Error: new password must be between 8 and 128 characters.");
    process.exit(1);
  }

  const config = loadConfig();
  const { db, pool } = createDatabase(config.databaseUrl);
  try {
    const updated = await db.transaction(async (tx) => {
      const userRows = await tx
        .select({ id: users.id, email: users.email })
        .from(users)
        .where(eq(users.email, emailArg))
        .limit(1);
      const user = userRows[0];
      if (!user) return null;

      const passwordHash = await hashPassword(passwordArg);
      const identityRows = await tx
        .update(authIdentities)
        .set({ passwordHash })
        .where(and(eq(authIdentities.userId, user.id), eq(authIdentities.provider, "password")))
        .returning({ id: authIdentities.id });

      if (identityRows.length === 0) {
        await tx.insert(authIdentities).values({
          userId: user.id,
          provider: "password",
          providerAccountId: user.email,
          passwordHash,
        });
      }

      const revoked = await tx
        .delete(sessions)
        .where(eq(sessions.userId, user.id))
        .returning({ id: sessions.id });

      return { email: user.email, revokedSessions: revoked.length };
    });

    if (!updated) {
      console.error(`Error: user not found for email ${emailArg}`);
      process.exitCode = 1;
      return;
    }

    console.log(
      `Password reset completed for ${updated.email}. Revoked ${updated.revokedSessions} session(s).`,
    );
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error("Password reset failed:", err);
  process.exit(1);
});
