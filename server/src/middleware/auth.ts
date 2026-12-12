import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { memoryDb, db } from '../db/index.js';
import { Role } from '../types/index.js';
import { createHash } from 'node:crypto';

export interface AuthenticatedRequest extends Request {
  user?: { id: string; email?: string; role: Role };
}

export async function authenticate(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    res.status(401).json({ error: 'unauthorized', message: 'Missing bearer token' });
    return;
  }

  const token = header.slice(7);
  try {
    const decoded = jwt.verify(token, config.jwtAccessSecret, { algorithms: ['HS256'] }) as {
      sub: string;
      email?: string;
      role: Role;
    };
    const sessions = await db().query('SELECT user_id, expires_at FROM sessions WHERE token_hash = $1', [createHash('sha256').update(token).digest('hex')]);
    if (sessions.rows[0]?.user_id !== decoded.sub || new Date(sessions.rows[0].expires_at).getTime() <= Date.now()) {
      res.status(401).json({ message: 'Session expired or revoked' }); return;
    }
    const result = await db().query('SELECT id, email, role, is_active FROM users WHERE id = $1', [decoded.sub]);
    const user = result.rows[0];
    if (!user || user.is_active === false) { res.status(401).json({ message: 'Account unavailable' }); return; }
    req.user = { id: user.id, email: user.email, role: user.role };
    next();
  } catch (err) {
    if (!(err instanceof jwt.JsonWebTokenError)) { next(err); return; }
    logger.warn({ err }, 'Invalid or expired token');
    res.status(401).json({ error: 'unauthorized', message: 'Invalid or expired token' });
  }
}

export function requireRole(...allowed: Role[]) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: 'unauthorized', message: 'Authentication required' });
      return;
    }
    if (!allowed.includes(req.user.role)) {
      res.status(403).json({ error: 'forbidden', message: 'Insufficient role' });
      return;
    }
    next();
  };
}

export async function requireOwnershipOrRole(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
  getOwnerId: () => Promise<string | null>,
  allowedRoles: Role[] = ['admin', 'support']
): Promise<void> {
  if (!req.user) {
    res.status(401).json({ error: 'unauthorized', message: 'Authentication required' });
    return;
  }
  if (allowedRoles.includes(req.user.role)) {
    next();
    return;
  }
  const ownerId = await getOwnerId();
  if (ownerId && ownerId === req.user.id) {
    next();
    return;
  }
  res.status(403).json({ error: 'forbidden', message: 'You do not own this resource' });
}
