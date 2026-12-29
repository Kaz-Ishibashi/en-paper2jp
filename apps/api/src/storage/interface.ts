export interface StorageAdapter {
  putBuffer(key: string, data: Buffer): Promise<void>;
  getBuffer(key: string): Promise<Buffer>;
  exists(key: string): Promise<boolean>;
  deletePrefix(prefix: string): Promise<void>;
  copyPrefix(srcPrefix: string, destPrefix: string): Promise<void>;
  resolveSafePath(key: string): string;
}
