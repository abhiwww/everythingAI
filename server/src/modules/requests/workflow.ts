import { PoolClient } from 'pg';
import { db } from '../../db/index.js';
import { transaction, WorkflowError } from '../../db/transaction.js';
import { getCategory } from '../../domain/taxonomy.js';
import { checkCompliance, checkProviderEligibility } from '../../domain/compliance.js';
import { config } from '../../config.js';
import { estimatePrice, summariseRequest, missingAttributes, canOrderTransition, validateAttributes, OrderStatus } from '../../domain/request-flow.js';

const fail = (status: number, message: string): never => { throw new WorkflowError(status, message); };
const ok = (data: any, httpStatus = 200) => ({ ok: true as const, httpStatus, data });
const open = ['matching', 'quoted'];
const terminal = ['completed', 'cancelled', 'expired', 'rejected'];
const json = (value: any) => typeof value === 'string' ? JSON.parse(value) : value;

async function lockedRequest(c: PoolClient, id: string) {
  const { rows } = await c.query('SELECT * FROM requests WHERE id = $1 FOR UPDATE', [id]);
  if (!rows[0]) fail(404, 'Request not found');
  return rows[0];
}

function validateRequest(row: any) {
  const category = getCategory(row.category_slug);
  if (!category) return fail(409, 'Unknown category');
  const attrs = json(row.attributes);
  const validation = validateAttributes(category, attrs);
  if (!validation.ok) fail(400, validation.errors.join('; '));
  const compliance = checkCompliance({ category, attributes: attrs, text: row.raw_text, city: row.city });
  if (compliance.decision !== 'allow') fail(422, compliance.message);
  // First production slice: scheduled home cleaning. Other categories remain
  // discoverable in the catalogue but cannot silently enter an unverified flow.
  if (!config.featureCleaning || category.slug !== 'house_cleaning') fail(422, 'Booking is currently available for home cleaning only.');
  const start = new Date(attrs.scheduled_for);
  const hours = Number(attrs.hours);
  if (!Number.isFinite(start.getTime()) || start.getTime() <= Date.now()) fail(400, 'Choose a future date and time.');
  if (!Number.isFinite(hours) || hours <= 0 || hours > 12) fail(400, 'Choose a duration between 0 and 12 hours.');
  if (typeof attrs.address !== 'string' || attrs.address.trim().length < 5) fail(400, 'A service address is required.');
  const budget = Number(attrs.budget_max);
  if (!Number.isFinite(budget) || budget <= 0 || budget > 10000000) fail(400, 'Enter a positive budget.');
  return { category, attrs, compliance, start, end: new Date(start.getTime() + hours * 3600000) };
}

async function eligible(c: PoolClient, providerId: string, request: any) {
  const { rows } = await c.query(`SELECT p.*, u.is_active, u.role,
    pc.status AS capability_status, pc.licence_verified, pc.licence_expires_at, pc.licence_type
    FROM provider_profiles p JOIN users u ON u.id = p.user_id
    JOIN provider_capabilities pc ON pc.provider_id = p.id AND pc.category_slug = $2
    WHERE p.id = $1 FOR SHARE OF p, u, pc`, [providerId, request.category_slug]);
  const p = rows[0];
  const attrs = json(request.attributes);
  if (!p || !p.is_active || p.role !== 'provider' || p.verification_status !== 'verified' || p.capability_status !== 'active') fail(403, 'Provider is not eligible for this service.');
  if (p.user_id === request.customer_id) fail(403, 'You cannot fulfil your own request.');
  if (p.city.toLowerCase() !== request.city.toLowerCase() || !p.service_areas.some((a: string) => a.toLowerCase() === String(attrs.area).toLowerCase())) fail(403, 'Request is outside your service area.');
  const category = getCategory(request.category_slug)!;
  const decision = checkProviderEligibility({ category, provider: { verificationStatus: p.verification_status } });
  if (decision.decision !== 'allow') fail(403, decision.message);
  return p;
}

async function requestEvent(c: PoolClient, row: any, status: string, actor: string) {
  await c.query('INSERT INTO request_events (request_id, from_status, to_status, actor_id) VALUES ($1,$2,$3,$4)', [row.id, row.status, status, actor]);
}

