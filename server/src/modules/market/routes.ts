import { Router, type Response } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { db, isPostgresConfigured } from '../../db/index.js';
import { transaction, WorkflowError } from '../../db/transaction.js';
import { authenticate, requireRole, requireStepUp } from '../../middleware/auth.js';
import { asyncHandler } from '../../middleware/error.js';
import { rateLimit } from '../../middleware/rate-limit.js';
import { config } from '../../config.js';
import { logger } from '../../logger.js';
import { publishMarketEvent, subscribeMarketEvents, unsubscribeMarketEvents } from '../../lib/realtime.js';
import { createNotification } from '../notifications/service.js';
import {
  getMarketMediaBytes,
  putMarketMedia,
  signedMarketMediaUrl,
  storageConfiguredForWrite,
} from '../../lib/storage.js';
import {
  areas,
  categories,
  interpret,
  localSummary,
  validateBrief,
  describeImage,
  visionEnabled,
} from './intent.js';
import { getPosition, getPositions, setPosition, type Fix } from './positions.js';

const router = Router();
const local = !isPostgresConfigured() && process.env.NODE_ENV !== 'production';

/** Local demo-only stores. Production never reads these. */
const workers = new Map<string, Profile>();
const jobs = new Map<string, Job>();
const memberIds = new Set<string>();
let localClock = 0;

// Per-vertical matching radius. Quick commerce is hyper-local; property search
// covers the city. The hard ceiling bounds every bounding-box query.
const categoryRadiusKm: Record<string, number> = {
  quick_commerce: 10,
  courier_delivery: 15,
  house_cleaning: 20,
  painting: 25,
  driver_hire: 40,
  vehicle_rental: 30,
  vehicle_purchase: 40,
  fashion_purchase: 20,
  security_guard: 30,
  property: 100,
};
const defaultRadiusKm = 25;
const maxRadiusKm = 150;
function radiusFor(categoryId: string): number {
  return categoryRadiusKm[categoryId] ?? defaultRadiusKm;
}

const point = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) });
type Coords = z.infer<typeof point>;
const text = z.string().trim().min(2).max(1800);
const areaSchema = z.string().refine((a) => Object.hasOwn(areas, a));
const category = z.string().refine((id) => categories.some((c) => c.id === id));
const application = z.object({
  name: z.string().trim().min(2).max(60),
  area: areaSchema,
  skills: z.array(category).min(1).max(40),
});
const image = z
  .string()
  .max(280000)
  .regex(/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+=*$/);
const item = z.string().trim().min(1).max(150);
const price = z.number().int().positive().max(10000000);
const brief = z.object({
  text,
  area: areaSchema,
  category,
  budget: z.number().positive().max(1e10).optional(),
  pin: point.optional(),
  requestId: z.string().uuid().optional(),
  list: z.array(item).max(30).optional(),
  photo: image.optional(),
});
type Profile = z.infer<typeof application> & { verified: boolean; revision: string };
type JobDetails = z.infer<typeof brief> & {
  created: number;
  skipped: string[];
  name?: string;
  tasks?: { label: string; checked: boolean; replacement?: string }[];
  offer?: { amount: number; customer: boolean; revision: string };
  agreed?: number;
  rating?: number;
  paid?: { gross: number; fee: number; net: number };
  samples?: string[];
  choice?: number;
  messages: { by: string; text: string }[];
};
type JobState = 'open' | 'accepted' | 'travelling' | 'done' | 'cancelled';
type Job = {
  id: string;
  customer: string;
  worker: string | null;
  state: JobState;
  details: JobDetails;
  /** Stable coordinates derived from pin/area at creation; kept after pin is erased. */
  origin: Coords;
  /** Set when loaded from PostgreSQL for keyset pagination. */
  createdAt?: string;
};
type ActionInput = z.infer<typeof action>;

function parse<T>(schema: z.ZodType<T>, value: unknown) {
  const result = schema.safeParse(value);
  if (!result.success) throw new WorkflowError(400, 'Check your details, area and category.');
  return result.data;
}

