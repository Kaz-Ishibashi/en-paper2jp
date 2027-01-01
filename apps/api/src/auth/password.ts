import crypto from "node:crypto";
import { promisify } from "node:util";

const scryptAsync = promisify(crypto.scrypt) as (
  password: string,
  salt: string,
  keylen: number,
  options: crypto.ScryptOptions,
) => Promise<Buffer>;

const KEY_LENGTH = 64;
const SCRYPT_N = 32768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const HEX_128_RE = /^[0-9a-f]{128}$/i;
const SALT_HEX_RE = /^[0-9a-f]{32}$/i;
const DUMMY_SALT = crypto.randomBytes(16).toString("hex");
const DUMMY_HASH = Buffer.alloc(KEY_LENGTH, 0);

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = await scryptAsync(password, salt, KEY_LENGTH, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt}$${derived.toString("hex")}`;
}

export async function verifyDummyPassword(password: string): Promise<void> {
  const derived = await scryptAsync(password, DUMMY_SALT, KEY_LENGTH, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  if (derived.length === DUMMY_HASH.length) {
    crypto.timingSafeEqual(derived, DUMMY_HASH);
  }
}

export async function verifyPassword(
  password: string,
  storedHash: string,
): Promise<boolean> {
  if (!password || password.length > 128) {
    return false;
  }

  const parts = storedHash.split("$");
  let N = 16384;
  let r = 8;
  let p = 1;
  let salt = "";
  let expectedHex = "";

  if (parts.length === 6 && parts[0] === "scrypt") {
    N = Number(parts[1]);
    r = Number(parts[2]);
    p = Number(parts[3]);
    salt = parts[4] ?? "";
    expectedHex = parts[5] ?? "";
    if (
      !Number.isInteger(N) ||
      N < 16384 ||
      N > 131072 ||
      (N & (N - 1)) !== 0 ||
      !Number.isInteger(r) ||
      r < 1 ||
      r > 16 ||
      !Number.isInteger(p) ||
      p < 1 ||
      p > 4
    ) {
      return false;
    }
  } else if (parts.length === 3 && parts[0] === "scrypt") {
    // Legacy Phase 1 format: scrypt$<salt>$<hex>
    salt = parts[1] ?? "";
    expectedHex = parts[2] ?? "";
  } else {
    return false;
  }

  if (!SALT_HEX_RE.test(salt) || !HEX_128_RE.test(expectedHex)) {
    return false;
  }

  const expected = Buffer.from(expectedHex, "hex");
  if (expected.length !== KEY_LENGTH) {
    return false;
  }

  const derived = await scryptAsync(password, salt, KEY_LENGTH, {
    N,
    r,
    p,
    maxmem: SCRYPT_MAXMEM,
  });
  if (derived.length !== KEY_LENGTH) {
    return false;
  }
  return crypto.timingSafeEqual(derived, expected);
}
