import fs from "node:fs/promises";
import path from "node:path";
import type { StorageAdapter } from "./interface.js";

export class LocalVolumeStorage implements StorageAdapter {
  private readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = path.resolve(rootDir);
  }

  resolveSafePath(key: string): string {
    const normalized = key.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!normalized || normalized.includes("\0")) {
      throw new Error("Invalid storage key");
    }
    const resolved = path.resolve(this.rootDir, normalized);
    if (resolved !== this.rootDir && !resolved.startsWith(this.rootDir + path.sep)) {
      throw new Error("Storage path traversal detected");
    }
    return resolved;
  }

  async putBuffer(key: string, data: Buffer): Promise<void> {
    const targetPath = this.resolveSafePath(key);
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.writeFile(targetPath, data);
  }

  async getBuffer(key: string): Promise<Buffer> {
    const targetPath = this.resolveSafePath(key);
    return fs.readFile(targetPath);
  }

  async exists(key: string): Promise<boolean> {
    try {
      const targetPath = this.resolveSafePath(key);
      await fs.access(targetPath);
      return true;
    } catch {
      return false;
    }
  }

  async deletePrefix(prefix: string): Promise<void> {
    const targetPath = this.resolveSafePath(prefix);
    await fs.rm(targetPath, { recursive: true, force: true });
  }

  async copyPrefix(srcPrefix: string, destPrefix: string): Promise<void> {
    const srcPath = this.resolveSafePath(srcPrefix);
    const destPath = this.resolveSafePath(destPrefix);
    try {
      const stat = await fs.stat(srcPath);
      if (!stat.isDirectory()) return;
    } catch {
      return;
    }
    await fs.mkdir(destPath, { recursive: true });
    await fs.cp(srcPath, destPath, { recursive: true, force: true });
  }
}