function distanceKm(a: Coords, b: Coords): number {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((a.lat - b.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((a.lng - b.lng) * rad) / 2) ** 2;
  return 2 * 6371.0088 * Math.asin(Math.sqrt(Math.min(1, h)));
}

function areaCoords(name: string): Coords {
  const coords = areas[name] ?? areas['MG Road'];
  return { lat: coords[0], lng: coords[1] };
}

function jobCoords(job: Job): Coords {
  return job.details.pin ?? job.origin;
}

function canAccept(job: Job | undefined, id: string, profile: Profile | undefined, fix: Fix | null): boolean {
  if (!job || job.state !== 'open' || job.customer === id || !profile?.verified) return false;
  if (!profile.skills.includes(job.details.category)) return false;
  if (job.details.skipped.includes(id)) return false;
  const worker = fix ?? areaCoords(profile.area);
  return distanceKm(jobCoords(job), worker) <= radiusFor(job.details.category);
}

function canSeeJob(job: Job, id: string, profile: Profile | undefined, fix: Fix | null): boolean {
  return job.customer === id || job.worker === id || canAccept(job, id, profile, fix);
}

function profileFromRow(row: any): Profile {
  const stored = row.profile ?? {};
  return {
    name: row.name ?? stored.name,
    area: row.area ?? stored.area,
    skills: Array.isArray(row.skills) && row.skills.length ? row.skills : (stored.skills ?? []),
    verified: Boolean(row.verified ?? stored.verified),
    revision: String(row.revision ?? stored.revision),
  };
}

function rowToJob(row: any): Job {
  return {
    id: row.id,
    customer: row.customer,
    worker: row.worker,
    state: row.state,
    details: row.details,
    origin: { lat: Number(row.lat), lng: Number(row.lng) },
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

function jobSecret(details: Pick<JobDetails, 'photo' | 'samples'>) {
  const { photo, samples, ...rest } = details as any;
  return { stored: rest as JobDetails, photo: photo as string | undefined, samples: (samples ?? []) as string[] };
}

function decodeImage(dataUrl: string): Buffer {
  return Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
}

async function insertMarketMedia(
  q: { query(text: string, params?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }> },
  jobId: string,
  kind: 'photo' | 'sample',
  dataUrl: string,
): Promise<void> {
  const bytes = decodeImage(dataUrl);
  const stored = storageConfiguredForWrite()
    ? await putMarketMedia(jobId, kind, bytes)
    : null;
  if (stored?.provider === 's3' && stored.key) {
    // Keep bytea as a verified fallback until object storage reads are proven
    // in this deployment; background migration can later null it after checks.
    await q.query(
      `INSERT INTO market_job_media
         (id, job_id, kind, mime, data, storage_provider, storage_key, storage_etag, byte_size, content_md5, migrated_at)
       VALUES ($1, $2, $3, 'image/jpeg', $4, 's3', $5, $6, $7, $8, now())`,
      [randomUUID(), jobId, kind, bytes, stored.key, stored.etag, stored.byteSize, stored.contentMd5],
    );
    return;
  }
  await q.query(
    `INSERT INTO market_job_media (id, job_id, kind, mime, data, storage_provider, byte_size, content_md5)
     VALUES ($1, $2, $3, 'image/jpeg', $4, 'postgres', $5, $6)`,
    [randomUUID(), jobId, kind, bytes, bytes.length, stored?.contentMd5 ?? null],
  );
}

async function mediaDataUrl(row: any): Promise<string | null> {
  if (row.storage_key) {
    const signed = await signedMarketMediaUrl(String(row.storage_key)).catch(() => null);
    if (signed) return signed;
    const bytes = await getMarketMediaBytes({ storageKey: row.storage_key, data: row.data }).catch(() => null);
    return bytes ? `data:image/jpeg;base64,${bytes.toString('base64')}` : null;
  }
  if (row.data) return `data:image/jpeg;base64,${Buffer.from(row.data).toString('base64')}`;
  return null;
}

async function notifyJobParticipants(jobId: string, customerId: string | null, workerId: string | null, title: string, body: string, type: string): Promise<void> {
  const recipients = [...new Set([customerId, workerId].filter(Boolean) as string[])];
  await Promise.all(recipients.map((userId) => createNotification({
    userId,
    type,
    title,
    body,
    data: { jobId },
  }).catch((error) => logger.debug({ err: error, jobId }, 'Market notification creation skipped'))));
  await publishMarketEvent({
    type: 'market.job_action',
    userIds: recipients,
    jobId,
  }).catch(() => undefined);
}

// ---------------------------------------------------------------------------
// Cursor pagination: (created_at, id) descending.
// ---------------------------------------------------------------------------
type Cursor = { t: string; id: string };

function encodeCursor(iso: string, id: string): string {
  return Buffer.from(JSON.stringify({ t: iso, id })).toString('base64url');
}

function decodeCursor(value: unknown): Cursor | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > 200) throw new WorkflowError(400, 'Invalid cursor.');
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (
      parsed &&
      typeof parsed.t === 'string' &&
      !Number.isNaN(Date.parse(parsed.t)) &&
      typeof parsed.id === 'string' &&
      z.string().uuid().safeParse(parsed.id).success
    ) {
      return { t: parsed.t, id: parsed.id };
    }
  } catch {
    // fall through
  }
  throw new WorkflowError(400, 'Invalid cursor.');
}

function pageLimit(raw: unknown): number {
  const value = Number.parseInt(String(raw ?? '50'), 10);
  if (!Number.isFinite(value)) return 50;
  return Math.min(50, Math.max(1, value));
}

// ---------------------------------------------------------------------------
// Public metadata
// ---------------------------------------------------------------------------
router.get('/options', (_req, res) =>
  res.json({
    areas: Object.keys(areas),
    categories,
    local,
    paymentsEnabled: config.featurePayments,
    paymentProvider: config.featurePayments ? config.paymentProvider : null,
    storageProvider: config.storageProvider,
    realtimeEnabled: config.featureRealtime,
    captchaProvider: config.captchaProvider,
    radiusKm: maxRadiusKm,
    radii: Object.fromEntries(categories.map((c) => [c.id, radiusFor(c.id)])),
    visionEnabled,
  }),
);

