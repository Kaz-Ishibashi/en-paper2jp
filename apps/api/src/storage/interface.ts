export interface StorageAdapter {
  putBuffer(key: string, data: Buffer): Promise<void>;
  getBuffer(key: string): Promise<Buffer>;
  exists(key: string): Promise<boolean>;
  deletePrefix(prefix: string): Promise<void>;
  resolveSafePath(key: string): string;
}
