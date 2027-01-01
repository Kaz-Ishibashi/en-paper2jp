import { sql } from "drizzle-orm";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import type { AppBindings } from "./auth/middleware.js";
import type { AppConfig } from "./config.js";
import type { Database } from "./db/index.js";
import { authRoutes } from "./routes/auth.js";
import { glossaryRoutes } from "./routes/glossaries.js";
import { jobRoutes } from "./routes/jobs.js";
import { paperRoutes } from "./routes/papers.js";
import type { StorageAdapter } from "./storage/interface.js";

export interface AppDeps {
  db: Database;
  storage: StorageAdapter;
  config: AppConfig;
}

export function createApp(deps: AppDeps) {
  const base = new Hono<AppBindings>()
    .use("*", logger())
    .use(
      "/api/*",
      cors({
        origin: deps.config.webOrigin,
        credentials: true,
      }),
    )
    .use("*", async (c, next) => {
      c.set("db", deps.db);
      c.set("storage", deps.storage);
      c.set("config", deps.config);
      await next();
    })
    .onError((err, c) => {
      console.error("[api error]", err);
      return c.json({ error: "サーバーエラーが発生しました" }, 500);
    });

  const routes = base
    .get("/api/health", async (c) => {
      try {
        await c.get("db").execute(sql`SELECT 1`);
        return c.json({ status: "ok", db: "connected" });
      } catch (err) {
        console.error("[healthcheck failed]", err);
        return c.json({ status: "error", db: "disconnected" }, 503);
      }
    })
    .route("/api/auth", authRoutes)
    .route("/api/glossaries", glossaryRoutes)
    .route("/api/papers", paperRoutes)
    .route("/api/jobs", jobRoutes);

  return routes;
}

export type AppType = ReturnType<typeof createApp>;