router.post(
  '/interpret',
  rateLimit({ windowMs: 60000, max: 30, name: 'market-interpret' }),
  asyncHandler(async (req, res) => {
    res.json(await interpret(parse(text, req.body?.text)));
  }),
);

router.use(authenticate);

// SSE stream for lightweight board/payment/notification refresh hints.
router.get(
  '/events',
  rateLimit({ windowMs: 60 * 1000, max: 30, name: 'market-events' }),
  asyncHandler(async (req, res) => {
    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();
    const send = (event: string, data: unknown) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    send('ready', { userId: req.user!.id, at: new Date().toISOString() });
    subscribeMarketEvents(req.user!.id, res as Response);
    const heartbeat = setInterval(() => {
      try { res.write(': heartbeat\n\n'); } catch { /* closed below */ }
    }, 25_000);
    req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribeMarketEvents(req.user!.id, res as Response);
    });
  }),
);

// ---------------------------------------------------------------------------
// Price guidance (median of recent completed jobs)
// ---------------------------------------------------------------------------
router.get(
  '/prices/:category',
  asyncHandler(async (req, res) => {
    const slug = parse(category, req.params.category);
    const sales: { worker: string; amount: number }[] = local
      ? [...jobs.values()]
          .reverse()
          .filter((j) => j.state === 'done' && j.details.category === slug && j.details.agreed)
          .slice(0, 100)
          .map((j) => ({ worker: j.worker!, amount: j.details.agreed! }))
      : (
          await db().query(
            `SELECT worker, agreed_amount AS amount FROM market_jobs
             WHERE state = 'done' AND category = $1 AND agreed_amount IS NOT NULL
             ORDER BY created_at DESC LIMIT 100`,
            [slug],
          )
        ).rows.map((row: any) => ({ worker: row.worker, amount: Number(row.amount) }));
    if (new Set(sales.map((s) => s.worker)).size < 5) {
      res.json({});
      return;
    }
    const values = sales.map((s) => s.amount).sort((a, b) => a - b);
    const mid = Math.floor(values.length / 2);
    res.json({
      count: values.length,
      median: Math.round((values[mid] + values[Math.floor((values.length - 1) / 2)]) / 2),
    });
  }),
);

// Demo-only membership toggle. Real recurring payments arrive with the payments phase.
if (local) {
  router.post('/membership', (req, res) => {
    const id = req.user!.id;
    if (req.body?.enabled === true) memberIds.add(id);
    else memberIds.delete(id);
    res.json({ member: memberIds.has(id) });
  });
}

router.post(
  '/describe',
  rateLimit({ windowMs: 60000, max: 5, name: 'market-describe' }),
  asyncHandler(async (req, res) => {
    res.json({ draft: await describeImage(parse(image, req.body?.image)) });
  }),
);

// ---------------------------------------------------------------------------
// Private job photos (only the two parties to a job)
// ---------------------------------------------------------------------------
router.get(
  '/photos/:id',
  rateLimit({ windowMs: 60000, max: 60, name: 'market-photos' }),
  asyncHandler(async (req, res) => {
    const key = parse(z.string().uuid(), req.params.id);
    const id = req.user!.id;
    if (local) {
      const job = jobs.get(key);
      if (!job || ![job.customer, job.worker].includes(id)) throw new WorkflowError(404, 'Unavailable');
      res.set('Cache-Control', 'no-store').json({ photo: job.details.photo, samples: job.details.samples || [] });
      return;
    }
    const job = (await db().query('SELECT customer, worker FROM market_jobs WHERE id = $1', [key])).rows[0];
    if (!job || ![job.customer, job.worker].includes(id)) throw new WorkflowError(404, 'Unavailable');
    const media = (
      await db().query(
        'SELECT kind, data, storage_key FROM market_job_media WHERE job_id = $1 ORDER BY created_at ASC, id ASC',
        [key],
      )
    ).rows;
    let photo: string | undefined;
    const samples: string[] = [];
    for (const row of media) {
      const url = await mediaDataUrl(row);
      if (!url) continue;
      if (row.kind === 'photo' && !photo) photo = url;
      if (row.kind === 'sample') samples.push(url);
    }
    res.set('Cache-Control', 'no-store').json({ photo, samples });
  }),
);

// ---------------------------------------------------------------------------
// Ephemeral live location (Redis TTL, scoped to matching or one active job)
// ---------------------------------------------------------------------------
router.post(
  '/gps',
  rateLimit({ windowMs: 60000, max: 120, name: 'market-gps' }),
  asyncHandler(async (req, res) => {
    const id = req.user!.id;
    const { jobId, fix } = parse(z.object({ jobId: z.string().uuid().optional(), fix: point.nullable() }), req.body);
    const key = jobId ? `${jobId}:${id}` : id;
    if (fix && jobId) {
      if (local) {
        const job = jobs.get(jobId);
        if (!job || ![job.customer, job.worker].includes(id) || !['accepted', 'travelling'].includes(job.state)) {
          throw new WorkflowError(403, 'Location sharing is only available during your active job.');
        }
      } else {
        const job = (
          await db().query('SELECT customer, worker, state FROM market_jobs WHERE id = $1', [jobId])
        ).rows[0];
        if (!job || ![job.customer, job.worker].includes(id) || !['accepted', 'travelling'].includes(job.state)) {
          throw new WorkflowError(403, 'Location sharing is only available during your active job.');
        }
      }
    }
    await setPosition(key, fix ?? null);
    res.json({ ok: true });
  }),
);

