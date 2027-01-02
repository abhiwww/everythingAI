// Disposable, real PostgreSQL integration suite; never use a production URL.
import assert from 'node:assert/strict';
import { readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import childProcess from 'node:child_process';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import supertest from 'supertest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const serverRoot = path.join(root, 'server');
const require = createRequire(import.meta.url);
// Keep native helper processes hidden on Windows, including library children.
const spawn = childProcess.spawn;
childProcess.spawn = (cmd, args, options) => spawn(cmd, args, { ...options, windowsHide: true });
syncBuiltinESMExports();
const build = childProcess.spawnSync(process.execPath, ['node_modules/typescript/bin/tsc'], { cwd: serverRoot, stdio: 'inherit', windowsHide: true });
assert.equal(build.status, 0, 'Server build must succeed');
const dbName = `booking_test_${randomUUID().replaceAll('-', '')}`;
const testDir = path.join(root, 'work', dbName);
await mkdir(testDir, { recursive: true });
let embedded;
let admin;
let pool;
let closeDatabase;
let httpServer;
let web;
let browser;
let count = 0;
const results = [];
const test = async (name, fn) => { await fn(); count++; results.push(name); console.log(`PASS ${name}`); };
try {
  let baseUrl = process.env.TEST_DATABASE_URL;
  if (!baseUrl) {
    const { default: EmbeddedPostgres } = await import('embedded-postgres');
    embedded = new EmbeddedPostgres({ databaseDir: path.join(testDir, 'data'), user: 'postgres', password: 'local-test-only', port: 55439, persistent: false, postgresFlags: ['-h', '127.0.0.1'], onLog: () => {}, onError: () => {} });
    await embedded.initialise(); await embedded.start();
    baseUrl = 'postgresql://postgres:local-test-only@127.0.0.1:55439/postgres';
  }
  admin = new pg.Client({ connectionString: baseUrl }); await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName} TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C'`);
  const url = new URL(baseUrl); url.pathname = `/${dbName}`;
  process.env.DATABASE_URL = url.toString();
  process.env.NODE_ENV = 'test'; process.env.DEMO_MODE = 'true'; process.env.LOG_LEVEL = process.env.TEST_LOG_LEVEL || process.env.LOG_LEVEL || 'silent';
  process.env.JWT_ACCESS_SECRET = 'integration-test-secret-with-more-than-32-characters';
  pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  await test('migration runner applies every migration once and replays safely', async () => {
    const run = () => childProcess.spawnSync(process.execPath, ['scripts/migrate.mjs'], {
      cwd: serverRoot, env: process.env, encoding: 'utf8', windowsHide: true,
    });
    const first = run();
    assert.equal(first.status, 0, first.stderr || first.stdout);
    assert.match(first.stdout, /Migrations complete: 7 applied/);
    const second = run();
    assert.equal(second.status, 0, second.stderr || second.stdout);
    assert.match(second.stdout, /Migrations up to date/);
    await pool.query(await readFile(path.join(root,'migrations/003_booking_integrity.sql'),'utf8'));
    for (const name of ['005_chat_integrity.sql','006_production_market_auth.sql','007_phase1_payments_notifications.sql']) {
      await pool.query(await readFile(path.join(root,'migrations',name),'utf8'));
    }
  });
  await test('005 repairs individual missing constraints on upgrade and replays', async () => {
    const sql = await readFile(path.join(root,'migrations/005_chat_integrity.sql'),'utf8');
    for (const [table, name] of [['request_offers','offers_positive_eta'],['request_offers','offers_positive_price'],['orders','orders_valid_slot']]) {
      await pool.query(`ALTER TABLE ${table} DROP CONSTRAINT ${name}`);
      await pool.query(sql);
      assert.equal((await pool.query('SELECT FROM pg_constraint WHERE conname=$1',[name])).rowCount,1);
    }
  });
  await test('real category and disabled demo seeds replay safely', async () => {
    for (const file of ['seed-categories.ts','seed-demo.ts']) {
      for (let i=0;i<2;i++) {
        const seed=childProcess.spawnSync(process.execPath,['--import','tsx','scripts/'+file],
          {cwd:serverRoot, windowsHide:true, encoding:'utf8',timeout:30000});
        assert.equal(seed.status,0, file + ' failed: ' + seed.stderr.slice(-350));
      }
    }
    assert.equal((await pool.query("SELECT FROM users WHERE NOT is_active")).rowCount,4);
    assert.equal((await pool.query("SELECT FROM provider_profiles")).rowCount,3);
    assert.equal((await pool.query("SELECT FROM addresses")).rowCount,1);
    assert.equal((await pool.query("SELECT FROM categories WHERE slug='house_cleaning'")).rowCount,1);
  });
  const app = require('../dist/index.js').default;
  closeDatabase = require('../dist/db/index.js').closeDatabase;
  // Model separate clients behind a loopback proxy to exercise real rate limits.
  app.set('trust proxy', 'loopback');
  const clients = new Map();
  const api = supertest(app);
  const send = (method, route, token, body) => {
    if (!clients.has(token)) clients.set(token, '192.0.2.' + (clients.size + 1));
    const req = api[method](`/api/v1${route}`).set('Authorization', `Bearer ${token}`).set('X-Forwarded-For', clients.get(token));
    return body === undefined ? req : req.send(body);
  };
  let anonCounter = 0;
  const anon = (method, route, body) => {
    const req = api[method](`/api/v1${route}`).set('X-Forwarded-For', `198.51.100.${++anonCounter}`);
    return body === undefined ? req : req.send(body);
  };
  await test('readiness requires the seeded catalogue while liveness stays available', async()=>{
    await api.get('/health').expect(200);
    await pool.query("UPDATE categories SET slug='test_unavailable' WHERE slug='house_cleaning'");
    await api.get('/live').expect(200);
    await api.get('/health').expect(503);
    await pool.query("UPDATE categories SET slug='house_cleaning' WHERE slug='test_unavailable'");
    await api.get('/health').expect(200);
  });
  async function user(name, role) {
    const r = await anon('post','/auth/register',{ email: `${name}@example.com`, password: 'TestPassword123!', role });
    assert.equal(r.status, 201, JSON.stringify(r.body)); return { ...r.body.user, token: r.body.token, refreshToken: r.body.refreshToken };
  }
  await test('session revocation and fresh sign-in',async()=>{
    const account = await user('session','customer');
    await send('post','/auth/logout',account.token,{ refreshToken: account.refreshToken }).expect(200);
    await send('get','/auth/me',account.token).expect(401);
    await anon('post','/auth/refresh',{ refreshToken: account.refreshToken }).expect(401);
    const login=await anon('post','/auth/login',{ email: account.email, password: 'TestPassword123!' }).expect(200);
    await send('get','/auth/me',login.body.token).expect(200);
  });
  await test('refresh tokens rotate and replay revokes the whole family', async () => {
    const email = 'rotate@example.com';
    const reg = await anon('post','/auth/register',{ email, password: 'TestPassword123!', role: 'customer' }).expect(201);
    assert.ok(reg.body.refreshToken && reg.body.expiresIn > 0);
    const hash = (await pool.query('SELECT password_hash FROM users WHERE email=$1',[email])).rows[0].password_hash;
    assert.ok(hash.startsWith('$argon2id$'), 'new passwords use Argon2id');
    const rotated = await anon('post','/auth/refresh',{ refreshToken: reg.body.refreshToken }).expect(200);
    assert.notEqual(rotated.body.refreshToken, reg.body.refreshToken);
    assert.notEqual(rotated.body.token, reg.body.token);
    await anon('post','/auth/refresh',{ refreshToken: reg.body.refreshToken }).expect(401);
    await anon('post','/auth/refresh',{ refreshToken: rotated.body.refreshToken }).expect(401);
    await anon('post','/auth/login',{ email, password: 'TestPassword123!' }).expect(200);
  });
  await test('legacy bcrypt hashes upgrade to Argon2id on login', async () => {
    const bcrypt = require('bcryptjs');
    const id = randomUUID(); const email = 'legacy@example.com';
    await pool.query('INSERT INTO users (id, email, password_hash, role, is_active) VALUES ($1,$2,$3,$4,true)',
      [id, email, await bcrypt.hash('LegacyPass123!', 10), 'customer']);
    await anon('post','/auth/login',{ email, password: 'LegacyPass123!' }).expect(200);
    const hash = (await pool.query('SELECT password_hash FROM users WHERE id=$1',[id])).rows[0].password_hash;
    assert.ok(hash.startsWith('$argon2id$'));
  });
  await test('repeated login failures lock the account', async () => {
    const email = 'locked@example.com';
    await anon('post','/auth/register',{ email, password: 'CorrectPass123!' }).expect(201);
    for (let i = 0; i < 5; i++) await anon('post','/auth/login',{ email, password: 'WrongPass123!' }).expect(401);
    const locked = await anon('post','/auth/login',{ email, password: 'CorrectPass123!' }).expect(429);
    assert.ok(locked.headers['retry-after']);
    await pool.query("UPDATE users SET locked_until = now() - interval '1 minute' WHERE email = $1",[email]);
    await anon('post','/auth/login',{ email, password: 'CorrectPass123!' }).expect(200);
  });
  await test('password change revokes old sessions and refresh tokens', async () => {
    const email = 'change@example.com';
    const reg = await anon('post','/auth/register',{ email, password: 'FirstPass123!' }).expect(201);
    await send('post','/auth/change-password', reg.body.token, { currentPassword: 'Wrong', newPassword: 'SecondPass123!' }).expect(401);
    const changed = await send('post','/auth/change-password', reg.body.token, { currentPassword: 'FirstPass123!', newPassword: 'SecondPass123!' }).expect(200);
    assert.ok(changed.body.token && changed.body.refreshToken);
    await send('get','/auth/me', reg.body.token).expect(401);
    await anon('post','/auth/refresh',{ refreshToken: reg.body.refreshToken }).expect(401);
    await anon('post','/auth/login',{ email, password: 'FirstPass123!' }).expect(401);
    await anon('post','/auth/login',{ email, password: 'SecondPass123!' }).expect(200);
    await send('get','/auth/me', changed.body.token).expect(200);
  });
  await test('phone OTP registration and sign-in', async () => {
    const phone = '9876501234';
    const sent = await anon('post','/auth/otp/request',{ phone }).expect(200);
    assert.equal(sent.body.sent, true);
    assert.match(sent.body.devCode, /^\d{6}$/);
    const stored = (await pool.query('SELECT code_hash FROM phone_verifications WHERE phone=$1',['+91'+phone])).rows;
    assert.equal(stored.length, 1);
    assert.notEqual(stored[0].code_hash, sent.body.devCode);
    const wrong = sent.body.devCode === '000000' ? '111111' : '000000';
    await anon('post','/auth/otp/verify',{ phone, code: wrong }).expect(401);
    const first = await anon('post','/auth/otp/verify',{ phone, code: sent.body.devCode, role: 'provider' }).expect(200);
    assert.equal(first.body.user.phone, '+91'+phone);
    assert.equal(first.body.user.role, 'provider');
    assert.equal(first.body.user.email, null);
    const me = await send('get','/auth/me', first.body.token).expect(200);
    assert.equal(me.body.user.phone_verified, true);
    const secondSent = await anon('post','/auth/otp/request',{ phone }).expect(200);
    const second = await anon('post','/auth/otp/verify',{ phone, code: secondSent.body.devCode }).expect(200);
    assert.equal(second.body.user.id, first.body.user.id);
  });
  const customer = await user('customer','customer'); const outsider = await user('outsider','customer');
  const provider = await user('provider','provider'); const otherProvider = await user('provider2','provider');
  const staff = await user('staff','customer'); await pool.query("UPDATE users SET role = 'admin' WHERE id = $1", [staff.id]);
  const farWorker = await user('farworker','provider');
  await test('marketplace profile review and simultaneous worker claims', async()=>{
    for(const u of [provider,otherProvider,farWorker]){
      const area = u === farWorker ? 'Kolar' : 'Indiranagar';
      await send('post','/market/apply',u.token,{name:'Shop',area,skills:['quick_commerce']}).expect(200);
      await send('post','/market/simulate',u.token,{}).expect(404);
      const {revision}=(await send('get','/market',u.token)).body.self;
      await send('post','/market/verify',u.token,{id:u.id,revision}).expect(403);
      await send('post','/market/verify',staff.token,{id:u.id,revision}).expect(200);
    }
    const reviewed = (await pool.query('SELECT revision FROM market_workers WHERE id=$1',[provider.id])).rows[0].revision;
    await send('post','/market/verify',staff.token,{id:provider.id,revision:reviewed}).expect(409);
    assert.equal((await pool.query('SELECT count(*)::int n FROM market_worker_reviews WHERE worker_id=$1',[provider.id])).rows[0].n,1);
    assert.equal((await pool.query("SELECT count(*)::int n FROM market_audit_events WHERE action='worker.verified' AND subject_id=$1",[farWorker.id])).rows[0].n,1);

    const job=await send('post','/market/jobs',customer.token,{
      text:'Two bottles of juice',area:'Indiranagar',category:'quick_commerce',
      list:['2 juice bottles'],photo:'data:image/jpeg;base64,/9j/2Q==',
    }).expect(201);
    const jobId=job.body.id;
    assert.equal((await pool.query("SELECT count(*)::int n FROM market_job_media WHERE job_id=$1 AND kind='photo'",[jobId])).rows[0].n,1);
    assert.equal((await pool.query("SELECT details ? 'photo' AS has_photo FROM market_jobs WHERE id=$1",[jobId])).rows[0].has_photo,false);
    assert.equal((await send('get','/market',farWorker.token)).body.feed.some(j=>j.id===jobId),false);
    await send('get','/market/photos/'+jobId,otherProvider.token).expect(404);
    const path='/market/jobs/'+jobId;
    const claims=await Promise.all([provider,otherProvider].map(u=>send('post',path,u.token,{type:'accept'})));
    assert.deepEqual(claims.map(c=>c.status).sort(),[200,409]);
    const winner = claims[0].status === 200 ? provider : otherProvider;
    const photos = await send('get','/market/photos/'+jobId,winner.token).expect(200);
    assert.equal(photos.body.photo,'data:image/jpeg;base64,/9j/2Q==');
    await send('post',path,winner.token,{type:'sample',image:'data:image/jpeg;base64,/9j/3Q=='}).expect(200);
    assert.equal((await pool.query("SELECT count(*)::int n FROM market_job_media WHERE job_id=$1 AND kind='sample'",[jobId])).rows[0].n,1);
    assert.equal((await send('get','/market/photos/'+jobId,customer.token)).body.samples.length,1);
    await send('post',path,winner.token,{type:'quote',amount:120}).expect(200);
    const offer=(await send('get','/market',customer.token)).body.feed.find(j=>j.id===jobId).offer;
    await send('post',path,customer.token,{type:'agree',revision:offer.revision}).expect(200);
    assert.equal((await pool.query('SELECT agreed_amount FROM market_jobs WHERE id=$1',[jobId])).rows[0].agreed_amount,120);
    const pin = { lat: 12.97, lng: 77.64 };
    await send('post','/market/gps',winner.token,{jobId,fix:pin}).expect(200);
    assert.deepEqual((await send('get','/market',customer.token)).body.feed.find(j=>j.id===jobId).partnerGps,pin);
    await send('post',path,customer.token,{type:'done'}).expect(200);
    assert.equal((await pool.query('SELECT count(*)::int n FROM market_job_media WHERE job_id=$1',[jobId])).rows[0].n,0);
    const doneFeed=(await send('get','/market',customer.token)).body.feed.find(j=>j.id===jobId);
    assert.equal(doneFeed.state,'done');
    assert.equal(doneFeed.partnerGps,undefined);
    assert.ok((await pool.query("SELECT count(*)::int n FROM market_audit_events WHERE subject_id=$1 AND action IN ('job.accept','job.sample','job.quote','job.agree','job.done')",[jobId])).rows[0].n >= 5);
    await send('post',path,customer.token,{type:'pay'}).expect(409);
    await send('post','/market/gps',winner.token,{jobId,fix:pin}).expect(403);
  });
  const { totpCode, currentTotpStep } = require('../dist/lib/totp.js');
  const { mockWebhookSignature } = require('../dist/modules/payments/provider.js');
  await test('phase1 mock payment captures, settles one payout credit, and rejects bad signatures', async () => {
    const paymentJob = await send('post','/market/jobs',customer.token,{
      text:'Two bottles of juice',area:'Indiranagar',category:'quick_commerce',
    }).expect(201);
    const paymentJobId = paymentJob.body.id;
    const paymentPath = '/market/jobs/' + paymentJobId;
    await send('post',paymentPath,provider.token,{type:'accept'}).expect(200);
    await send('post',paymentPath,provider.token,{type:'quote',amount:250}).expect(200);
    const paymentOffer = (await send('get','/market',customer.token)).body.feed.find(j => j.id === paymentJobId).offer;
    await send('post',paymentPath,customer.token,{type:'agree',revision:paymentOffer.revision}).expect(200);
    await send('post',paymentPath,customer.token,{type:'done'}).expect(200);

    const order = await send('post','/payments/orders',customer.token,{
      jobId: paymentJobId,
      idempotencyKey: `integration-${paymentJobId}`,
    }).expect(201);
    assert.equal(order.body.provider, 'mock');
    assert.equal(order.body.payment.amountPaise, 25000);
    assert.equal(order.body.payment.feePaise, 2500);
    assert.equal(order.body.payment.netPaise, 22500);
    assert.ok(order.body.mock?.providerOrderId && order.body.mock?.providerPaymentId && order.body.mock?.signature);

    const badVerify = await send('post','/payments/verify',customer.token,{
      providerOrderId: order.body.mock.providerOrderId,
      providerPaymentId: order.body.mock.providerPaymentId,
      signature: 'bad-signature',
    });
    assert.equal(badVerify.status, 400);

    const verified = await send('post','/payments/verify',customer.token,order.body.mock).expect(200);
    assert.equal(verified.body.payment.status, 'captured');
    assert.equal(verified.body.payment.providerPaymentId, order.body.mock.providerPaymentId);
    assert.equal((await pool.query('SELECT count(*)::int n FROM market_payout_credits WHERE payment_id=$1',[verified.body.payment.id])).rows[0].n, 1);
    assert.equal((await pool.query('SELECT payment_status FROM market_jobs WHERE id=$1',[paymentJobId])).rows[0].payment_status, 'captured');

    const replay = await send('post','/payments/verify',customer.token,order.body.mock).expect(200);
    assert.equal(replay.body.payment.status, 'captured');
    assert.equal((await pool.query('SELECT count(*)::int n FROM market_payout_credits WHERE payment_id=$1',[verified.body.payment.id])).rows[0].n, 1);
    await send('post','/market/jobs/'+paymentJobId,customer.token,{type:'pay'}).expect(409);
  });

  await test('phase1 signed webhook is idempotent and invalid signatures are audited', async () => {
    const paymentJob = await send('post','/market/jobs',customer.token,{
      text:'One milk packet',area:'Indiranagar',category:'quick_commerce',
    }).expect(201);
    const paymentJobId = paymentJob.body.id;
    const paymentPath = '/market/jobs/' + paymentJobId;
    await send('post',paymentPath,provider.token,{type:'accept'}).expect(200);
    await send('post',paymentPath,provider.token,{type:'quote',amount:100}).expect(200);
    const paymentOffer = (await send('get','/market',customer.token)).body.feed.find(j => j.id === paymentJobId).offer;
    await send('post',paymentPath,customer.token,{type:'agree',revision:paymentOffer.revision}).expect(200);
    await send('post',paymentPath,customer.token,{type:'done'}).expect(200);
    const order = await send('post','/payments/orders',customer.token,{
      jobId: paymentJobId,
      idempotencyKey: `webhook-${paymentJobId}`,
    }).expect(201);
    const payload = {
      event_id: `evt_${randomUUID()}`,
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: order.body.mock.providerPaymentId,
            order_id: order.body.mock.providerOrderId,
            status: 'captured',
            amount: 10000,
          },
        },
      },
    };
    const raw = JSON.stringify(payload);
    const bad = await api.post('/api/v1/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('x-mock-signature', 'invalid')
      .send(raw);
    assert.equal(bad.status, 401);
    assert.equal((await pool.query("SELECT count(*)::int n FROM market_payment_events WHERE signature_valid=false")).rows[0].n >= 1, true);

    const good = await api.post('/api/v1/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('x-mock-signature', mockWebhookSignature(Buffer.from(raw)))
      .send(raw);
    assert.equal(good.status, 200, JSON.stringify(good.body));
    assert.equal(good.body.processed, true);
    const duplicate = await api.post('/api/v1/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('x-mock-signature', mockWebhookSignature(Buffer.from(raw)))
      .send(raw);
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.body.processed, false);
    assert.equal((await pool.query('SELECT status FROM market_payments WHERE id=$1',[order.body.payment.id])).rows[0].status, 'captured');
  });

  await test('phase1 notifications, device registration, read receipts, and refund reversal', async () => {
    await send('post','/notifications/devices',customer.token,{
      provider:'expo', token:'ExponentPushToken[integration-device]', platform:'android',
    }).expect(201);
    await send('post','/notifications/devices',customer.token,{
      provider:'expo', token:'ExponentPushToken[integration-device]', platform:'android',
    }).expect(201);
    assert.equal((await pool.query('SELECT count(*)::int n FROM user_devices WHERE user_id=$1 AND token=$2',[customer.id,'ExponentPushToken[integration-device]'])).rows[0].n, 1);

    const notifications = (await send('get','/notifications?limit=20',customer.token).expect(200)).body.notifications;
    const notificationRows = (await pool.query('SELECT type, user_id, status FROM notifications ORDER BY created_at DESC LIMIT 20')).rows;
    assert.ok(notifications.some(n => n.type === 'payment.captured'), `expected payment.captured notification; api=${JSON.stringify(notifications.map(n => n.type))} db=${JSON.stringify(notificationRows)}`);
    const first = notifications.find(n => n.type === 'payment.captured');
    assert.ok(first?.id);
    await send('post','/notifications/'+first.id+'/read',customer.token,{}).expect(200);
    assert.ok((await pool.query('SELECT read_at FROM notifications WHERE id=$1',[first.id])).rows[0].read_at);
    await send('post','/notifications/'+first.id+'/read',provider.token,{}).expect(404);

    const captured = (await pool.query("SELECT id FROM market_payments WHERE status='captured' ORDER BY created_at DESC LIMIT 1")).rows[0];
    assert.ok(captured?.id);
    const refunded = await send('post','/payments/'+captured.id+'/refund',staff.token,{reason:'Integration refund'}).expect(200);
    assert.equal(refunded.body.payment.status, 'refunded');
    assert.equal((await pool.query('SELECT amount_paise FROM market_payout_credits WHERE payment_id=$1',[captured.id])).rows[0].amount_paise, 0);
  });

  await test('phase1 admin MFA enrollment gates step-up verification', async () => {
    const setup = await send('post','/auth/mfa/setup',staff.token,{}).expect(200);
    assert.ok(setup.body.secret && setup.body.otpauthUri);
    staff.mfaSecret = setup.body.secret;
    const encrypted = (await pool.query('SELECT mfa_secret_encrypted FROM users WHERE id=$1',[staff.id])).rows[0].mfa_secret_encrypted;
    assert.ok(encrypted && !encrypted.includes(setup.body.secret));

    const code = totpCode(setup.body.secret, currentTotpStep());
    await send('post','/auth/mfa/verify',staff.token,{code}).expect(200);
    await send('post','/auth/mfa/verify',staff.token,{code}).expect(401);

    const nextStep = currentTotpStep() + 1;
    const nextCode = totpCode(setup.body.secret, nextStep);
    staff.mfaLastStep = nextStep;
    const stepUp = await send('post','/auth/mfa/step-up',staff.token,{code:nextCode}).expect(200);
    assert.ok(stepUp.body.stepUpToken && stepUp.body.expiresIn > 0);
    const status = await send('get','/auth/mfa/status',staff.token).expect(200);
    assert.equal(status.body.enabled, true);
  });

  await test('market feed pagination and viewer scoping', async () => {
    const j1 = await send('post','/market/jobs',customer.token,{text:'Need two hours cleaning',area:'Indiranagar',category:'house_cleaning'}).expect(201);
    const j2 = await send('post','/market/jobs',customer.token,{text:'Need one milk packet',area:'Indiranagar',category:'quick_commerce'}).expect(201);
    const j3 = await send('post','/market/jobs',customer.token,{text:'Another cleaning job today',area:'Indiranagar',category:'house_cleaning'}).expect(201);
    const seen=[]; let cursor=null;
    for(let i=0;i<10;i++){
      const res = await send('get','/market?limit=1'+(cursor?'&cursor='+encodeURIComponent(cursor):''),customer.token).expect(200);
      assert.equal(res.body.feed.length,1);
      seen.push(res.body.feed[0].id);
      cursor=res.body.nextCursor;
      if(!cursor) break;
    }
    assert.equal(new Set(seen).size, seen.length);
    assert.deepEqual(seen.slice(0,3), [j3.body.id, j2.body.id, j1.body.id]);
    const workerFeed = (await send('get','/market',provider.token).expect(200)).body.feed;
    assert.ok(workerFeed.some(j=>j.id===j2.body.id));
    assert.ok(workerFeed.every(j=>j.category !== 'house_cleaning' || j.worker === provider.id || j.customer === provider.id));
    await send('get','/market?cursor=bad',customer.token).expect(400);
  });
  for (const u of [provider, otherProvider]) {
    const r = await send('post','/providers/onboard',u.token,{ display_name: u === provider ? 'Reliable Cleaner' : 'Second Cleaner', service_areas: ['Indiranagar'] });
    assert.equal(r.status,201,JSON.stringify(r.body)); u.profile = r.body.provider.id;
  }
  const newChat = async () => '/conversations/' + (await send('post','/conversations',customer.token,{}).expect(201)).body.conversation.id + '/messages';
  await test('private, ordered chat reload and concurrent idempotent approval',async()=>{
    const route=await newChat();
    const say=(content,extra={})=>send('post',route,customer.token,{content,...extra});
    await say('I need a cleaner for 2 hours').expect(201);
    await send('get',route,outsider.token).expect(404);
    await send('post',route,outsider.token,{content:'yes'}).expect(404);
    await send('post',route,provider.token,{content:'yes'}).expect(403);
    await say('Indiranagar').expect(201);
    const partial=(await say('Scope: two bedrooms').expect(201)).body.assistant.card;
    assert.equal(partial.type,'needs_details');
    assert.ok(partial.request_id);
    await send('post','/requests/'+partial.request_id+'/confirm',customer.token,{}).expect(400);
    await say('Address: 12 Test Street').expect(201);
    await say('Budget 1200').expect(201);
    const finalTurn=await say('2099-01-01 11:30');
    assert.equal(finalTurn.status,201,finalTurn.body.message);
    const draft=finalTurn.body.assistant;
    assert.equal(draft.card.type,'request_draft');
    assert.equal(draft.card.request_id,partial.request_id);
    assert.equal(draft.card.attributes.scheduled_for,'2099-01-01T11:30:00+05:30');
    await say('yes',{request_id:randomUUID()}).expect(409);
    const body={request_id:partial.request_id,draft_version:draft.card.draft_version,client_key:randomUUID()};
    const [a,b]=await Promise.all([say('yes',body).expect(201),say('yes',body).expect(201)]);
    assert.deepEqual(a.body,b.body);
    assert.equal(a.body.assistant.card.type,'request_sent');
    await say('cancel',body).expect(409);
    const history=(await send('get',route,customer.token).expect(200)).body.messages;
    assert.equal(history.length,14);
    assert.ok(history.every((m,i)=>m.role===(i%2?'assistant':'customer')));
    assert.deepEqual(history.at(-3).metadata,draft);
    assert.deepEqual(history.at(-1).metadata,a.body.assistant);
    assert.equal((await pool.query('SELECT FROM requests WHERE conversation_id=$1',[route.split('/')[2]])).rowCount,1);
  });
  await test('assistant failure rolls back messages, pending state and new draft',async()=>{
    const route=await newChat();
    await pool.query("ALTER TABLE messages ADD CONSTRAINT fail_fixture CHECK (role <> 'assistant') NOT VALID");
    await send('post',route,customer.token,{content:'2 hours house cleaning in Indiranagar'}).expect(500);
    await pool.query('ALTER TABLE messages DROP CONSTRAINT fail_fixture');
    assert.equal((await send('get',route,customer.token)).body.messages.length,0);
    const id=route.split('/')[2];
    assert.equal((await pool.query('SELECT FROM requests WHERE conversation_id=$1',[id])).rowCount,0);
    assert.deepEqual((await pool.query('SELECT workflow_context FROM conversations WHERE id=$1',[id])).rows[0].workflow_context,{});
  });
  await test('invalid service details rejected before confirmation', async()=>{
    for(const bad of [{address:'abc'},{budget_max:-1},{budget_max:true},{scheduled_for:'tomorrow'},{scheduled_for:'2001-01-01T10:00:00Z'},{scheduled_for:'2099-02-31T10:00:00Z'},{area:'Outside city'},{hours:13}]){
      await send('post','/requests',customer.token,{category_slug:'house_cleaning',attributes:bad}).expect(400);
    }
  });
  await test('incident and ticket are atomic',async()=>{
    const ticket={type:'incident',description:'Fixture incident'};
    await pool.query("ALTER TABLE incidents ADD CONSTRAINT test_fail CHECK (false) NOT VALID");
    await send('post','/support/tickets',customer.token,ticket).expect(500);
    await pool.query('ALTER TABLE incidents DROP CONSTRAINT test_fail');
    assert.equal((await pool.query('SELECT FROM support_tickets')).rowCount,0);
    await send('post','/support/tickets',customer.token,ticket).expect(201);
    assert.equal((await pool.query('SELECT FROM support_tickets t JOIN incidents i ON i.ticket_id=t.id')).rowCount,1);
    assert.deepEqual((await send('get','/support/tickets',outsider.token)).body.tickets,[]);
  });
  let sequence = 0;
  async function draft(overrides = {}) {
    const attrs = { scope:'Two bedrooms', area:'Indiranagar', address:'123 Test Street, Bengaluru', hours:2, budget_max:1200, scheduled_for: new Date(Date.now()+(++sequence)*86400000).toISOString(), ...overrides };
    const r = await send('post','/requests',customer.token,{ category_slug:'house_cleaning', attributes:attrs });
    assert.equal(r.status,201,JSON.stringify(r.body)); return r.body.request;
  }
  const confirm = r => send('post',`/requests/${r.id}/confirm`,customer.token,{});
  const offer = (r,u=provider) => send('post',`/requests/${r.id}/offers`,u.token,{price:800,message:'Supplies included'});
  const accept = (r,o,u=customer,body={confirmation:true}) => send('post',`/requests/${r.id}/offers/${o.id}/accept`,u.token,body);
  async function offered(overrides={}) { const r=await draft(overrides); const c=await confirm(r); assert.equal(c.status,200,JSON.stringify(c.body)); const o=await offer(r); assert.equal(o.status,201,JSON.stringify(o.body)); return [r,o.body.offer]; }
  // Staff MFA is enabled by the Phase 1 scenario above, so sensitive admin
  // routes now require a fresh single-use step-up grant per call.
  let lastStepUpStep = typeof staff.mfaLastStep === 'number' ? staff.mfaLastStep : -1;
  const mintAdminStepUp = async () => {
    assert.ok(staff.mfaSecret, 'staff MFA secret unavailable');
    for (let attempt = 0; attempt < 8; attempt++) {
      const current = currentTotpStep();
      const candidate = Math.max(current, lastStepUpStep + 1);
      if (candidate > current + 1) {
        // Sleep until the TOTP window catches up; do not spend rate-limit
        // budget on attempts that cannot be accepted yet.
        await new Promise(resolve => setTimeout(resolve, Math.max(250, (candidate - 1) * 30000 - Date.now() + 250)));
        continue;
      }
      const minted = await send('post','/auth/mfa/step-up',staff.token,{code: totpCode(staff.mfaSecret, candidate)});
      if (minted.status === 200) {
        lastStepUpStep = candidate;
        return minted.body.stepUpToken;
      }
      console.log(`step-up mint attempt failed status=${minted.status} candidate=${candidate} current=${current} body=${JSON.stringify(minted.body)}`);
      lastStepUpStep = Math.max(lastStepUpStep, candidate);
    }
    throw new Error('Could not mint admin step-up token');
  };
  await test('provider review requires admin and rolls back with its audit trail',async()=>{
    const route='/admin/providers/'+provider.profile+'/verify';
    await send('post',route,customer.token,{decision:'approved'}).expect(403);
    await pool.query("ALTER TABLE admin_audit_events ADD CONSTRAINT fail_review CHECK (false) NOT VALID");
    await send('post',route,staff.token,{decision:'approved'}).set('x-admin-step-up', await mintAdminStepUp()).expect(500);
    await pool.query('ALTER TABLE admin_audit_events DROP CONSTRAINT fail_review');
    assert.equal((await pool.query('SELECT verification_status FROM provider_profiles WHERE id=$1',[provider.profile])).rows[0].verification_status,'pending');
  });
  await test('unverified providers cannot offer and see no requests', async()=>{
    const r=await draft(); assert.equal((await confirm(r)).status,200);
    assert.equal((await offer(r)).status,403);
    assert.deepEqual((await send('get','/providers/inbox',provider.token)).body.requests,[]);
    for(const u of [provider,otherProvider]) {
      const verifiedProvider = await send('post',`/admin/providers/${u.profile}/verify`,staff.token,{decision:'approved'}).set('x-admin-step-up', await mintAdminStepUp());
      assert.equal(verifiedProvider.status,200,JSON.stringify(verifiedProvider.body));
    }
  });
  await test('drafts require customer approval and eligibility filters protect addresses', async()=>{
    const r=await draft(); assert.equal((await offer(r)).status,409);
    assert.equal((await confirm(r)).status,200);
    const inbox=(await send('get','/providers/inbox',provider.token)).body.requests;
    assert.ok(inbox.some(x=>x.id===r.id)); assert.ok(inbox.every(x=>!x.attributes.address && !x.customer_id));
    await pool.query("UPDATE provider_profiles SET service_areas = ARRAY['Whitefield'] WHERE id = $1",[otherProvider.profile]);
    assert.equal((await offer(r,otherProvider)).status,403);
    assert.deepEqual((await send('get','/providers/inbox',otherProvider.token)).body.requests,[]);
    await pool.query("UPDATE provider_profiles SET service_areas = ARRAY['Indiranagar'] WHERE id = $1",[otherProvider.profile]);
  });
  await test('complete booking, history, assigned provider fulfilment and completion', async()=>{
    const [r,o]=await offered();
    assert.equal((await accept(r,o,customer,{})).status,400);
    assert.equal((await accept(r,o,outsider)).status,403);
    assert.equal((await send('get',`/requests/${r.id}/offers`,outsider.token)).status,403);
    assert.equal((await send('get',`/requests/${r.id}/offers`,provider.token)).status,403);
    const a=await accept(r,o); assert.equal(a.status,201,JSON.stringify(a.body)); const order=a.body.order;
    assert.equal(order.provider_id,provider.profile); assert.notEqual(order.provider_id,provider.id);
    assert.ok((await send('get','/orders',provider.token)).body.orders.some(x=>x.id===order.id));
    assert.equal((await send('get',`/orders/${order.id}`,outsider.token)).status,403);
    assert.equal((await send('post',`/orders/${order.id}/status`,otherProvider.token,{status:'completed'})).status,403);
    assert.equal((await send('post',`/orders/${order.id}/status`,provider.token,{status:'completed'})).status,409);
    for(const status of ['in_progress','completed']) assert.equal((await send('post',`/orders/${order.id}/status`,provider.token,{status})).status,200);
    assert.equal((await send('get',`/requests/${r.id}`,customer.token)).body.request.status,'completed');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM order_events WHERE order_id=$1',[order.id])).rows[0].n,3);
  });
  await test('provider loses address access on completion and suspended provider cannot start',async()=>{
    const [r,o]=await offered();
    const order=(await accept(r,o)).body.order;
    const path='/orders/'+order.id;
    assert.ok((await send('get',path,provider.token)).body.order.attributes.address);
    await pool.query("UPDATE provider_profiles SET verification_status='suspended' WHERE id=$1",[provider.profile]);
    await send('post',path+'/status',provider.token,{status:'in_progress'}).expect(403);
    await pool.query("UPDATE provider_profiles SET verification_status='verified' WHERE id=$1",[provider.profile]);
    await send('post',path+'/status',provider.token,{status:'in_progress'}).expect(200);
    const done=await send('post',path+'/status',provider.token,{status:'completed'}).expect(200);
    assert.ok(!done.body.order.attributes.address);
    assert.ok(!(await send('get',path,provider.token)).body.order.attributes.address);
    assert.ok(!(await send('get','/orders',provider.token)).body.orders.find(x=>x.id===order.id).attributes.address);
    assert.ok((await send('get',path,customer.token)).body.order.attributes.address);
    assert.ok((await send('get','/admin/requests',staff.token)).body.requests.some(x=>x.order_id===order.id && x.order_status==='completed'));
  });
  await test('parallel acceptance of the same offer is idempotent', async()=>{
    const [r,o]=await offered(); const responses=await Promise.all([accept(r,o),accept(r,o)]);
    assert.deepEqual(responses.map(x=>x.status).sort(),[200,201]); assert.equal(responses[0].body.order.id,responses[1].body.order.id);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM orders WHERE request_id=$1',[r.id])).rows[0].n,1);
  });
  await test('competing offers produce exactly one booking',async()=>{
    const [r,o]=await offered(); const o2=(await offer(r,otherProvider)).body.offer;
    const result=await Promise.all([accept(r,o),accept(r,o2)]); assert.deepEqual(result.map(x=>x.status).sort(),[201,409]);
  });
  await test('provider cannot be double-booked across simultaneous requests',async()=>{
    const slot=new Date(Date.now()+100*86400000).toISOString(); const [r,o]=await offered({scheduled_for:slot}); const [r2,o2]=await offered({scheduled_for:slot});
    const result=await Promise.all([accept(r,o),accept(r2,o2)]); assert.deepEqual(result.map(x=>x.status).sort(),[201,409]);
  });
  await test('cancellation withdraws offers and prevents later acceptance',async()=>{
    const [r,o]=await offered(); assert.equal((await send('post',`/requests/${r.id}/cancel`,customer.token,{})).status,200);
    assert.equal((await accept(r,o)).status,409);
    assert.equal((await pool.query('SELECT status FROM request_offers WHERE id=$1',[o.id])).rows[0].status,'withdrawn');
  });
  await test('confirmed cancellation updates order and request together',async()=>{
    const [r,o]=await offered(); const order=(await accept(r,o)).body.order;
    assert.equal((await send('post',`/requests/${r.id}/cancel`,customer.token,{})).status,200);
    assert.equal((await send('get',`/orders/${order.id}`,customer.token)).body.order.status,'cancelled');
    assert.equal((await send('post',`/orders/${order.id}/status`,provider.token,{status:'in_progress'})).status,409);
  });
  await test('expired offers and suspended providers cannot be accepted',async()=>{
    const [r,o]=await offered(); await pool.query("UPDATE request_offers SET valid_until=now()-interval '1 minute' WHERE id=$1",[o.id]);
    assert.equal((await accept(r,o)).status,409);
    const [r2,o2]=await offered(); await pool.query("UPDATE provider_profiles SET verification_status='suspended' WHERE id=$1",[provider.profile]);
    assert.equal((await accept(r2,o2)).status,403);
    await pool.query("UPDATE provider_profiles SET verification_status='verified' WHERE id=$1",[provider.profile]);
  });
  await test('failure after order insertion rolls the entire transaction back',async()=>{
    const [r,o]=await offered();
    await pool.query("CREATE FUNCTION test_fail_event() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected failure'; END $$; CREATE TRIGGER test_fail_event BEFORE INSERT ON order_events FOR EACH ROW EXECUTE FUNCTION test_fail_event()");
    assert.equal((await accept(r,o)).status,500);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM orders WHERE request_id=$1',[r.id])).rows[0].n,0);
    assert.equal((await pool.query('SELECT status FROM request_offers WHERE id=$1',[o.id])).rows[0].status,'offered');
    assert.equal((await pool.query('SELECT status FROM requests WHERE id=$1',[r.id])).rows[0].status,'quoted');
    await pool.query('DROP TRIGGER test_fail_event ON order_events; DROP FUNCTION test_fail_event()');
  });
  await test('disabled accounts lose access with an existing token',async()=>{
    await pool.query('UPDATE users SET is_active=false WHERE id=$1',[outsider.id]);
    assert.equal((await send('get','/orders',outsider.token)).status,401);
    await pool.query('UPDATE users SET is_active=true WHERE id=$1',[outsider.id]);
  });
  await test('legacy booking writes cannot bypass the new workflow',async()=>{
    for(const route of ['/bookings','/bookings/provider/bookings/00000000-0000-4000-8000-000000000000/accept']) assert.equal((await send('post',route,provider.token,{})).status,410);
  });
  if (process.env.BROWSER_TEST === 'true') {
    const { runBrowserJourney } = await import('./test-browser.mjs');
    await test('two-browser customer and provider journey',async()=>{
      const candidate = await user('candidate','provider');
      await send('post','/providers/onboard',candidate.token,{display_name:'Review Fixture', service_areas:['Indiranagar']}).expect(201);
      await runBrowserJourney({ app, root, customer, provider, staff });
    });
  }
  console.log(`VERIFIED: ${count} real PostgreSQL integration scenarios passed.`);
} finally {
  if (browser) await browser.close();
  if (web) web.kill();
  if (httpServer) await new Promise(resolve=>httpServer.close(resolve));
  if (closeDatabase) await closeDatabase();
  if (pool) await pool.end();
  if (admin) { await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`); await admin.end(); }
  if (embedded) await embedded.stop();
}
