import { Router } from 'express';
import { body, param } from 'express-validator';
import { authenticate, requireRole } from '../../middleware/auth.js';
import { validate } from '../../middleware/validation.js';
import { asyncHandler } from '../../middleware/error.js';
import { db, isPostgresConfigured } from '../../db/index.js';
import { v4 as uuidv4 } from 'uuid';
import { transaction, WorkflowError } from '../../db/transaction.js';
import { orchestrate } from '../ai/orchestrator.js';

const router = Router();
router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

async function checkOwner(id: string, owner: string, lock = false) {
  const result = await db().query(
    'SELECT id FROM conversations WHERE id = $1 AND customer_id = $2' + (lock ? ' FOR UPDATE' : ''),
    [id, owner]
  );
  if (!result.rows.length) throw new WorkflowError(404, 'Conversation not found');
}

function metadata(value: unknown) {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

/** POST /conversations */
router.post(
  '/',
  authenticate,
  [body('title').optional().isString().isLength({max: 150})],
  validate,
  asyncHandler(async (req, res) => {
    const id = uuidv4();
    const customerId = req.user!.id;
    const title = req.body.title || 'New conversation';

    const result = await db().query(
      'INSERT INTO conversations (id, customer_id, title) VALUES ($1, $2, $3) RETURNING id, customer_id, title, created_at, updated_at',
      [id, customerId, title]
    );
    res.status(201).json({ conversation: result.rows[0] });
  })
);

/** GET /conversations/:id */
router.get(
  '/:id',
  authenticate,
  [param('id').isUUID()],
  validate,
  asyncHandler(async (req, res) => {
    const result = await db().query(
      'SELECT * FROM conversations WHERE id = $1 AND customer_id = $2',
      [req.params.id, req.user!.id]
    );
    if (result.rows.length === 0) {
      res.status(404).json({ error: 'not_found', message: 'Conversation not found' });
      return;
    }
    res.json({ conversation: result.rows[0] });
  })
);

/** GET /conversations (list for customer) */
router.get(
  '/',
  authenticate,
  asyncHandler(async (req, res) => {
    const result = await db().query(
      'SELECT * FROM conversations WHERE customer_id = $1 ORDER BY updated_at DESC LIMIT 50',
      [req.user!.id]
    );
    res.json({ conversations: result.rows });
  })
);

/** POST /conversations/:id/messages */
router.post(
  '/:id/messages',
  authenticate,
  requireRole('customer'),
  [
    param('id').isUUID(),
    body('content').isString().trim().isLength({ min: 1, max: 4000 }),
    body('client_key').optional().isString().matches(/^[a-zA-Z0-9_-]{8,100}$/),
    body('request_id').optional().isUUID(),
    body('draft_version').optional().isUUID(),
  ],
  validate,
  asyncHandler(async (req, res) => {
    const conversationId = req.params.id;
    const customerId = req.user!.id;
    const { content, client_key: key, request_id: requestId, draft_version: draftVersion } = req.body;
    const persist = async () => {
      await checkOwner(conversationId, customerId, isPostgresConfigured());
      const client = db();
      if (key) {
        const find = async (role: string) => (await client.query(
          'SELECT * FROM messages WHERE conversation_id = $1 AND client_key = $2',
          [conversationId, role + ':' + key])).rows[0];
        const old = await find('customer');
        if (old) {
          if (old.content !== content || metadata(old.metadata).request_id !== requestId || metadata(old.metadata).draft_version !== draftVersion)
            throw new WorkflowError(409, 'Retry key belongs to a different message');
          const reply = await find('assistant');
          if (!reply) throw new WorkflowError(409, 'Refresh to check the previous message');
          return { customerMessageId: old.id, assistant: metadata(reply.metadata) };
        }
      }
      const save = async (role: string, text: string, meta: object) => {
        const id = uuidv4();
        const timestamp = isPostgresConfigured() ? 'clock_timestamp()' : 'now()';
        await client.query(
          `INSERT INTO messages (id, conversation_id, role, content, message_type, is_ai_generated, metadata, client_key, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,${timestamp})`,
          [id, conversationId, role, text, 'text', role === 'assistant', JSON.stringify(meta), key ? role + ':' + key : null]
        );
        return id;
      };
      const customerMessageId = await save('customer', content, { request_id: requestId, draft_version: draftVersion });
      const assistant = await orchestrate({ conversationId, customerId, customerMessage: content, requestId, draftVersion });
      await save('assistant', assistant.reply, assistant);
      await client.query('UPDATE conversations SET updated_at = clock_timestamp() WHERE id = $1', [conversationId]);
      return { customerMessageId, assistant };
    };
    const result = isPostgresConfigured() ? await transaction(persist) : await persist();
    res.status(201).json(result);
  })
);

/** GET /conversations/:id/messages */
router.get(
  '/:id/messages',
  authenticate,
  [param('id').isUUID()],
  validate,
  asyncHandler(async (req, res) => {
    await checkOwner(req.params.id, req.user!.id);
    const result = await db().query(
      'SELECT * FROM messages WHERE conversation_id = $1 ORDER BY created_at DESC, turn_sequence DESC LIMIT 100',
      [req.params.id]
    );
    res.json({ messages: result.rows.reverse().map(({ client_key, ...m }) => ({ ...m, metadata: metadata(m.metadata) })) });
  })
);

export default router;
