import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { config, isDemoMode } from './config.js';
import { logger } from './logger.js';
import { errorHandler, notFound, asyncHandler } from './middleware/error.js';
import { requestId } from './middleware/request-id.js';
import { rateLimit } from './middleware/rate-limit.js';
import authRoutes from './modules/auth/routes.js';
import chatRoutes from './modules/chat/routes.js';
import catalogueRoutes from './modules/catalogue/routes.js';
import providerRoutes from './modules/providers/routes.js';
import matchingRoutes from './modules/matching/routes.js';
import quoteRoutes from './modules/quotes/routes.js';
import bookingRoutes from './modules/bookings/routes.js';
import supportRoutes from './modules/support/routes.js';
import adminRoutes from './modules/admin/routes.js';
import catalogRoutes from './modules/catalog/routes.js';
import requestRoutes from './modules/requests/routes.js';
import orderRoutes from './modules/orders/routes.js';
import marketRoutes from './modules/market/routes.js';
import paymentRoutes from './modules/payments/routes.js';
import notificationRoutes from './modules/notifications/routes.js';
import { closeQueues, scheduleCleanupJobs } from './lib/queue.js';
import { startRealtimeSubscriber } from './lib/realtime.js';
import { startBackgroundWorkers } from './lib/workers.js';
import { selectedPaymentProvider } from './modules/payments/provider.js';
import { db, isPostgresConfigured, closeDatabase } from './db/index.js';
import { assertRedisReady, closeRedis } from './redis.js';

const app = express();
app.disable('x-powered-by');

// Trust proxy (for accurate client IPs behind load balancers)
app.set('trust proxy', process.env.TRUST_PROXY_HOPS ? Number(process.env.TRUST_PROXY_HOPS) : false);

const allowedOrigins = new Set(
  [config.webBaseUrl, ...(process.env.CORS_ORIGINS ?? '').split(',')]
    .map((value) => value.trim())
    .filter(Boolean),
);

// Security middleware
app.use(helmet({ contentSecurityPolicy: false }));
app.use(
  cors({
    origin(origin, callback) {
      // Same-origin requests / native apps send no Origin header.
      callback(null, !origin || allowedOrigins.has(origin));
    },
    credentials: true,
  }),
);
// Razorpay/mock webhook signatures are verified over the exact raw bytes.
app.use(
  '/api/v1/payments/webhook',
  express.raw({ type: 'application/json', limit: '1mb' }),
  (req: Request, _res: Response, next: NextFunction) => {
    (req as Request & { rawBody?: Buffer }).rawBody = req.body as Buffer;
    next();
  },
);
app.use(express.json({ limit: '1mb' }));

// Layered rate limiting: a broad API ceiling plus stricter buckets.
app.use('/api/v1/', rateLimit({ windowMs: 60 * 1000, max: 300, name: 'api' }));
app.use('/api/v1/auth/', rateLimit({ windowMs: 60 * 1000, max: 120, name: 'auth' }));
app.use('/api/v1/conversations/', rateLimit({ windowMs: 60 * 1000, max: 60, name: 'conversations' }));
app.use('/api/v1/requests/', rateLimit({ windowMs: 60 * 1000, max: 60, name: 'requests' }));
app.use('/api/v1/catalog/', rateLimit({ windowMs: 60 * 1000, max: 120, name: 'catalog' }));

// Request ID + logging
app.use(requestId);
app.use((req: Request, _res: Response, next: NextFunction) => {
  logger.debug({ method: req.method, path: req.path, requestId: (req as any).requestId }, 'Incoming request');
  next();
});

// Liveness only checks the process. Health includes database readiness.
app.get('/live', (_req, res) => res.json({ status: 'alive' }));