export async function updateDraft(customerId: string, requestId: string, attributes: Record<string, unknown>, allowPartial = false): Promise<any> {
  return transaction(async c => {
    const row = await lockedRequest(c, requestId);
    if (row.customer_id !== customerId) fail(403, 'You do not own this request');
    if (!['collecting_details', 'awaiting_confirmation'].includes(row.status)) fail(409, 'Only a draft can be edited');
    const merged = { ...row.attributes, ...attributes };
    const category = getCategory(row.category_slug)!;
    const partial = allowPartial && missingAttributes(category, merged).length > 0;
    if (!partial) validateRequest({ ...row, attributes: merged });
    const status = partial ? 'collecting_details' : 'awaiting_confirmation';
    const result = await c.query(`UPDATE requests SET attributes = $2::jsonb, status = $3,
      price_estimate = $4::jsonb, summary = $5, updated_at = now() WHERE id = $1 RETURNING *`,
      [row.id, JSON.stringify(merged), status, JSON.stringify(estimatePrice(category, merged)), summariseRequest(category, merged)]);
    await requestEvent(c, row, status, customerId);
    return ok({ request: result.rows[0] });
  });
}

export async function confirmRequest(customerId: string, requestId: string): Promise<any> {
  return transaction(async c => {
    const row = await lockedRequest(c, requestId);
    if (row.customer_id !== customerId) fail(403, 'You do not own this request');
    if (open.includes(row.status)) return ok({ request: row, compliance: row.compliance });
    if (!['awaiting_confirmation', 'collecting_details'].includes(row.status)) fail(409, 'Request is not awaiting confirmation');
    const { compliance } = validateRequest(row);
    const result = await c.query("UPDATE requests SET status = 'matching', updated_at = now() WHERE id = $1 RETURNING *", [requestId]);
    await requestEvent(c, row, 'matching', customerId);
    return ok({ request: result.rows[0], compliance });
  });
}

export async function createOffer(input: { providerUserId: string; requestId: string; price: number; etaMinutes?: number; message?: string }): Promise<any> {
  return transaction(async c => {
    const row = await lockedRequest(c, input.requestId);
    if (!open.includes(row.status)) fail(409, 'Offers are not open for this request');
    const { attrs } = validateRequest(row);
    const profiles = await c.query('SELECT id FROM provider_profiles WHERE user_id = $1', [input.providerUserId]);
    const provider = await eligible(c, profiles.rows[0]?.id, row);
    if (!Number.isSafeInteger(input.price) || input.price <= 0 || input.price > Number(attrs.budget_max)) fail(400, 'Enter a positive whole-rupee offer within the customer budget');
    const prior = await c.query('SELECT * FROM request_offers WHERE request_id = $1 AND provider_id = $2', [row.id, provider.id]);
    if (prior.rows[0]) {
      if (prior.rows[0].status === 'offered' && Number(prior.rows[0].price) === input.price) return ok({ offer: prior.rows[0] });
      return fail(409, 'An offer already exists for this request');
    }
    const result = await c.query(`INSERT INTO request_offers (request_id, provider_id, price, eta_minutes, message, valid_until)
      VALUES ($1,$2,$3,$4,$5,LEAST(now() + interval '30 minutes', ($6)::timestamptz)) RETURNING *`,
      [row.id, provider.id, input.price, input.etaMinutes ?? null, input.message ?? null, attrs.scheduled_for]);
    await c.query("UPDATE requests SET status = 'quoted', updated_at = now() WHERE id = $1", [row.id]);
    await requestEvent(c, row, 'quoted', input.providerUserId);
    return ok({ offer: result.rows[0] }, 201);
  });
}

export async function listOffers(requestId: string): Promise<any> {
  const result = await db().query(`SELECT o.*, p.display_name AS provider_name FROM request_offers o
    JOIN provider_profiles p ON p.id = o.provider_id WHERE o.request_id = $1 ORDER BY o.created_at`, [requestId]);
  return result.rows.map(row => ({ ...row, status: row.status === 'offered' && new Date(row.valid_until).getTime() <= Date.now() ? 'expired' : row.status }));
}

