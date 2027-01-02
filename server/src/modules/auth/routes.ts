import { Router, type Request, type Response } from 'express';
import { body } from 'express-validator';
import { authenticate } from '../../middleware/auth.js';
import { validate } from '../../middleware/validation.js';
import { asyncHandler } from '../../middleware/error.js';
import { rateLimit } from '../../middleware/rate-limit.js';
import { db, isPostgresConfigured } from '../../db/index.js';
import { transaction, WorkflowError } from '../../db/transaction.js';
import { config } from '../../config.js';
import { logger } from '../../logger.js';
import { assertCaptcha, hashOpaqueToken, randomOpaqueToken, verifyCaptcha } from '../../lib/security.js';
import {
  decryptTotpSecret,
  encryptTotpSecret,
  generateTotpSecret,
  totpOtpauthUri,
  verifyTotp,
} from '../../lib/totp.js';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { hash as argonHash, verify as argonVerify, Algorithm } from '@node-rs/argon2';
import { v4 as uuidv4 } from 'uuid';
import type { SignOptions } from 'jsonwebtoken';
import {
  createHash,
  createHmac,
  randomBytes,
  randomInt,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';

const router = Router();

const REFRESH_COOKIE = 'shopora_refresh';
const REFRESH_COOKIE_PATH = '/api/v1/auth';
const MAX_FAILED_LOGINS = 5;
const LOCK_MINUTES = 15;

const ARGON_OPTIONS = {
  algorithm: Algorithm.Argon2id,
  memoryCost: 65536,
  timeCost: 3,
  parallelism: 1,
};

const dummyHashPromise = argonHash(randomUUID(), ARGON_OPTIONS).catch(() => '');

type Queryable = {
  query(text: string, params?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>;
};

/** Use a real transaction on PostgreSQL; the demo store runs statements directly. */
async function run<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
  if (isPostgresConfigured()) return transaction((client) => fn(client));
  return fn(db());
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function parseTtlSeconds(value: string, fallback: number): number {
  const match = /^(\d+)\s*([smhd])?$/i.exec(value.trim());
  if (!match) return fallback;
  const amount = Number(match[1]);
  const unit = (match[2] ?? 's').toLowerCase();
  return amount * ({ s: 1, m: 60, h: 3600, d: 86400 }[unit] ?? 1);
}

function accessTtlSeconds(): number {
  return parseTtlSeconds(config.jwtAccessTtl, 900);
}

function refreshTtlSeconds(): number {
  return parseTtlSeconds(config.jwtRefreshTtl, 7 * 86400);
}

async function hashPassword(password: string): Promise<string> {
  return argonHash(password, ARGON_OPTIONS);
}

async function comparePassword(plain: string, stored: string): Promise<boolean> {
  try {
    if (stored.startsWith('$argon2')) return await argonVerify(stored, plain);
    if (stored.startsWith('$2')) return await bcrypt.compare(plain, stored);
  } catch {
    return false;
  }
  return false;
}

/** Burn comparable CPU when the account does not exist to blunt timing enumeration. */
async function verifyDummy(password: string): Promise<void> {
  const dummy = await dummyHashPromise;
  if (dummy) await argonVerify(dummy, password).catch(() => false);
}

function publicUser(user: { id: string; email?: string | null; role: string; phone?: string | null }) {
  return { id: user.id, email: user.email ?? null, phone: user.phone ?? null, role: user.role };
}

function captchaTokenFromBody(req: Request): unknown {
  return req.body?.captchaToken ?? req.body?.turnstileToken ?? req.body?.recaptchaToken;
}

async function assertRequestCaptcha(req: Request): Promise<void> {
  const result = await verifyCaptcha(captchaTokenFromBody(req), req.ip ?? null);
  assertCaptcha(result);
}

const STEP_UP_MINUTES = 15;

async function createStepUpGrant(q: Queryable, userId: string): Promise<string> {
  const token = randomOpaqueToken(32);
  await q.query(
    `INSERT INTO admin_step_up_grants (id, user_id, expires_at, token_hash)
     VALUES ($1, $2, $3, $4)`,
    [
      uuidv4(),
      userId,
      new Date(Date.now() + STEP_UP_MINUTES * 60 * 1000).toISOString(),
      hashOpaqueToken(token),
    ],
  );
  return token;
}

function readCookie(req: Request, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) {
      try {
        return decodeURIComponent(part.slice(index + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function setRefreshCookie(res: Response, raw: string): void {
  res.cookie(REFRESH_COOKIE, raw, {
    httpOnly: true,
    secure: config.nodeEnv === 'production',
    sameSite: 'strict',
    path: REFRESH_COOKIE_PATH,
    maxAge: refreshTtlSeconds() * 1000,
  });
}

function clearRefreshCookie(res: Response): void {
  res.clearCookie(REFRESH_COOKIE, {
    httpOnly: true,
    secure: config.nodeEnv === 'production',
    sameSite: 'strict',
    path: REFRESH_COOKIE_PATH,
  });
}

async function createAccessToken(q: Queryable, user: { id: string; email?: string | null; role: string }): Promise<string> {
  const token = jwt.sign(
    { sub: user.id, email: user.email ?? undefined, role: user.role },
    config.jwtAccessSecret as string,
    { expiresIn: config.jwtAccessTtl, jwtid: uuidv4(), algorithm: 'HS256' } as SignOptions,
  );
  const expiry = (jwt.decode(token) as { exp: number }).exp;
  await q.query('INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, $2, $3)', [
    user.id,
    sha256(token),
    new Date(expiry * 1000).toISOString(),
  ]);
  return token;
}

async function createRefreshToken(
  q: Queryable,
  userId: string,
  familyId: string,
  req: Request,
): Promise<{ id: string; token: string }> {
  const id = uuidv4();
  const token = randomBytes(48).toString('base64url');
  const expiresAt = new Date(Date.now() + refreshTtlSeconds() * 1000).toISOString();
  const agent = String(req.headers['user-agent'] ?? '').slice(0, 300) || null;
  await q.query(
    'INSERT INTO refresh_tokens (id, user_id, family_id, token_hash, expires_at, user_agent) VALUES ($1, $2, $3, $4, $5, $6)',
    [id, userId, familyId, sha256(token), expiresAt, agent],
  );
  return { id, token };
}

async function issueSession(
  q: Queryable,
  user: { id: string; email?: string | null; role: string; phone?: string | null },
  req: Request,
  res: Response,
) {
  const refresh = await createRefreshToken(q, user.id, uuidv4(), req);
  const token = await createAccessToken(q, user);
  setRefreshCookie(res, refresh.token);
  return { token, refreshToken: refresh.token, expiresIn: accessTtlSeconds() };
}

// ---------------------------------------------------------------------------
// Email + password
// ---------------------------------------------------------------------------

/** POST /auth/register */
router.post(
  '/register',
  rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    name: 'register',
    keyGenerator: (req) => (typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : undefined),
  }),
  [
    body('email').isEmail().normalizeEmail(),
    body('password').isString().bail().isLength({ min: 8, max: 128 }),
    body('role').optional().isIn(['customer', 'provider']),
    body('captchaToken').optional().isString(),
    body('turnstileToken').optional().isString(),
    body('recaptchaToken').optional().isString(),
  ],
  validate,
  asyncHandler(async (req, res) => {
    await assertRequestCaptcha(req);
    const { email, password, role = 'customer' } = req.body;

    const existing = await db().query('SELECT id FROM users WHERE email = $1', [email]);
    if (existing.rows.length > 0) {
      res.status(409).json({ error: 'conflict', message: 'Email already registered' });
      return;
    }

    const id = uuidv4();
    const passwordHash = await hashPassword(password);
    try {
      await db().query(
        'INSERT INTO users (id, email, password_hash, role, is_active) VALUES ($1, $2, $3, $4, true)',
        [id, email, passwordHash, role],
      );
    } catch (error) {
      if ((error as { code?: string }).code === '23505') {
        res.status(409).json({ error: 'conflict', message: 'Email already registered' });
        return;
      }
      throw error;
    }

    const user = { id, email, role };
    const session = await issueSession(db(), user, req, res);
    logger.info({ userId: id, role }, 'User registered');

    res.status(201).json({ user: publicUser(user), ...session });
  }),
);

/** POST /auth/login */
router.post(
  '/login',
  rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    name: 'login',
    keyGenerator: (req) => (typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : undefined),
  }),
  [
    body('email').isEmail().normalizeEmail(),
    body('password').isString().notEmpty(),
  ],
  validate,
  asyncHandler(async (req, res) => {
    const { email, password } = req.body;

    const result = await db().query(
      'SELECT id, email, password_hash, role, is_active, phone, failed_login_attempts, locked_until FROM users WHERE email = $1',
      [email],
    );
    const user = result.rows[0];
    const now = Date.now();
    if (user?.locked_until && new Date(user.locked_until).getTime() > now) {
      const retry = Math.max(1, Math.ceil((new Date(user.locked_until).getTime() - now) / 1000));
      res.setHeader('Retry-After', String(retry));
      res.status(429).json({
        error: 'rate_limited',
        message: 'Too many sign-in attempts. Please try again later.',
        retry_after: retry,
      });
      return;
    }

    const valid = user?.password_hash ? await comparePassword(password, user.password_hash) : false;
    if (!user || !valid) {
      if (user) {
        const lockExpired = user.locked_until && new Date(user.locked_until).getTime() <= now;
        const attempts = (lockExpired ? 0 : Number(user.failed_login_attempts ?? 0)) + 1;
        const lockedUntil =
          attempts >= MAX_FAILED_LOGINS ? new Date(now + LOCK_MINUTES * 60 * 1000).toISOString() : null;
        await db().query('UPDATE users SET failed_login_attempts = $2, locked_until = $3 WHERE id = $1', [
          user.id,
          attempts,
          lockedUntil,
        ]);
      } else {
        await verifyDummy(password);
      }
      res.status(401).json({ error: 'unauthorized', message: 'Invalid credentials' });
      return;
    }
    if (user.is_active === false) {
      res.status(403).json({ error: 'forbidden', message: 'Account deactivated' });
      return;
    }

    // Transparently upgrade legacy bcrypt hashes to Argon2id on successful login.
    if (typeof user.password_hash === 'string' && user.password_hash.startsWith('$2')) {
      await db().query('UPDATE users SET password_hash = $2 WHERE id = $1', [
        user.id,
        await hashPassword(password),
      ]);
    }
    await db().query(
      'UPDATE users SET failed_login_attempts = $2, locked_until = $3, last_login_at = now() WHERE id = $1',
      [user.id, 0, null],
    );

    const session = await issueSession(db(), user, req, res);
    res.json({ user: publicUser(user), ...session });
  }),
);

/** POST /auth/refresh — rotate refresh token; reuse revokes the whole family. */
router.post(
  '/refresh',
  rateLimit({ windowMs: 15 * 60 * 1000, max: 120, name: 'refresh' }),
  asyncHandler(async (req, res) => {
    const raw =
      (typeof req.body?.refreshToken === 'string' && req.body.refreshToken) ||
      readCookie(req, REFRESH_COOKIE);
    if (!raw || raw.length > 256) {
      clearRefreshCookie(res);
      res.status(401).json({ error: 'unauthorized', message: 'Session expired. Please sign in again.' });
      return;
    }
    const rotated = await run(async (q) => {
      const found = await q.query('SELECT * FROM refresh_tokens WHERE token_hash = $1', [sha256(raw)]);
      const row = found.rows[0];
      if (!row) return null;
      const now = new Date();
      if (row.revoked_at) {
        // A revoked token was replayed: assume theft and kill the whole family.
        // Return (rather than throw) so the revocation commits with the transaction.
        await q.query('UPDATE refresh_tokens SET revoked_at = $2 WHERE family_id = $1', [
          row.family_id,
          now.toISOString(),
        ]);
        return null;
      }
      if (new Date(row.expires_at).getTime() <= now.getTime()) return null;
      const users = await q.query('SELECT id, email, role, is_active, phone FROM users WHERE id = $1', [row.user_id]);
      const user = users.rows[0];
      if (!user || user.is_active === false) return null;

      const next = await createRefreshToken(q, user.id, row.family_id, req);
      const claimed = await q.query(
        'UPDATE refresh_tokens SET revoked_at = $2, replaced_by = $3 WHERE id = $1 AND revoked_at IS NULL',
        [row.id, now.toISOString(), next.id],
      );
      if (!claimed.rowCount) {
        await q.query('UPDATE refresh_tokens SET revoked_at = $2 WHERE family_id = $1', [
          row.family_id,
          now.toISOString(),
        ]);
        return null;
      }
      const token = await createAccessToken(q, user);
      return { user: publicUser(user), token, refreshToken: next.token, expiresIn: accessTtlSeconds() };
    });
    if (!rotated) {
      clearRefreshCookie(res);
      res.status(401).json({ error: 'unauthorized', message: 'Session expired. Please sign in again.' });
      return;
    }
    setRefreshCookie(res, rotated.refreshToken);
    res.json(rotated);
  }),
);

/** POST /auth/logout — revoke current access session and supplied refresh token. */
router.post(
  '/logout',
  authenticate,
  asyncHandler(async (req, res) => {
    const header = req.headers.authorization ?? '';
    if (header.startsWith('Bearer ')) {
      await db().query('DELETE FROM sessions WHERE token_hash = $1', [sha256(header.slice(7))]);
    }
    const raw =
      (typeof req.body?.refreshToken === 'string' && req.body.refreshToken) ||
      readCookie(req, REFRESH_COOKIE);
    if (raw) {
      await db().query('UPDATE refresh_tokens SET revoked_at = $2 WHERE token_hash = $1', [
        sha256(raw),
        new Date().toISOString(),
      ]);
    }
    clearRefreshCookie(res);
    res.json({ message: 'Logged out' });
  }),
);

/** POST /auth/logout-all — sign out every device. */
router.post(
  '/logout-all',
  authenticate,
  asyncHandler(async (req, res) => {
    await db().query('DELETE FROM sessions WHERE user_id = $1', [req.user!.id]);
    await db().query('UPDATE refresh_tokens SET revoked_at = $2 WHERE user_id = $1', [
      req.user!.id,
      new Date().toISOString(),
    ]);
    clearRefreshCookie(res);
    res.json({ message: 'Signed out on all devices' });
  }),
);

/** POST /auth/change-password — verify current password, then revoke all sessions. */
router.post(
  '/change-password',
  authenticate,
  rateLimit({ windowMs: 15 * 60 * 1000, max: 10, name: 'change-password' }),
  [
    body('currentPassword').isString().notEmpty(),
    body('newPassword').isString().bail().isLength({ min: 8, max: 128 }),
  ],
  validate,
  asyncHandler(async (req, res) => {
    const { currentPassword, newPassword } = req.body;
    const result = await db().query('SELECT id, email, role, phone, password_hash, is_active FROM users WHERE id = $1', [
      req.user!.id,
    ]);
    const user = result.rows[0];
    if (!user || !user.password_hash || !(await comparePassword(currentPassword, user.password_hash))) {
      res.status(401).json({ error: 'unauthorized', message: 'Current password is incorrect' });
      return;
    }
    if (await comparePassword(newPassword, user.password_hash)) {
      res.status(400).json({ error: 'bad_request', message: 'Choose a password you have not used here before' });
      return;
    }
    const passwordHash = await hashPassword(newPassword);
    await db().query(
      'UPDATE users SET password_hash = $2, password_changed_at = now(), failed_login_attempts = $3, locked_until = $4 WHERE id = $1',
      [user.id, passwordHash, 0, null],
    );
    await db().query('DELETE FROM sessions WHERE user_id = $1', [user.id]);
    await db().query('UPDATE refresh_tokens SET revoked_at = $2 WHERE user_id = $1', [
      user.id,
      new Date().toISOString(),
    ]);
    const session = await issueSession(db(), user, req, res);
    res.json({ message: 'Password updated', ...session });
  }),
);

/** GET /me */
router.get(
  '/me',
  authenticate,
  asyncHandler(async (req, res) => {
    const result = await db().query(
      'SELECT id, email, phone, role, is_active, email_verified, phone_verified, language, mfa_enabled_at FROM users WHERE id = $1',
      [req.user!.id],
    );
    const user = result.rows[0];
    if (!user) {
      res.status(404).json({ error: 'not_found', message: 'User not found' });
      return;
    }
    res.json({ user: { ...user, mfaEnabled: Boolean(user.mfa_enabled_at) } });
  }),
);

// ---------------------------------------------------------------------------
// Admin MFA (TOTP enrollment + short-lived step-up grants)
// ---------------------------------------------------------------------------

router.get(
  '/mfa/status',
  authenticate,
  asyncHandler(async (req, res) => {
    const result = await db().query(
      'SELECT mfa_enabled_at FROM users WHERE id = $1',
      [req.user!.id],
    );
    const user = result.rows[0];
    res.json({
      enabled: Boolean(user?.mfa_enabled_at),
      requiredForAdmin: config.requireAdminMfa && (req.user!.role === 'admin' || req.user!.role === 'support'),
    });
  }),
);

router.post(
  '/mfa/setup',
  authenticate,
  rateLimit({ windowMs: 15 * 60 * 1000, max: 10, name: 'mfa-setup' }),
  asyncHandler(async (req, res) => {
    if (!['admin', 'support'].includes(req.user!.role)) {
      throw new WorkflowError(403, 'MFA setup is available to administrators and support staff.');
    }
    const secret = generateTotpSecret();
    const encrypted = encryptTotpSecret(secret);
    await db().query(
      'UPDATE users SET mfa_secret_encrypted = $2, mfa_updated_at = now() WHERE id = $1',
      [req.user!.id, encrypted],
    );
    const account = req.user!.email || req.user!.id;
    res.json({
      secret,
      otpauthUri: totpOtpauthUri(secret, account),
      issuer: config.mfaIssuer,
    });
  }),
);

router.post(
  '/mfa/verify',
  authenticate,
  rateLimit({ windowMs: 15 * 60 * 1000, max: 20, name: 'mfa-verify' }),
  [body('code').isString().notEmpty()],
  validate,
  asyncHandler(async (req, res) => {
    const code = String(req.body.code ?? '');
    const result = await db().query(
      'SELECT mfa_secret_encrypted, mfa_enabled_at, mfa_last_step FROM users WHERE id = $1',
      [req.user!.id],
    );
    const user = result.rows[0];
    const secret = decryptTotpSecret(user?.mfa_secret_encrypted);
    if (!secret) throw new WorkflowError(400, 'Start MFA setup before verifying a code.');
    const verification = verifyTotp(secret, code, user?.mfa_last_step ?? null);
    if (!verification.valid || verification.step === undefined) {
      throw new WorkflowError(401, 'That authenticator code is incorrect or has already been used.');
    }
    await db().query(
      'UPDATE users SET mfa_enabled_at = COALESCE(mfa_enabled_at, now()), mfa_last_step = $2, mfa_updated_at = now() WHERE id = $1',
      [req.user!.id, verification.step],
    );
    res.json({ enabled: true, verifiedStep: verification.step });
  }),
);

router.post(
  '/mfa/step-up',
  authenticate,
  rateLimit({ windowMs: 15 * 60 * 1000, max: 20, name: 'mfa-step-up' }),
  [body('code').isString().notEmpty()],
  validate,
  asyncHandler(async (req, res) => {
    const code = String(req.body.code ?? '');
    const granted = await run(async (q) => {
      const result = await q.query(
        'SELECT mfa_secret_encrypted, mfa_enabled_at, mfa_last_step FROM users WHERE id = $1',
        [req.user!.id],
      );
      const user = result.rows[0];
      const secret = decryptTotpSecret(user?.mfa_secret_encrypted);
      if (!secret || !user?.mfa_enabled_at) return null;
      const verification = verifyTotp(secret, code, user?.mfa_last_step ?? null);
      if (!verification.valid || verification.step === undefined) return null;
      await q.query(
        'UPDATE users SET mfa_last_step = $2, mfa_updated_at = now() WHERE id = $1',
        [req.user!.id, verification.step],
      );
      const stepUpToken = await createStepUpGrant(q, req.user!.id);
      return { stepUpToken, expiresIn: STEP_UP_MINUTES * 60 };
    });
    if (!granted) throw new WorkflowError(401, 'That authenticator code is incorrect or has already been used.');
    res.json(granted);
  }),
);

router.post(
  '/mfa/disable',
  authenticate,
  rateLimit({ windowMs: 15 * 60 * 1000, max: 10, name: 'mfa-disable' }),
  [body('code').isString().notEmpty(), body('password').optional().isString()],
  validate,
  asyncHandler(async (req, res) => {
    const result = await db().query(
      'SELECT mfa_secret_encrypted, mfa_enabled_at, mfa_last_step, password_hash FROM users WHERE id = $1',
      [req.user!.id],
    );
    const user = result.rows[0];
    const secret = decryptTotpSecret(user?.mfa_secret_encrypted);
    if (!secret || !user?.mfa_enabled_at) throw new WorkflowError(400, 'MFA is not enabled.');
    const verification = verifyTotp(secret, String(req.body.code ?? ''), user?.mfa_last_step ?? null);
    if (!verification.valid) throw new WorkflowError(401, 'That authenticator code is incorrect or has already been used.');
    if (user.password_hash && req.body.password) {
      const passwordOk = await comparePassword(String(req.body.password), user.password_hash);
      if (!passwordOk) throw new WorkflowError(401, 'Password is incorrect.');
    }
    await db().query(
      'UPDATE users SET mfa_secret_encrypted = NULL, mfa_enabled_at = NULL, mfa_last_step = NULL, mfa_updated_at = now() WHERE id = $1',
      [req.user!.id],
    );
    await db().query('DELETE FROM admin_step_up_grants WHERE user_id = $1', [req.user!.id]);
    res.json({ enabled: false });
  }),
);

// ---------------------------------------------------------------------------
// Phone OTP (primary sign-in for workers)
// ---------------------------------------------------------------------------

function normalizePhone(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const digits = input.replace(/[^\d+]/g, '');
  let national = '';
  if (digits.startsWith('+91')) national = digits.slice(3);
  else if (digits.startsWith('91') && digits.length === 12) national = digits.slice(2);
  else if (digits.startsWith('0') && digits.length === 11) national = digits.slice(1);
  else national = digits;
  if (!/^[6-9]\d{9}$/.test(national)) return null;
  return `+91${national}`;
}

function maskPhone(phone: string): string {
  return `${phone.slice(0, 5)}****${phone.slice(-2)}`;
}

function otpHash(phone: string, purpose: string, code: string): string {
  return createHmac('sha256', config.jwtAccessSecret).update(`${phone}:${purpose}:${code}`).digest('hex');
}

async function deliverOtp(phone: string, code: string): Promise<void> {
  if (config.smsProvider === 'log') {
    if (config.nodeEnv === 'production') throw new WorkflowError(503, 'Phone sign-in is not configured.');
    logger.info({ phone: maskPhone(phone) }, 'Phone OTP generated with development log provider');
    return;
  }
  if (config.smsProvider === 'twilio') {
    const { twilioAccountSid, twilioAuthToken, twilioFrom } = config;
    if (!twilioAccountSid || !twilioAuthToken || !twilioFrom) {
      throw new WorkflowError(503, 'Phone sign-in is not configured.');
    }
    const form = new URLSearchParams({
      To: phone,
      From: twilioFrom,
      Body: `${code} is your ShoporA verification code. It expires in 5 minutes. Never share it.`,
    });
    let response: Awaited<ReturnType<typeof fetch>>;
    try {
      response = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(twilioAccountSid)}/Messages.json`,
        {
          method: 'POST',
          headers: {
            Authorization: `Basic ${Buffer.from(`${twilioAccountSid}:${twilioAuthToken}`).toString('base64')}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: form,
          signal: AbortSignal.timeout(8000),
        },
      );
    } catch {
      throw new WorkflowError(502, 'Could not send the verification code. Please try again.');
    }
    if (!response.ok) {
      logger.warn({ status: response.status }, 'SMS provider rejected OTP');
      throw new WorkflowError(502, 'Could not send the verification code. Please try again.');
    }
    return;
  }
  throw new WorkflowError(503, 'Phone sign-in is not configured.');
}

