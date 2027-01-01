import { createMiddleware } from "hono/factory";
import type { UserSummary } from "@en-paper2jp/schema";
import type { AppConfig } from "../config.js";
import type { Database } from "../db/index.js";
import type { StorageAdapter } from "../storage/interface.js";
import { getUserFromSession } from "./session.js";

export interface AppBindings {
  Variables: {
    user: UserSummary;
    db: Database;
    storage: StorageAdapter;
    config: AppConfig;
  };
}

export const requireAuth = createMiddleware<AppBindings>(async (c, next) => {
  const user = await getUserFromSession(c, c.get("db"));
  if (!user) {
    return c.json({ error: "ログインが必要です" }, 401);
  }
  c.set("user", user);
  await next();
});
