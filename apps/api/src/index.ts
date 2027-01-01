import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createDatabase } from "./db/index.js";
import { runMigrations } from "./db/migrate.js";
import { LocalVolumeStorage } from "./storage/local.js";

async function main() {
  const config = loadConfig();
  await runMigrations(config.databaseUrl);

  const { db, pool } = createDatabase(config.databaseUrl);
  const storage = new LocalVolumeStorage(config.storageDir);
  const app = createApp({ db, storage, config });

  const server = serve(
    {
      fetch: app.fetch,
      port: config.apiPort,
    },
    (info) => {
      console.log(`en-paper2jp API listening on http://localhost:${info.port}`);
    },
  );

  const shutdown = () => {
    console.log("Shutting down API server...");
    server.close(() => {
      void pool.end().finally(() => process.exit(0));
    });
  };

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((err) => {
  console.error("Failed to start API server:", err);
  process.exit(1);
});