// ---------------------------------------------------------------------------
// Board / feed
// ---------------------------------------------------------------------------
router.get(
  '/',
  rateLimit({ windowMs: 60000, max: 120, name: 'market-feed' }),
  asyncHandler(async (req, res) => {
    const { id, role } = req.user!;
    const limit = pageLimit(req.query.limit);
    const cursor = decodeCursor(req.query.cursor);
    if (local) {
      res.set('Cache-Control', 'no-store').json(await localBoard(id, role, limit, cursor));
      return;
    }

    const profileRow = (
      await db().query(
        `SELECT w.* FROM market_workers w JOIN users u ON w.id = u.id WHERE w.id = $1 AND u.is_active`,
        [id],
      )
    ).rows[0];
    const self = profileRow ? profileFromRow(profileRow) : undefined;
    const selfFix = await getPosition(id);
    const skills = self?.verified ? [...new Set(self.skills)] : [];
    const radii = skills.map((skill) => radiusFor(skill));
    const origin = selfFix ?? (self ? areaCoords(self.area) : { lat: 0, lng: 0 });
    const maxRadius = radii.length ? Math.max(...radii) : 0;
    const latDelta = maxRadius / 111.32;
    const lngDelta = maxRadius / (111.32 * Math.max(0.05, Math.cos((origin.lat * Math.PI) / 180)));
    const params = [
      id,
      skills,
      radii,
      Boolean(self?.verified) && skills.length > 0,
      origin.lat - latDelta,
      origin.lat + latDelta,
      origin.lng - lngDelta,
      origin.lng + lngDelta,
      origin.lat,
      origin.lng,
      cursor?.t ?? null,
      cursor?.id ?? null,
      limit + 1,
    ];
    const rows = (
      await db().query(
        `SELECT j.id, j.customer, j.worker, j.state, j.details, j.lat, j.lng, j.created_at,
           j.created_at::text AS cursor_ts,
           EXISTS (SELECT 1 FROM market_job_media m WHERE m.job_id = j.id AND m.kind = 'photo') AS has_photo,
           (SELECT count(*)::int FROM market_job_media m WHERE m.job_id = j.id AND m.kind = 'sample') AS sample_count
         FROM market_jobs j
         LEFT JOIN unnest($2::text[], $3::float8[]) AS s(cat, radius) ON s.cat = j.category
         WHERE (
           j.customer = $1 OR j.worker = $1 OR (
             j.state = 'open'
             AND j.customer <> $1
             AND $4::boolean
             AND s.cat IS NOT NULL
             AND NOT (j.details->'skipped' ? $1::text)
             AND j.lat BETWEEN $5 AND $6 AND j.lng BETWEEN $7 AND $8
             AND 6371.0088 * 2 * asin(sqrt(
               power(sin(radians((j.lat - $9) / 2)), 2)
               + cos(radians($9)) * cos(radians(j.lat)) * power(sin(radians((j.lng - $10) / 2)), 2)
             )) <= s.radius
           )
         )
           AND ($11::timestamptz IS NULL OR (j.created_at, j.id) < ($11::timestamptz, $12::uuid))
         ORDER BY j.created_at DESC, j.id DESC
         LIMIT $13`,
        params,
      )
    ).rows;
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const pageJobs = page.map(rowToJob);
    const last = page[page.length - 1];

    // Live GPS of the counterparty for active jobs only.
    const partnerKeys: { jobId: string; key: string }[] = [];
    for (const job of pageJobs) {
      if ((job.customer === id || job.worker === id) && ['accepted', 'travelling'].includes(job.state)) {
        const partner = job.customer === id ? job.worker : job.customer;
        if (partner) partnerKeys.push({ jobId: job.id, key: `${job.id}:${partner}` });
      }
    }
    const partnerFixes = await getPositions(partnerKeys.map((entry) => entry.key));

    const reached = await postgresReached(pageJobs, id);

    const feed = page.map((row, index) => {
      const job = pageJobs[index];
      const mine = job.customer === id;
      const { skipped, pin, photo, samples, requestId, list, ...details } = job.details;
      const active = job.state === 'accepted' || job.state === 'travelling';
      const partner = active ? partnerKeys.find((entry) => entry.jobId === job.id) : undefined;
      return {
        ...details,
        hasPhoto: Boolean(row.has_photo),
        sampleCount: Number(row.sample_count ?? 0),
        id: job.id,
        state: job.state,
        mine,
        highlights: localSummary(details.text),
        km:
          !mine && self && (active || job.state === 'open')
            ? Number(distanceKm(jobCoords(job), origin).toFixed(1))
            : undefined,
        partnerGps: partner ? partnerFixes.get(partner.key) : undefined,
        reached: mine && job.state === 'open' ? (reached.get(job.id) ?? 0) : undefined,
      };
    });

    const pending =
      role === 'admin'
        ? (
            await db().query(
              `SELECT w.* FROM market_workers w JOIN users u ON u.id = w.id
               WHERE u.is_active AND NOT w.verified AND w.id <> $1
               ORDER BY w.updated_at DESC LIMIT 100`,
              [id],
            )
          ).rows.map((row) => ({ ...profileFromRow(row), id: row.id }))
        : [];
    const stats =
      role === 'admin'
        ? (
            await db().query(
              `SELECT count(*)::int AS total,
                      count(*) FILTER (WHERE state = 'done')::int AS completed,
                      count(*) FILTER (WHERE state = 'cancelled')::int AS cancelled
               FROM market_jobs`,
            )
          ).rows[0]
        : undefined;
    const memberRow = (await db().query('SELECT enabled FROM market_memberships WHERE user_id = $1', [id])).rows[0];

    res.set('Cache-Control', 'no-store').json({
      feed,
      nextCursor: hasMore && last ? encodeCursor(String(last.cursor_ts), last.id) : null,
      self,
      pending,
      stats,
      member: Boolean(memberRow?.enabled),
    });
  }),
);

