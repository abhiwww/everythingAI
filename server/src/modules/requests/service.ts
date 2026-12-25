/**
 * Universal request service.
 *
 * Shared by the HTTP routes and the chat orchestrator so there is exactly one
 * implementation of "create a request / confirm it / accept an offer".
 */

import { config } from '../../config.js';
import { v4 as uuidv4 } from 'uuid';
import { db, isPostgresConfigured } from '../../db/index.js';
import { getCategory, type CategoryDefinition } from '../../domain/taxonomy.js';
import {
  checkCompliance,
  checkProviderEligibility,
  type ComplianceDecision,
} from '../../domain/compliance.js';
import {
  canOrderTransition,
  estimatePrice,
  missingAttributes,
  summariseRequest,
  validateAttributes,
  type AttributeIssue,
  type OrderStatus,
  type PriceEstimate,
  type RequestStatus,
} from '../../domain/request-flow.js';
import { confirmRequest as confirmPersistentRequest } from './workflow.js';
import { logger } from '../../logger.js';

export interface RequestRow {
  id: string;
  customer_id: string;
  conversation_id?: string | null;
  category_slug: string;
  raw_text?: string | null;
  attributes: Record<string, unknown>;
  city: string;
  status: RequestStatus;
  compliance?: unknown;
  price_estimate?: unknown;
  summary?: string | null;
  created_at: string;
  updated_at: string;
}

export interface OrderRow {
  id: string;
  request_id: string;
  offer_id?: string | null;
  customer_id: string;
  provider_id: string;
  category_slug: string;
  status: OrderStatus;
  total: string | number;
  currency: string;
  attributes: Record<string, unknown>;
  created_at: string;
}

interface Outcome<T> {
  ok: boolean;
  httpStatus: number;
  code?: string;
  message?: string;
  data?: T;
}

function deny<T>(httpStatus: number, code: string, message: string): Outcome<T> {
  return { ok: false, httpStatus, code, message };
}

const UNKNOWN_CATEGORY: ComplianceDecision = {
  decision: 'block',
  code: 'unknown_category',
  message: "I don't have a category for that yet.",
  required_actions: [],
  provider_requirements: [],
  matched: [],
};

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }
  return (value as T) ?? fallback;
}

/** The in-memory dev store returns JSONB as strings; normalise both backends. */
function normaliseRequest(row: RequestRow | undefined | null): RequestRow | null {
  if (!row) return null;
  return {
    ...row,
    attributes: parseJson<Record<string, unknown>>(row.attributes, {}),
  };
}

function normaliseOrder(row: OrderRow | undefined | null): OrderRow | null {
  if (!row) return null;
  return {
    ...row,
    attributes: parseJson<Record<string, unknown>>(row.attributes, {}),
  };
}

async function audit(
  subjectType: 'request' | 'provider' | 'message',
  subjectId: string | null,
  categorySlug: string | null,
  decision: ComplianceDecision
): Promise<void> {
  try {
    await db().query(
      `INSERT INTO compliance_checks (id, subject_type, subject_id, category_slug, decision, code, detail)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)`,
      [uuidv4(), subjectType, subjectId, categorySlug, decision.decision, decision.code, JSON.stringify(decision)]
    );
  } catch (err) {
    logger.warn({ err }, 'Could not write compliance audit row');
  }
}

export interface CreateRequestInput {
  customerId: string;
  categorySlug: string;
  rawText?: string;
  attributes?: Record<string, unknown>;
  conversationId?: string;
  city?: string;
  customer?: { ageVerified?: boolean; dateOfBirth?: string };
}

export interface CreateRequestData {
  request?: RequestRow;
  compliance: ComplianceDecision;
  missing: AttributeIssue[];
  estimate: PriceEstimate | null;
  summary: string;
  category: ReturnType<typeof describeCategory>;
}

function describeCategory(category: CategoryDefinition) {
  return {
    slug: category.slug,
    name: category.name,
    vertical: category.vertical,
    provider_role: category.providerRole,
    fulfillment: category.fulfillment,
    transactable: category.transactable,
  };
}