// Health check
app.get('/health', asyncHandler(async (_req: Request, res: Response) => {
  const configured = isPostgresConfigured();
  const dbOk = configured && await checkDatabase();
  res.status(configured && !dbOk ? 503 : 200).json({
    status: dbOk ? 'ok' : configured ? 'degraded' : 'demo',
    service: 'everyday-ai-server',
    version: '1.0.0-mvp',
    environment: config.nodeEnv,
    demo_mode: isDemoMode(),
    ai_enabled: config.aiEnabled,
    payments_enabled: config.featurePayments,
    timestamp: new Date().toISOString(),
    checks: {
      database: dbOk ? 'connected' : configured ? 'not_ready' : 'in_memory_demo',
    },
  });
}));

async function checkDatabase(): Promise<boolean> {
  try {
    const { rows } = await db().query(`SELECT current_setting('server_encoding') = 'UTF8'
      AND EXISTS (SELECT FROM categories WHERE slug = 'house_cleaning')
      AND EXISTS (SELECT FROM information_schema.columns WHERE table_schema = current_schema()
        AND table_name = 'messages' AND column_name = 'turn_sequence')
      AND EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'orders'::regclass
        AND conname = 'orders_provider_slot_exclusion') AS ready`);
    return rows[0]?.ready === true;
  } catch {
    return false;
  }
}

// API routes
app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/conversations', chatRoutes);
app.use('/api/v1/services', catalogueRoutes);
app.use('/api/v1/providers', providerRoutes);
app.use('/api/v1/matching', matchingRoutes);
app.use('/api/v1/quotes', quoteRoutes);
// The legacy write path lacks booking integrity. Keep history readable only.
app.use('/api/v1/bookings', (req, res, next) => {
  if (req.method !== 'GET') { res.status(410).json({ message: 'Use requests and provider offers to create or update a booking.' }); return; }
  next();
}, bookingRoutes);
app.use('/api/v1/support/tickets', supportRoutes);
app.use('/api/v1/support', supportRoutes);
app.use('/api/v1/admin', adminRoutes);
app.use('/api/v1/catalog', catalogRoutes);
app.use('/api/v1/requests', requestRoutes);
app.use('/api/v1/orders', orderRoutes);
app.use('/api/v1/notifications', notificationRoutes);
app.use('/api/v1/payments', paymentRoutes);
// Marketplace is production-backed (PostgreSQL + Redis). The demo store is
// never reachable when NODE_ENV=production or DATABASE_URL is absent there.
if (config.featureMarket) {
  app.use('/api/v1/market', marketRoutes);
} else {
  app.use('/api/v1/market', (_req, res) => {
    res.status(503).json({ error: 'disabled', message: 'Marketplace is temporarily unavailable.' });
  });
}

// 404
app.use(notFound);

// Error handler (must be last)
app.use(errorHandler);

let server: any = null;

async function start(): Promise<void> {
  await assertRedisReady();
  await startBackgroundWorkers().catch((error) => logger.warn({ err: error }, 'Background workers failed to start'));
  await startRealtimeSubscriber().catch((error) => logger.warn({ err: error }, 'Realtime subscriber failed to start'));
  await scheduleCleanupJobs().catch((error) => logger.warn({ err: error }, 'Cleanup scheduling failed'));
  await new Promise<void>((resolve, reject) => {
    server = app.listen(config.port, () => {
      logger.info(
        {
          port: config.port,
          env: config.nodeEnv,
          demo_mode: isDemoMode(),
          market: config.featureMarket,
          payments: config.featurePayments ? selectedPaymentProvider() : 'disabled',
          realtime: config.featureRealtime,
        },
        'ShoporA server started',
      );
      resolve();
    });
    server.once('error', reject);
  });
  // Bound slow clients (slow-loris) at the Node layer as well as the proxy.
  if (server) {
    server.headersTimeout = 20_000;
    server.requestTimeout = 30_000;
    server.keepAliveTimeout = 5_000;
  }
}

if (process.env.NODE_ENV !== 'test') {
  start().catch((error) => {
    logger.fatal({ err: error }, 'Server failed to start');
    process.exit(1);
  });
}

export { server };
export default app;

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`${signal} received — shutting down`);
  await new Promise<void>((resolve) => {
    if (!server) return resolve();
    server.close(() => resolve());
  });
  await Promise.allSettled([closeQueues(), closeRedis(), closeDatabase()]);
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
