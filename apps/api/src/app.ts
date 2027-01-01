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

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function createApp(deps: AppDeps) {
  const allowedOrigins = new Set(
    deps.config.webOrigin
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );

  const base = new Hono<AppBindings>()
    .use("*", logger())
    .use(
      "/api/*",
      cors({
        origin: (origin) => {
          if (!origin) return undefined;
          return allowedOrigins.has(origin) ? origin : undefined;
        },
        credentials: true,
      }),
    )
    .use("/api/*", async (c, next) => {
      if (!SAFE_METHODS.has(c.req.method)) {
        const fetchSite = c.req.header("sec-fetch-site");
        if (fetchSite === "cross-site") {
          return c.json({ error: "不正な送信元からのリクエストです" }, 403);
        }
        const origin = c.req.header("origin");
        if (origin && !allowedOrigins.has(origin)) {
          return c.json({ error: "不正な送信元からのリクエストです" }, 403);
        }

        const reqPath = c.req.path;
        const isMultipartUpload = reqPath === "/api/papers" && c.req.method === "POST";
        const isLogout = reqPath === "/api/auth/logout" && c.req.method === "POST";
        if (!isMultipartUpload && !isLogout) {
          const contentType = c.req.header("content-type");
          const isDeleteWithoutBody = c.req.method === "DELETE" && !contentType;
          if (
            !isDeleteWithoutBody &&
            (!contentType || !contentType.toLowerCase().startsWith("application/json"))
          ) {
            return c.json(
              { error: "Content-Type は application/json を指定してください" },
              415,
            );
          }
        }
      }
      await next();
    })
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
