import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';
import { db, isPostgresConfigured } from '../db/index.js';
import { logger } from '../logger.js';
import { WorkflowError } from '../db/transaction.js';

export interface CaptchaResult {
  valid: boolean;
  provider: string;
  reason?: string;
}

function captchaSecret(): string {
  return config.captchaProvider === 'cloudflare'
    ? config.turnstileSecretKey
    : config.captchaProvider === 'recaptcha'
      ? config.recaptchaSecretKey
      : '';
}

function captchaEndpoint(): string {
  return config.captchaProvider === 'cloudflare'
    ? 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
    : 'https://www.google.com/recaptcha/api/siteverify';
}

export async function verifyCaptcha(token: unknown, remoteIp?: string | null): Promise<CaptchaResult> {
  if (config.captchaProvider === 'none') {
    if (config.nodeEnv === 'production') {
      throw new WorkflowError(503, 'CAPTCHA is not configured');
    }
    if (process.env.NODE_ENV === 'test') return { valid: true, provider: 'none' };
    // Local development convenience: any non-empty token is accepted when no
    // provider is configured. Production startup refuses this configuration.
    return { valid: typeof token === 'string' && token.length > 0, provider: 'none' };
  }

  const secret = captchaSecret();
  if (!secret || typeof token !== 'string' || !token.trim()) {
    return { valid: false, provider: config.captchaProvider, reason: 'missing_token' };
  }

  const body = new URLSearchParams({ secret, response: token });
  if (remoteIp) body.set('remoteip', remoteIp);

  try {
    const response = await fetch(captchaEndpoint(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(8000),
    });
    const payload = await response.json().catch(() => null) as any;
    return {
      valid: Boolean(response.ok && payload?.success === true),
      provider: config.captchaProvider,
      reason: payload?.success === true ? undefined : 'provider_rejected',
    };
  } catch (error) {
    logger.warn({ err: error, provider: config.captchaProvider }, 'CAPTCHA verification failed');
    return { valid: false, provider: config.captchaProvider, reason: 'provider_unavailable' };
  }
}

export function assertCaptcha(result: CaptchaResult): void {
  if (!result.valid) {
    throw new WorkflowError(400, 'Please complete the security check and try again.');
  }
}

export function hashOpaqueToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function randomOpaqueToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function timingSafeStringEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export async function hasActiveStepUpGrant(userId: string): Promise<boolean> {
  if (!isPostgresConfigured()) return false;
  try {
    const result = await db().query(
      'SELECT id FROM admin_step_up_grants WHERE user_id = $1 AND expires_at > now() ORDER BY expires_at DESC LIMIT 1',
      [userId],
    );
    return result.rows.length > 0;
  } catch {
    return false;
  }
}

export async function consumeStepUpGrant(userId: string, rawToken: string): Promise<boolean> {
  if (!isPostgresConfigured() || !rawToken) return false;
  try {
    const result = await db().query(
      `UPDATE admin_step_up_grants
       SET expires_at = now()
       WHERE user_id = $1 AND token_hash = $2 AND expires_at > now()
       RETURNING id`,
      [userId, hashOpaqueToken(rawToken)],
    );
    return result.rows.length > 0;
  } catch {
    return hasActiveStepUpGrant(userId);
  }
}
