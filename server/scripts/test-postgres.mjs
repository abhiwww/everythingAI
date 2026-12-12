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
    embedded = new EmbeddedPostgres({ databaseDir: path.join(testDir, 'data'), user: 'postgres', password: 'local-test-only', port: 55439, persistent: true, postgresFlags: ['-h', '127.0.0.1'], onLog: () => {}, onError: () => {} });
    await embedded.initialise(); await embedded.start();
    baseUrl = 'postgresql://postgres:local-test-only@127.0.0.1:55439/postgres';
  }
  admin = new pg.Client({ connectionString: baseUrl }); await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);
  const url = new URL(baseUrl); url.pathname = `/${dbName}`;
  process.env.DATABASE_URL = url.toString();
  process.env.NODE_ENV = 'test'; process.env.DEMO_MODE = 'true'; process.env.LOG_LEVEL = 'silent';
  process.env.JWT_ACCESS_SECRET = 'integration-test-secret-with-more-than-32-characters';
  pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  await test('fresh migrations and repeatable integrity migration', async () => {
    for (const name of ['001_initial.sql','002_universal_platform.sql','003_booking_integrity.sql']) await pool.query(await readFile(path.join(root,'migrations',name),'utf8'));
    await pool.query(await readFile(path.join(root,'migrations/003_booking_integrity.sql'),'utf8'));
  });
  const { CATEGORIES } = require('../dist/domain/taxonomy.js');
  for (const c of CATEGORIES) await pool.query(`INSERT INTO categories (slug,name,vertical,fulfillment,pricing,compliance) VALUES ($1,$2,$3,$4,$5,$6)`, [c.slug,c.name,c.vertical,c.fulfillment,c.pricing,c.compliance]);
  const app = require('../dist/index.js').default;
  closeDatabase = require('../dist/db/index.js').closeDatabase;
  const api = supertest(app);
  const send = (method, route, token, body) => {
    const req = api[method](`/api/v1${route}`).set('Authorization', `Bearer ${token}`);
    return body === undefined ? req : req.send(body);
  };
  async function user(name, role) {
    const r = await api.post('/api/v1/auth/register').send({ email: `${name}@example.com`, password: 'TestPassword123!', role });
    assert.equal(r.status, 201, JSON.stringify(r.body)); return { ...r.body.user, token: r.body.token };
  }
  const customer = await user('customer','customer'); const outsider = await user('outsider','customer');
  const provider = await user('provider','provider'); const otherProvider = await user('provider2','provider');
  const staff = await user('staff','customer'); await pool.query("UPDATE users SET role = 'admin' WHERE id = $1", [staff.id]);
  for (const u of [provider, otherProvider]) {
    const r = await send('post','/providers/onboard',u.token,{ display_name: u === provider ? 'Reliable Cleaner' : 'Second Cleaner', service_areas: ['Indiranagar'] });
    assert.equal(r.status,201,JSON.stringify(r.body)); u.profile = r.body.provider.id;
  }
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
  await test('unverified providers cannot offer and see no requests', async()=>{
    const r=await draft(); assert.equal((await confirm(r)).status,200);
    assert.equal((await offer(r)).status,403);
    assert.deepEqual((await send('get','/providers/inbox',provider.token)).body.requests,[]);
    for(const u of [provider,otherProvider]) assert.equal((await send('post',`/admin/providers/${u.profile}/verify`,staff.token,{decision:'approved'})).status,200);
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
      await runBrowserJourney({ app, root, customer, provider, pool });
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