export async function acceptOffer(customerId: string, requestId: string, offerId: string): Promise<any> {
  return transaction(async c => {
    const row = await lockedRequest(c, requestId);
    if (row.customer_id !== customerId) fail(403, 'You do not own this request');
    const prior = await c.query('SELECT * FROM orders WHERE request_id = $1', [requestId]);
    if (prior.rows[0]) {
      if (prior.rows[0].offer_id === offerId) return ok({ order: prior.rows[0] });
      return fail(409, 'Another offer has already been accepted');
    }
    if (!open.includes(row.status)) fail(409, 'This request is no longer open');
    const { category, attrs, start, end } = validateRequest(row);
    const offers = await c.query('SELECT * FROM request_offers WHERE id = $1 AND request_id = $2 FOR UPDATE', [offerId, requestId]);
    const offer = offers.rows[0];
    if (!offer) fail(404, 'Offer not found');
    if (offer.status !== 'offered' || !offer.valid_until || new Date(offer.valid_until).getTime() <= Date.now()) fail(409, 'Offer is no longer available');
    await eligible(c, offer.provider_id, row);
    if (Number(offer.price) > Number(attrs.budget_max)) fail(409, 'Offer exceeds budget');
    const orders = await c.query(`INSERT INTO orders
      (request_id, offer_id, customer_id, provider_id, category_slug, total, currency, attributes, scheduled_start, scheduled_end)
      VALUES ($1,$2,$3,$4,$5,$6,'INR',$7::jsonb,$8,$9) RETURNING *`,
      [requestId, offerId, customerId, offer.provider_id, category.slug, offer.price, JSON.stringify(attrs), start, end]);
    const order = orders.rows[0];
    await c.query("UPDATE request_offers SET status = CASE WHEN id = $2 THEN 'accepted' ELSE 'declined' END WHERE request_id = $1 AND status = 'offered'", [requestId, offerId]);
    await c.query("UPDATE requests SET status = 'confirmed', confirmed_at = now(), updated_at = now() WHERE id = $1", [requestId]);
    await c.query("INSERT INTO order_events (order_id, to_status, actor_id, actor_role, reason) VALUES ($1,'confirmed',$2,'customer','Customer explicitly accepted provider offer')", [order.id, customerId]);
    await requestEvent(c, row, 'confirmed', customerId);
    return ok({ order }, 201);
  });
}

export async function getOrderRow(orderId: string): Promise<any> {
  return (await db().query('SELECT * FROM orders WHERE id = $1', [orderId])).rows[0] ?? null;
}

export function visibleOrder(order: any, role: string) {
  if (role !== 'provider' || ['confirmed', 'preparing', 'in_progress'].includes(order.status)) return order;
  const { area, hours, scope, scheduled_for } = order.attributes;
  return { ...order, attributes: { area, hours, scope, scheduled_for } };
}

export async function listOrders(userId: string, role = 'customer'): Promise<any> {
  const column = role === 'provider' ? 'p.user_id' : 'o.customer_id';
  return (await db().query(`SELECT o.*, p.display_name AS provider_name FROM orders o
    JOIN provider_profiles p ON p.id = o.provider_id WHERE ${column} = $1 ORDER BY o.created_at DESC LIMIT 100`, [userId])).rows.map(row => visibleOrder(row, role));
}

export async function cancelRequest(customerId: string, requestId: string): Promise<any> {
  return transaction(async c => {
    const row = await lockedRequest(c, requestId);
    if (row.customer_id !== customerId) fail(403, 'You do not own this request');
    if (row.status === 'cancelled') return ok({ request: row });
    if (terminal.includes(row.status) || row.status === 'fulfilling') fail(409, 'Contact support to resolve this request');
    const orders = await c.query('SELECT * FROM orders WHERE request_id = $1 FOR UPDATE', [requestId]);
    const order = orders.rows[0];
    if (order && !['confirmed', 'preparing'].includes(order.status)) fail(409, 'This booking cannot be cancelled directly');
    if (order) {
      await c.query("UPDATE orders SET status = 'cancelled', cancelled_at = now() WHERE id = $1", [order.id]);
      await c.query("INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, reason) VALUES ($1,$2,'cancelled',$3,'customer','Customer cancelled before service started')", [order.id, order.status, customerId]);
    }
    await c.query("UPDATE request_offers SET status = 'withdrawn' WHERE request_id = $1 AND status = 'offered'", [requestId]);
    const result = await c.query("UPDATE requests SET status = 'cancelled', cancelled_at = now() WHERE id = $1 RETURNING *", [requestId]);
    await requestEvent(c, row, 'cancelled', customerId);
    return ok({ request: result.rows[0] });
  });
}

