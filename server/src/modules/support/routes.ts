import { Router } from 'express';
import { body, param } from 'express-validator';
import { authenticate, requireRole } from '../../middleware/auth.js';
import { validate } from '../../middleware/validation.js';
import { asyncHandler } from '../../middleware/error.js';
import { db } from '../../db/index.js';
import { v4 as uuidv4 } from 'uuid';
import { transaction, WorkflowError } from '../../db/transaction.js';

const router = Router();

/** POST /support/tickets — create a support ticket */
router.post(
  '/',
  authenticate,
  [
    body('type').isIn(['cancellation', 'complaint', 'incident', 'dispute', 'general']),
    body('description').isString().isLength({ min: 5, max: 3000 }),
    body('booking_id').optional().isUUID(),
    body('order_id').optional().isUUID(),
  ],
  validate,
  asyncHandler(async (req, res) => {
    const customerId = req.user!.id;
    const { type, description, booking_id, order_id } = req.body;

    const id = uuidv4();
    await transaction(async c => {
      if (order_id) {
        const result = await c.query('SELECT o.customer_id, p.user_id FROM orders o JOIN provider_profiles p ON p.id=o.provider_id WHERE o.id=$1', [order_id]);
        if (!result.rows[0] || ![result.rows[0].customer_id, result.rows[0].user_id].includes(customerId)) throw new WorkflowError(403, 'You do not own this booking');
      }
      if (booking_id) {
        const result = await c.query('SELECT customer_id FROM bookings WHERE id=$1', [booking_id]);
        if (result.rows[0]?.customer_id !== customerId) throw new WorkflowError(403, 'You do not own this booking');
      }
      await c.query(`INSERT INTO support_tickets (id, customer_id, booking_id, order_id, type, description, status)
        VALUES ($1,$2,$3,$4,$5,$6,'open')`, [id,customerId,booking_id ?? null,order_id ?? null,type,description]);
    });

    if (type === 'incident') {
      const incidentId = uuidv4();
      await db().query(
        `INSERT INTO incidents (id, ticket_id, severity, description)
         VALUES ($1,$2,'high',$3)`,
        [incidentId, id, description]
      );
    }

    res.status(201).json({
      ticket: { id, customer_id: customerId, booking_id, type, status: 'open' },
      message: 'Support ticket created. A team member will review it.',
    });
  })
);

/** GET /support/tickets — list tickets (staff or own) */
router.get(
  '/',
  authenticate,
  requireRole('customer', 'provider', 'admin', 'support'),
  asyncHandler(async (req, res) => {
    let sql = 'SELECT * FROM support_tickets';
    const params: any[] = [];
    if (!['admin', 'support'].includes(req.user!.role)) {
      sql += ' WHERE customer_id = $1';
      params.push(req.user!.id);
    }
    sql += ' ORDER BY created_at DESC LIMIT 50';
    const result = await db().query(sql, params);
    res.json({ tickets: result.rows });
  })
);

export default router;
