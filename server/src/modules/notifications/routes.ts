import { Router } from 'express';
import { z } from 'zod';
import { db } from '../../db/index.js';
import { authenticate } from '../../middleware/auth.js';
import { asyncHandler } from '../../middleware/error.js';
import { rateLimit } from '../../middleware/rate-limit.js';
import { WorkflowError } from '../../db/transaction.js';
import {
  deliverNotificationById,
  listNotifications,
  markNotificationRead,
  registerUserDevice,
} from './service.js';

const router = Router();

const deviceSchema = z.object({
  provider: z.enum(['expo', 'web']),
  token: z.string().trim().min(8).max(4096),
  platform: z.string().trim().max(64).optional(),
});

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new WorkflowError(400, 'Check the notification details and try again.');
  return result.data;
}

router.use(authenticate);

router.post(
  '/devices',
  rateLimit({ windowMs: 60 * 1000, max: 30, name: 'notifications-devices' }),
  asyncHandler(async (req, res) => {
    const input = parse(deviceSchema, req.body);
    const device = await registerUserDevice({
      userId: req.user!.id,
      provider: input.provider,
      token: input.token,
      platform: input.platform ?? null,
    });
    res.status(201).json({ device });
  }),
);

router.get(
  '/',
  rateLimit({ windowMs: 60 * 1000, max: 120, name: 'notifications-list' }),
  asyncHandler(async (req, res) => {
    const limit = Number.parseInt(String(req.query.limit ?? '50'), 10);
    const notifications = await listNotifications(req.user!.id, Number.isFinite(limit) ? limit : 50);
    res.json({ notifications });
  }),
);

router.post(
  '/:id/read',
  rateLimit({ windowMs: 60 * 1000, max: 120, name: 'notifications-read' }),
  asyncHandler(async (req, res) => {
    const id = parse(z.string().uuid(), req.params.id);
    const updated = await markNotificationRead(req.user!.id, id);
    if (!updated) throw new WorkflowError(404, 'Notification not found');
    res.json({ ok: true });
  }),
);

router.post(
  '/read-all',
  rateLimit({ windowMs: 60 * 1000, max: 30, name: 'notifications-read-all' }),
  asyncHandler(async (req, res) => {
    await db().query(
      'UPDATE notifications SET read_at = now(), updated_at = now() WHERE user_id = $1 AND read_at IS NULL',
      [req.user!.id],
    );
    res.json({ ok: true });
  }),
);

export async function processNotificationJob(notificationId: string): Promise<void> {
  await deliverNotificationById(notificationId);
}

export default router;