export async function advanceOrder(input: { actorId: string; actorRole: string; orderId: string; to: OrderStatus; reason?: string }): Promise<any> {
  return transaction(async c => {
    const ref = await c.query('SELECT request_id FROM orders WHERE id = $1', [input.orderId]);
    if (!ref.rows[0]) fail(404, 'Order not found');
    // Same lock order as accept/cancel: request, then order.
    const row = await lockedRequest(c, ref.rows[0].request_id);
    const order = (await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [input.orderId])).rows[0];
    if (!['admin', 'support'].includes(input.actorRole)) {
      const profiles = await c.query('SELECT user_id FROM provider_profiles WHERE id = $1', [order.provider_id]);
      if (input.actorRole !== 'provider' || profiles.rows[0]?.user_id !== input.actorId) fail(403, 'Only the assigned provider can update this booking');
    }
    if (input.actorRole === 'provider' && order.status !== input.to && input.to !== 'cancelled') {
      await eligible(c, order.provider_id, row);
    }
    if (order.status === input.to) return ok({ order });
    if (!canOrderTransition(order.status, input.to)) fail(409, 'Invalid booking status transition');
    if (input.to === 'disputed' && !['admin', 'support'].includes(input.actorRole)) fail(403, 'Contact support to open a dispute');
    if (order.status === 'disputed' && !['admin', 'support'].includes(input.actorRole)) fail(403, 'Only support can resolve a dispute');
    const result = await c.query(`UPDATE orders SET status = $2,
      completed_at = CASE WHEN $2 = 'completed' THEN now() ELSE completed_at END,
      cancelled_at = CASE WHEN $2 = 'cancelled' THEN now() ELSE cancelled_at END WHERE id = $1 RETURNING *`, [order.id, input.to]);
    const next = input.to === 'completed' ? 'completed' : input.to === 'cancelled' ? 'cancelled' : ['in_progress', 'disputed'].includes(input.to) ? 'fulfilling' : 'confirmed';
    await c.query(`UPDATE requests SET status = $2,
      completed_at = CASE WHEN $2 = 'completed' THEN now() ELSE completed_at END,
      cancelled_at = CASE WHEN $2 = 'cancelled' THEN now() ELSE cancelled_at END WHERE id = $1`, [row.id, next]);
    await c.query('INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, reason) VALUES ($1,$2,$3,$4,$5,$6)', [order.id, order.status, input.to, input.actorId, input.actorRole, input.reason ?? null]);
    await requestEvent(c, row, next, input.actorId);
    return ok({ order: result.rows[0] });
  });
}

export async function providerInbox(userId: string): Promise<any> {
  if (!config.featureCleaning) return [];
  const result = await db().query(`SELECT r.id, r.category_slug, r.city, r.status, r.created_at,
    jsonb_build_object('scope',r.attributes->'scope','area',r.attributes->'area',
      'hours',r.attributes->'hours','budget_max',r.attributes->'budget_max',
      'scheduled_for',r.attributes->'scheduled_for') AS attributes,
    o.status AS offer_status, o.price AS offer_price
    FROM requests r JOIN provider_profiles p ON p.user_id = $1
    JOIN provider_capabilities pc ON pc.provider_id = p.id AND pc.category_slug = r.category_slug
    LEFT JOIN request_offers o ON o.request_id = r.id AND o.provider_id = p.id
    WHERE r.category_slug = 'house_cleaning' AND r.status IN ('matching','quoted') AND p.verification_status = 'verified' AND pc.status = 'active'
    AND lower(p.city) = lower(r.city) AND r.customer_id <> $1
    AND EXISTS (SELECT 1 FROM unnest(p.service_areas) area WHERE lower(area) = lower(r.attributes->>'area'))
    ORDER BY r.created_at DESC LIMIT 100`, [userId]);
  return result.rows;
}