async function postgresReached(pageJobs: Job[], viewerId: string): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  const open = pageJobs.filter((job) => job.customer === viewerId && job.state === 'open');
  if (open.length === 0) return result;
  const ids = open.map((job) => job.id);
  const candidates = (
    await db().query(
      `SELECT j.id AS job_id, j.category, j.lat AS job_lat, j.lng AS job_lng, w.lat, w.lng
       FROM market_jobs j
       JOIN market_workers w ON w.verified AND j.category = ANY(w.skills) AND w.id <> j.customer
       JOIN users u ON u.id = w.id AND u.is_active
       WHERE j.id = ANY($1::uuid[])
         AND NOT (j.details->'skipped' ? w.id::text)
         AND w.lat BETWEEN j.lat - 1.5 AND j.lat + 1.5
         AND w.lng BETWEEN j.lng - 1.5 AND j.lng + 1.5`,
      [ids],
    )
  ).rows;
  const counts = new Map<string, number>();
  for (const row of candidates) {
    const job = open.find((entry) => entry.id === row.job_id);
    if (!job) continue;
    const km = distanceKm(
      { lat: Number(row.job_lat), lng: Number(row.job_lng) },
      { lat: Number(row.lat), lng: Number(row.lng) },
    );
    if (km <= radiusFor(row.category)) counts.set(row.job_id, (counts.get(row.job_id) ?? 0) + 1);
  }
  for (const id of ids) result.set(id, counts.get(id) ?? 0);
  return result;
}

async function localBoard(id: string, role: string, limit: number, cursor: Cursor | null) {
  const self = workers.get(id);
  const selfFix = await getPosition(id);
  const workerFixes = await getPositions([...workers.keys()]);
  const sorted = [...jobs.values()].sort((a, b) => b.details.created - a.details.created);
  const partnerKeys: string[] = [];
  for (const job of sorted) {
    if ((job.customer === id || job.worker === id) && ['accepted', 'travelling'].includes(job.state)) {
      const partner = job.customer === id ? job.worker : job.customer;
      if (partner) partnerKeys.push(`${job.id}:${partner}`);
    }
  }
  const partnerFixes = await getPositions(partnerKeys);
  const cursorTime = cursor ? Date.parse(cursor.t) : null;
  const visible = sorted.filter((job) => {
    if (!canSeeJob(job, id, self, selfFix)) return false;
    if (cursor && cursorTime !== null) {
      const created = job.details.created;
      if (!(created < cursorTime || (created === cursorTime && job.id < cursor.id))) return false;
    }
    return true;
  });
  const hasMore = visible.length > limit;
  const page = visible.slice(0, limit);
  const last = page[page.length - 1];

  const feed = page.map((job) => {
    const mine = job.customer === id;
    const { skipped, pin, photo, samples, requestId, list, ...details } = job.details;
    const active = job.state === 'accepted' || job.state === 'travelling';
    const partner = active ? partnerFixes.get(`${job.id}:${mine ? job.worker : job.customer}`) : undefined;
    return {
      ...details,
      hasPhoto: Boolean(photo),
      sampleCount: samples?.length || 0,
      id: job.id,
      state: job.state,
      mine,
      highlights: localSummary(details.text),
      km:
        !mine && self && (active || job.state === 'open')
          ? Number(distanceKm(jobCoords(job), selfFix ?? areaCoords(self.area)).toFixed(1))
          : undefined,
      partnerGps: partner,
      reached:
        mine && job.state === 'open'
          ? [...workers].filter(([uid, p]) => canAccept(job, uid, p, workerFixes.get(uid) ?? null)).length
          : undefined,
    };
  });

  const pending =
    role === 'admin'
      ? [...workers].filter(([uid, p]) => !p.verified && uid !== id).map(([uid, p]) => ({ ...p, id: uid }))
      : [];
  const stats =
    role === 'admin'
      ? {
          total: jobs.size,
          completed: [...jobs.values()].filter((j) => j.state === 'done').length,
          cancelled: [...jobs.values()].filter((j) => j.state === 'cancelled').length,
        }
      : undefined;
  return {
    feed,
    nextCursor: hasMore && last ? encodeCursor(new Date(last.details.created).toISOString(), last.id) : null,
    self,
    pending,
    stats,
    member: memberIds.has(id),
  };
}