/** POST /auth/otp/request */
router.post(
  '/otp/request',
  rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 15,
    name: 'otp-request-ip',
  }),
  rateLimit({
    windowMs: 10 * 60 * 1000,
    max: 5,
    name: 'otp-request-phone',
    keyGenerator: (req) => normalizePhone(req.body?.phone) ?? undefined,
  }),
  asyncHandler(async (req, res) => {
    await assertRequestCaptcha(req);
    const phone = normalizePhone(req.body?.phone);
    if (!phone) {
      res.status(400).json({ error: 'bad_request', message: 'Enter a valid 10-digit Indian mobile number.' });
      return;
    }
    const recent = await db().query('SELECT created_at FROM phone_verifications WHERE phone = $1', [phone]);
    const cutoff = Date.now() - 10 * 60 * 1000;
    const count = recent.rows.filter((row) => new Date(row.created_at).getTime() > cutoff).length;
    if (count >= 5) {
      res.status(429).json({ error: 'rate_limited', message: 'Too many codes requested. Try again in a few minutes.' });
      return;
    }

    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const id = uuidv4();
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
    await db().query(
      'INSERT INTO phone_verifications (id, phone, purpose, code_hash, expires_at, attempts, ip) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [id, phone, 'login', otpHash(phone, 'login', code), expiresAt, 0, req.ip ?? null],
    );
    await deliverOtp(phone, code);

    const devCode = config.smsProvider === 'log' && config.nodeEnv !== 'production' ? code : undefined;
    res.json({ sent: true, expiresIn: 300, ...(devCode ? { devCode } : {}) });
  }),
);