export async function createRequest(
  input: CreateRequestInput
): Promise<Outcome<CreateRequestData>> {
  if (input.conversationId) {
    const conversation = await db().query('SELECT customer_id FROM conversations WHERE id = $1', [input.conversationId]);
    if (conversation.rows[0]?.customer_id !== input.customerId) return deny(403, 'forbidden', 'You do not own this conversation');
  }
  const category = getCategory(input.categorySlug);
  if (!category) {
    return deny(404, 'unknown_category', `Unknown category: ${input.categorySlug}`);
  }

  const attributes = input.attributes ?? {};
  const city = input.city ?? 'Bengaluru';
  const validation = validateAttributes(category, attributes, { requireAll: false });
  if (!validation.ok) {
    return {
      ok: false,
      httpStatus: 400,
      code: 'invalid_attributes',
      message: validation.errors.join('; '),
    };
  }

  const compliance = checkCompliance({
    text: input.rawText,
    category,
    attributes,
    customer: input.customer,
    city,
  });

  const missing = missingAttributes(category, attributes);
  const estimate = estimatePrice(category, attributes);
  const summary = summariseRequest(category, attributes);

  if (compliance.decision === 'block') {
    await audit('request', null, category.slug, compliance);
    return {
      ok: false,
      httpStatus: 422,
      code: compliance.code,
      message: compliance.message,
      data: { compliance, missing, estimate, summary, category: describeCategory(category) },
    };
  }

  // Gated categories are not persisted until the gate is cleared — the
  // concierge presents the required action instead of pretending to proceed.
  if (compliance.decision === 'gate') {
    await audit('request', null, category.slug, compliance);
    return {
      ok: false,
      httpStatus: 409,
      code: compliance.code,
      message: compliance.message,
      data: { compliance, missing, estimate, summary, category: describeCategory(category) },
    };
  }

  const id = uuidv4();
  const status: RequestStatus = missing.length === 0 ? 'awaiting_confirmation' : 'collecting_details';

  try {
    const result = await db().query(
      `INSERT INTO requests
        (id, customer_id, conversation_id, category_slug, raw_text, attributes, city, status, compliance, price_estimate, summary)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9::jsonb,$10::jsonb,$11)
       RETURNING *`,
      [
        id,
        input.customerId,
        input.conversationId ?? null,
        category.slug,
        input.rawText ?? null,
        JSON.stringify(attributes),
        city,
        status,
        JSON.stringify(compliance),
        JSON.stringify(estimate),
        summary,
      ]
    );

    await audit('request', id, category.slug, compliance);

    return {
      ok: true,
      httpStatus: 201,
      data: {
        request: normaliseRequest(result.rows[0] as RequestRow) ?? (result.rows[0] as RequestRow),
        compliance,
        missing,
        estimate,
        summary,
        category: describeCategory(category),
      },
    };
  } catch (err) {
    logger.error({ err }, 'Failed to create request');
    return deny(500, 'request_create_failed', 'Could not create the request');
  }
}

export async function getRequestRow(requestId: string): Promise<RequestRow | null> {
  const result = await db().query('SELECT * FROM requests WHERE id = $1', [requestId]);
  return normaliseRequest(result.rows[0] as RequestRow);
}

export async function listRequests(customerId: string): Promise<RequestRow[]> {
  const result = await db().query(
    'SELECT * FROM requests WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 50',
    [customerId]
  );
  return (result.rows as RequestRow[]).map((r) => normaliseRequest(r)!).filter(Boolean);
}

export async function confirmRequest(
  customerId: string,
  requestId: string
): Promise<Outcome<{ request: RequestRow; compliance: ComplianceDecision }>> {
  if (isPostgresConfigured()) return confirmPersistentRequest(customerId, requestId);
  const row = await getRequestRow(requestId);
  if (!row) return deny(404, 'not_found', 'Request not found');
  if (row.customer_id !== customerId) return deny(403, 'forbidden', 'You do not own this request');

  const category = getCategory(row.category_slug);
  if (!category) return deny(409, 'unknown_category', 'This category no longer exists');

  if (category.slug !== 'house_cleaning' || !config.featureCleaning)
    return deny(422, 'not_available', 'Only enabled home cleaning requests can be sent.');
  const attributes = row.attributes ?? {};
  const compliance = checkCompliance({
    text: row.raw_text ?? undefined,
    category,
    attributes,
    city: row.city,
  });

  if (compliance.decision !== 'allow') {
    await audit('request', row.id, category.slug, compliance);
    return {
      ok: false,
      httpStatus: compliance.decision === 'block' ? 422 : 409,
      code: compliance.code,
      message: compliance.message,
    };
  }

  const missing = missingAttributes(category, attributes);
  if (missing.length > 0) {
    return {
      ok: false,
      httpStatus: 409,
      code: 'missing_attributes',
      message: `Still missing: ${missing.map((m) => m.label).join(', ')}`,
    };
  }

  const validation = validateAttributes(category, attributes);
  if (!validation.ok) return deny(400, 'invalid_attributes', validation.errors.join('; '));
  if (row.status !== 'awaiting_confirmation' && row.status !== 'collecting_details') {
    return deny(409, 'invalid_state', `Request is ${row.status}, not awaiting confirmation`);
  }

  const result = await db().query(
    'UPDATE requests SET status = $1, updated_at = now() WHERE id = $2 RETURNING *',
    ['matching', requestId]
  );

  await audit('request', row.id, category.slug, compliance);

  return {
    ok: true,
    httpStatus: 200,
    data: { request: normaliseRequest(result.rows[0] as RequestRow)!, compliance },
  };
}

export { cancelRequest, createOffer, listOffers, acceptOffer, getOrderRow, listOrders, advanceOrder } from './workflow.js';