// ---------------------------------------------------------------------------
// Worker application and admin verification
// ---------------------------------------------------------------------------
router.post(
  '/apply',
  rateLimit({ windowMs: 60000, max: 10, name: 'market-apply' }),
  asyncHandler(async (req, res) => {
    const id = req.user!.id;
    const parsed = parse(application, req.body);
    const profile: Profile = {
      ...parsed,
      skills: [...new Set(parsed.skills)],
      verified: false,
      revision: randomUUID(),
    };
    if (local) {
      workers.set(id, profile);
    } else {
      const coords = areaCoords(profile.area);
      await db().query(
        `INSERT INTO market_workers (id, profile, name, area, skills, verified, revision, lat, lng, updated_at)
         VALUES ($1, $2::jsonb, $3, $4, $5, false, $6, $7, $8, now())
         ON CONFLICT (id) DO UPDATE SET
           profile = EXCLUDED.profile, name = EXCLUDED.name, area = EXCLUDED.area,
           skills = EXCLUDED.skills, verified = false, revision = EXCLUDED.revision,
           lat = EXCLUDED.lat, lng = EXCLUDED.lng, updated_at = now()`,
        [id, JSON.stringify(profile), profile.name, profile.area, profile.skills, profile.revision, coords.lat, coords.lng],
      );
    }
    res.json({ ok: true });
  }),
);

router.post(
  '/verify',
  requireRole('admin'),
  requireStepUp(),
  asyncHandler(async (req, res) => {
    const { id, revision } = parse(z.object({ id: z.string().uuid(), revision: z.string().uuid() }), req.body);
    if (id === req.user!.id) throw new WorkflowError(403, 'Independent review required.');
    if (local) throw new WorkflowError(409, 'Verification requires the production database.');
    await transaction(async (c) => {
      const result = await c.query(
        `UPDATE market_workers
         SET profile = jsonb_set(profile, '{verified}', 'true'::jsonb),
             verified = true, reviewed_by = $1, reviewed_at = now(), updated_at = now()
         WHERE id = $2 AND revision = $3`,
        [req.user!.id, id, revision],
      );
      if (!result.rowCount) throw new WorkflowError(409, 'Profile changed. Review again.');
      await c.query(
        `INSERT INTO market_worker_reviews (worker_id, reviewer_id, revision, decision)
         VALUES ($1, $2, $3, 'verified')`,
        [id, req.user!.id, revision],
      );
      await c.query(
        `INSERT INTO market_audit_events (actor_id, action, subject_type, subject_id, metadata)
         VALUES ($1, 'worker.verified', 'market_worker', $2, $3::jsonb)`,
        [req.user!.id, id, JSON.stringify({ revision })],
      );
    });
    res.json({ ok: true });
  }),
);

// Local demo helper only. Never mounted in production (see index.ts guard).
if (local) {
  router.post('/simulate', (req, res) => {
    const p = workers.get(req.user!.id);
    if (p) p.verified = true;
    res.json({ ok: !!p });
  });
}

// ---------------------------------------------------------------------------
// Job creation
// ---------------------------------------------------------------------------
function newJob(body: z.infer<typeof brief>, customer: string): Job {
  validateBrief(body.text, body.category, body.budget);
  for (const entry of body.list || []) validateBrief(entry, body.category);
  const origin = body.pin ? { lat: body.pin.lat, lng: body.pin.lng } : areaCoords(body.area);
  // Strictly increasing timestamps keep local demo ordering deterministic.
  const created = local ? (localClock = Math.max(Date.now(), localClock + 1)) : Date.now();
  return {
    id: body.requestId || randomUUID(),
    customer,
    worker: null,
    state: 'open',
    origin,
    details: {
      ...body,
      tasks: body.list?.map((label) => ({ label, checked: false })),
      area: body.pin ? 'GPS location' : body.area,
      created,
      skipped: [],
      messages: [],
    },
  };
}

router.post(
  '/jobs',
  rateLimit({ windowMs: 60000, max: 20, name: 'market-jobs-create' }),
  asyncHandler(async (req, res) => {
    const drafts = Array.isArray(req.body?.requests)
      ? parse(z.array(brief).min(2).max(5), req.body.requests)
      : [parse(brief, req.body)];
    const batch = drafts.map((body) => newJob(body, req.user!.id));
    const ids = batch.map((j) => j.id);
    if (new Set(ids).size !== ids.length) throw new WorkflowError(400, 'Duplicate request IDs.');

    if (local) {
      for (const job of batch) {
        const existing = jobs.get(job.id);
        if (existing && existing.customer !== job.customer) throw new WorkflowError(409, 'Request ID unavailable.');
      }
      for (const job of batch) if (!jobs.has(job.id)) jobs.set(job.id, job);
    } else {
      await transaction(async (c) => {
        for (const job of batch) {
          const { stored, photo } = jobSecret(job.details);
          const inserted = await c.query(
            `INSERT INTO market_jobs (id, customer, state, details, category, area, lat, lng)
             VALUES ($1, $2, 'open', $3::jsonb, $4, $5, $6, $7)
             ON CONFLICT (id) DO NOTHING RETURNING id`,
            [
              job.id,
              job.customer,
              JSON.stringify(stored),
              job.details.category,
              job.details.area,
              job.origin.lat,
              job.origin.lng,
            ],
          );
          if (!inserted.rowCount) {
            const existing = (await c.query('SELECT customer FROM market_jobs WHERE id = $1', [job.id])).rows[0];
            if (!existing || existing.customer !== job.customer) throw new WorkflowError(409, 'Request ID unavailable.');
            continue; // idempotent retry: keep existing job and media
          }
          if (photo) {
            await insertMarketMedia(c, job.id, 'photo', photo);
          }
        }
      });
    }
    if (!local) {
      // Best-effort realtime hint only; the durable board query remains authoritative.
      await publishMarketEvent({
        type: 'market.job_created',
        userIds: [req.user!.id],
        jobId: ids[0],
      }).catch(() => undefined);
    }
    res.status(201).json({ id: ids[0], ids });
  }),
);

