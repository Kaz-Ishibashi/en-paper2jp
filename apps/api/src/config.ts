import path from "node:path";
import dotenv from "dotenv";

dotenv.config({ path: path.resolve(process.cwd(), "../../.env") });
dotenv.config();

export interface AppConfig {
  databaseUrl: string;
  apiPort: number;
  webOrigin: string;
  cookieSecure: boolean;
  storageDir: string;
  maxUploadBytes: number;
  sessionTtlDays: number;
  labInviteCode: string;
  allowedEmailDomains: string[];
}

export function loadConfig(): AppConfig {
  const databaseUrl =
    process.env.DATABASE_URL ?? "postgres://paper2jp:paper2jp@localhost:5432/paper2jp";
  const apiPort = Number(process.env.API_PORT ?? "3001");
  const webOrigin = process.env.WEB_ORIGIN ?? "http://localhost:5173";
  const cookieSecure = (process.env.COOKIE_SECURE ?? "false").toLowerCase() === "true";
  const storageDir = path.resolve(process.env.STORAGE_DIR ?? "./data/storage");
  const maxUploadMb = Number(process.env.MAX_UPLOAD_MB ?? "50");
  const labInviteCode = (process.env.LAB_INVITE_CODE ?? "").trim();
  const allowedEmailDomains = (process.env.ALLOWED_EMAIL_DOMAINS ?? "")
    .split(",")
    .map((d) => d.trim().toLowerCase().replace(/^@/, ""))
    .filter(Boolean);

  return {
    databaseUrl,
    apiPort: Number.isFinite(apiPort) && apiPort > 0 ? apiPort : 3001,
    webOrigin,
    cookieSecure,
    storageDir,
    maxUploadBytes: Math.max(1, maxUploadMb) * 1024 * 1024,
    sessionTtlDays: 14,
    labInviteCode,
    allowedEmailDomains,
  };
}
