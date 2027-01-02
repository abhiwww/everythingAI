import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';
import { decryptSecret, encryptSecret } from './secret-box.js';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return output;
}

function base32Decode(input: string): Buffer | null {
  const normalized = input.toUpperCase().replace(/=+$/g, '').replace(/[\s-]/g, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of normalized) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index < 0) return null;
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

export function encryptTotpSecret(secret: string): string {
  return encryptSecret(secret);
}

export function decryptTotpSecret(encoded: string | null | undefined): string | null {
  if (!encoded) return null;
  return decryptSecret(encoded);
}

export function totpCode(secret: string, step: number): string {
  const key = base32Decode(secret);
  if (!key) throw new Error('Invalid TOTP secret');
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac('sha1', key).update(counter).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary = ((digest[offset] & 0x7f) << 24) | ((digest[offset + 1] & 0xff) << 16) | ((digest[offset + 2] & 0xff) << 8) | (digest[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, '0');
}

export function currentTotpStep(now = Date.now()): number {
  return Math.floor(now / 30_000);
}

export function verifyTotp(secret: string, submitted: string, lastStep?: number | null): { valid: boolean; step?: number } {
  const code = submitted.replace(/[\s-]/g, '');
  if (!/^\d{6}$/.test(code)) return { valid: false };
  const step = currentTotpStep();
  for (const candidate of [step - 1, step, step + 1]) {
    if (candidate < 0) continue;
    if (lastStep != null && candidate <= Number(lastStep)) continue;
    const expected = totpCode(secret, candidate);
    const left = Buffer.from(expected);
    const right = Buffer.from(code);
    if (left.length === right.length && timingSafeEqual(left, right)) {
      return { valid: true, step: candidate };
    }
  }
  return { valid: false };
}

export function totpOtpauthUri(secret: string, account: string): string {
  const issuer = encodeURIComponent(config.mfaIssuer || 'ShoporA');
  const label = encodeURIComponent(`${config.mfaIssuer || 'ShoporA'}:${account}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${issuer}&algorithm=SHA1&digits=6&period=30`;
}
