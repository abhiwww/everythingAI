import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { config } from '../config.js';

const IV_BYTES = 12;
const TAG_BYTES = 16;

function encryptionKey(): Buffer {
  const supplied = config.mfaEncryptionKey;
  if (supplied) {
    const decoded = Buffer.from(supplied, 'base64');
    if (decoded.length === 32) return decoded;
    return createHash('sha256').update(supplied).digest();
  }
  if (config.nodeEnv === 'production') {
    throw new Error('MFA_ENCRYPTION_KEY is required in production');
  }
  // Development-only fallback. Production always requires MFA_ENCRYPTION_KEY.
  return createHash('sha256').update(config.jwtAccessSecret).digest();
}

export function encryptSecret(plaintext: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString('base64url');
}

export function decryptSecret(encoded: string): string | null {
  try {
    const raw = Buffer.from(encoded, 'base64url');
    if (raw.length <= IV_BYTES + TAG_BYTES) return null;
    const iv = raw.subarray(0, IV_BYTES);
    const tag = raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
    const encrypted = raw.subarray(IV_BYTES + TAG_BYTES);
    const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}
