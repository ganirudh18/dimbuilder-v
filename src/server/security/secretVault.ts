import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/**
 * Local AES-256-GCM secret vault for encrypting credentials at rest (e.g. OneStream
 * environment client secrets). The master key comes from DIMBUILDER_SECRET_KEY and is
 * never persisted to the database.
 */

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const ENCODED_PREFIX = "enc:v1:";
const INSECURE_DEFAULT_KEY = "dimbuilder-insecure-default-secret-key-change-me";

let warnedAboutDefaultKey = false;

function resolveMasterKey(): Buffer {
  const configured = process.env.DIMBUILDER_SECRET_KEY;
  if (!configured && !warnedAboutDefaultKey) {
    warnedAboutDefaultKey = true;
    // eslint-disable-next-line no-console
    console.warn(
      "[secretVault] DIMBUILDER_SECRET_KEY is not set - using an insecure default key. " +
      "Set DIMBUILDER_SECRET_KEY in production before storing real credentials."
    );
  }
  return createHash("sha256").update(configured || INSECURE_DEFAULT_KEY).digest();
}

function decryptWithKey(payload: Buffer, key: Buffer): string {
  const iv = payload.subarray(0, IV_LENGTH);
  const authTag = payload.subarray(IV_LENGTH, IV_LENGTH + AUTH_TAG_LENGTH);
  const ciphertext = payload.subarray(IV_LENGTH + AUTH_TAG_LENGTH);
  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

/** Encrypts a plaintext secret for storage at rest. Empty strings pass through unchanged. */
export function encryptSecret(plaintext: string): string {
  if (!plaintext) return "";
  const key = resolveMasterKey();
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const payload = Buffer.concat([iv, authTag, ciphertext]);
  return ENCODED_PREFIX + payload.toString("base64");
}

/**
 * Decrypts a secret produced by encryptSecret. Values without the encoded prefix are
 * assumed to be legacy plaintext (pre-migration) and are returned unchanged. Values written
 * before DIMBUILDER_SECRET_KEY was configured (i.e. with the default key) are still readable;
 * they are re-encrypted with the configured key the next time they are saved.
 */
export function decryptSecret(stored: string | null | undefined): string {
  if (!stored || !stored.startsWith(ENCODED_PREFIX)) return stored ?? "";
  const payload = Buffer.from(stored.slice(ENCODED_PREFIX.length), "base64");
  try {
    return decryptWithKey(payload, resolveMasterKey());
  } catch (err) {
    if (!process.env.DIMBUILDER_SECRET_KEY) throw err;
    return decryptWithKey(payload, createHash("sha256").update(INSECURE_DEFAULT_KEY).digest());
  }
}

/** True if a stored value is already encrypted (used by migrations to avoid double-encrypting). */
export function isEncryptedSecret(stored: string | null | undefined): boolean {
  return typeof stored === "string" && stored.startsWith(ENCODED_PREFIX);
}