// ---------------------------------------------------------------------------
// Job state machine
// ---------------------------------------------------------------------------
const action = z.object({
  type: z.enum([
    'accept',
    'skip',
    'cancel',
    'travel',
    'done',
    'message',
    'add',
    'check',
    'substitute',
    'approve',
    'reject',
    'quote',
    'agree',
    'rate',
    'pay',
    'sample',
    'choose',
  ]),
  message: text.optional(),
  label: item.optional(),
  index: z.number().int().nonnegative().optional(),
  checked: z.boolean().optional(),
  amount: price.optional(),
  revision: z.string().uuid().optional(),
  stars: z.number().int().min(1).max(5).optional(),
  image: image.optional(),
});

type ActionOutcome = { job: Job; mediaReset: boolean };

/** Apply one authorised action in memory. Throws WorkflowError for anything not allowed. */
function applyAction(
  job: Job | undefined,
  id: string,
  profile: Profile | undefined,
  fix: Fix | null,
  input: ActionInput,
): ActionOutcome {
  if (!job) throw new WorkflowError(404, 'Request unavailable.');
  const mine = job.customer === id;
  const assigned = job.worker === id;
  const active = ['accepted', 'travelling'].includes(job.state);
  const d = job.details;
  const task = input.index === undefined ? undefined : d.tasks?.[input.index];
  const partner = active && (mine || assigned);
  let mediaReset = false;

  if (mine && job.state === 'done' && input.type === 'rate' && input.stars && !d.rating) {
    d.rating = input.stars;
    return { job, mediaReset };
  }
  if (local && mine && job.state === 'done' && input.type === 'pay' && d.agreed && !d.paid) {
    const fee = memberIds.has(id) ? 0 : Math.round(d.agreed * 0.1);
    d.paid = { gross: d.agreed, fee, net: d.agreed - fee };
    return { job, mediaReset };
  }
  if (partner) {
    if (input.label) validateBrief(input.label, d.category);
    if (input.type === 'sample' && assigned && input.image && (d.samples?.length || 0) < 3) {
      (d.samples ??= []).push(input.image);
      return { job, mediaReset };
    }
    if (input.type === 'choose' && mine && input.index !== undefined && d.samples?.[input.index]) {
      d.choice = input.index;
      return { job, mediaReset };
    }
    if (input.type === 'quote' && input.amount && !d.agreed) {
      validateBrief(d.text, d.category, input.amount);
      d.offer = { amount: input.amount, customer: mine, revision: randomUUID() };
      return { job, mediaReset };
    }
    if (
      input.type === 'agree' &&
      d.offer &&
      d.offer.customer !== mine &&
      d.offer.revision === input.revision
    ) {
      d.agreed = d.offer.amount;
      delete d.offer;
      return { job, mediaReset };
    }
    if (input.type === 'reject' && d.offer && d.offer.revision === input.revision) {
      delete d.offer;
      return { job, mediaReset };
    }
    if (input.type === 'add' && mine && input.label && (d.tasks?.length || 0) < 30) {
      (d.tasks ??= []).push({ label: input.label, checked: false });
      return { job, mediaReset };
    }
    if (task && assigned && !task.replacement) {
      if (input.type === 'check' && input.checked !== undefined) {
        task.checked = input.checked;
        return { job, mediaReset };
      }
      if (input.type === 'substitute' && input.label && !task.checked) {
        task.replacement = input.label;
        return { job, mediaReset };
      }
    }
    if (
      task?.replacement &&
      mine &&
      task.replacement === input.label &&
      ['approve', 'reject'].includes(input.type)
    ) {
      if (input.type === 'approve') task.label = task.replacement;
      delete task.replacement;
      return { job, mediaReset };
    }
    if (input.type === 'done' && (d.offer || d.tasks?.some((t) => t.replacement))) {
      throw new WorkflowError(409, 'Resolve pending offers and substitutions first.');
    }
  }

  if (input.type === 'accept' && canAccept(job, id, profile, fix)) {
    if (
      local &&
      [...jobs.values()].some((j) => j.worker === id && ['accepted', 'travelling'].includes(j.state))
    ) {
      throw new WorkflowError(409, 'Finish your current job first.');
    }
    job.worker = id;
    job.details.name = profile!.name;
    job.state = 'accepted';
  } else if (input.type === 'skip' && canAccept(job, id, profile, fix)) {
    job.details.skipped.push(id);
  } else if (input.type === 'travel' && assigned && job.state === 'accepted') {
    job.state = 'travelling';
  } else if (input.type === 'done' && active && (mine || assigned)) {
    job.state = 'done';
  } else if (
    input.type === 'cancel' &&
    ((mine && job.state === 'open') || ((mine || assigned) && active))
  ) {
    job.state = 'cancelled';
  } else if (input.type === 'message' && input.message && (mine || assigned) && active) {
    validateBrief(input.message, job.details.category);
    job.details.messages.push({ by: mine ? 'Customer' : job.details.name!, text: input.message });
  } else if (input.type === 'pay') {
    throw new WorkflowError(409, 'Online payments are not enabled yet.');
  } else {
    throw new WorkflowError(409, 'This action is no longer available. Check the latest status.');
  }

  if (job.state === 'done' || job.state === 'cancelled') {
    delete job.details.pin;
    delete job.details.photo;
    delete job.details.samples;
    mediaReset = true;
  }
  return { job, mediaReset };
}