/** POST /auth/otp/verify */
router.post(
  '/otp/verify',
  rateLimit({ windowMs: 15 * 60 * 1000, max: 30, name: 'otp-verify' }),
  asyncHandler(async (req, res) => {
    const phone = normalizePhone(req.body?.phone);
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
    const requestedRole = req.body?.role === 'provider' ? 'provider' : 'customer';
    if (!phone || !/^\d{6}$/.test(code)) {
      res.status(400).json({ error: 'bad_request', message: 'Enter the 6-digit code sent to your phone.' });
      return;
    }
    const found = await db().query(
      'SELECT * FROM phone_verifications WHERE phone = $1 ORDER BY created_at DESC LIMIT 1',
      [phone],
    );
    const challenge = found.rows[0];
    const invalid = () =>
      res.status(401).json({ error: 'unauthorized', message: 'That code is incorrect or has expired.' });
    if (!challenge || challenge.consumed_at) return invalid();
    if (new Date(challenge.expires_at).getTime() <= Date.now() || Number(challenge.attempts ?? 0) >= 5) return invalid();

    const expected = Buffer.from(challenge.code_hash, 'hex');
    const actual = Buffer.from(otpHash(phone, challenge.purpose, code), 'hex');
    const matches = expected.length === actual.length && timingSafeEqual(expected, actual);
    if (!matches) {
      await db().query('UPDATE phone_verifications SET attempts = $2 WHERE id = $1', [
        challenge.id,
        Number(challenge.attempts ?? 0) + 1,
      ]);
      return invalid();
    }
    await db().query('UPDATE phone_verifications SET consumed_at = $2 WHERE id = $1', [
      challenge.id,
      new Date().toISOString(),
    ]);

    const existing = await db().query('SELECT id, email, phone, role, is_active, phone_verified FROM users WHERE phone = $1', [phone]);
    let user = existing.rows[0];
    if (!user) {
      const id = uuidv4();
      await db().query(
        'INSERT INTO users (id, email, phone, password_hash, role, is_active, phone_verified, failed_login_attempts) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
        [id, null, phone, null, requestedRole, true, true, 0],
      );
      user = { id, email: null, phone, role: requestedRole, is_active: true, phone_verified: true };
      logger.info({ userId: id, role: requestedRole }, 'User registered by phone');
    } else {
      if (user.is_active === false) {
        res.status(403).json({ error: 'forbidden', message: 'Account deactivated' });
        return;
      }
      if (user.phone_verified !== true) {
        await db().query('UPDATE users SET phone_verified = $2 WHERE id = $1', [user.id, true]);
      }
    }

    const session = await issueSession(db(), user, req, res);
    res.json({ user: publicUser(user), ...session });
  }),
);

export default router;