router.post(
  '/jobs/:id',
  rateLimit({ windowMs: 60000, max: 90, name: 'market-jobs-action' }),
  asyncHandler(async (req, res) => {
    const key = parse(z.string().uuid(), req.params.id);
    const input = parse(action, req.body);
    const id = req.user!.id;
    const fix = await getPosition(id);
    let mediaReset = false;
    let workerId: string | null = null;
    let customerId: string | null = null;

    if (local) {
      const outcome = applyAction(jobs.get(key), id, workers.get(id), fix, input);
      mediaReset = outcome.mediaReset;
      workerId = outcome.job.worker;
      customerId = outcome.job.customer;
    } else {
      await transaction(async (c) => {
        const row = (await c.query('SELECT * FROM market_jobs WHERE id = $1 FOR UPDATE', [key])).rows[0];
        if (!row) throw new WorkflowError(404, 'Request unavailable.');
        const job = rowToJob(row);
        const media = (
          await c.query('SELECT kind, data, storage_key FROM market_job_media WHERE job_id = $1 ORDER BY created_at ASC, id ASC', [
            key,
          ])
        ).rows;
        for (const entry of media) {
          const bytes = entry.data
            ? Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data)
            : await getMarketMediaBytes({ storageKey: entry.storage_key }).catch(() => null);
          if (!bytes) continue;
          const url = `data:image/jpeg;base64,${bytes.toString('base64')}`;
          if (entry.kind === 'photo') job.details.photo ??= url;
          else (job.details.samples ??= []).push(url);
        }
        const beforeSamples = job.details.samples?.length ?? 0;
        const profileRow = (await c.query('SELECT * FROM market_workers WHERE id = $1', [id])).rows[0];
        const profile = profileRow ? profileFromRow(profileRow) : undefined;

        const outcome = applyAction(job, id, profile, fix, input);
        const addedSamples = (job.details.samples ?? []).slice(beforeSamples);
        const { stored } = jobSecret(job.details);
        await c.query(
          `UPDATE market_jobs
           SET state = $2, worker = $3, details = $4::jsonb,
               agreed_amount = $5, rating = $6, updated_at = now()
           WHERE id = $1`,
          [
            key,
            job.state,
            job.worker,
            JSON.stringify(stored),
            job.details.agreed ?? null,
            job.details.rating ?? null,
          ],
        );
        if (outcome.mediaReset) {
          await c.query('DELETE FROM market_job_media WHERE job_id = $1', [key]);
        } else {
          for (const sample of addedSamples) {
            await insertMarketMedia(c, key, 'sample', sample);
          }
        }
        await c.query(
          `INSERT INTO market_audit_events (actor_id, action, subject_type, subject_id, metadata)
           VALUES ($1, $2, 'market_job', $3, $4::jsonb)`,
          [id, `job.${input.type}`, key, JSON.stringify({ state: job.state })],
        );
        mediaReset = outcome.mediaReset;
        workerId = job.worker;
        customerId = job.customer;
      });
    }

    if (mediaReset) {
      await Promise.all([
        setPosition(`${key}:${workerId}`, null),
        setPosition(`${key}:${customerId}`, null),
      ]);
    }
    if (!local) {
      const titleByType: Record<string, string> = {
        accept: 'Job accepted',
        travel: 'Partner is on the way',
        done: 'Job completed',
        cancel: 'Job cancelled',
        message: 'New job message',
      };
      const notifyTitle = titleByType[input.type];
      if (notifyTitle) {
        await notifyJobParticipants(
          key,
          customerId,
          workerId,
          notifyTitle,
          `Update for your ShoporA job: ${notifyTitle}.`,
          `job.${input.type}`,
        );
      } else {
        await publishMarketEvent({
          type: 'market.job_action',
          userIds: [customerId, workerId].filter(Boolean) as string[],
          jobId: key,
        }).catch(() => undefined);
      }
    }
    res.json({ ok: true });
  }),
);

export default router;
