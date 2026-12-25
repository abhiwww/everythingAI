import request from 'supertest';
import app from '../src/index';
import { interpret } from '../src/modules/market/intent';

test('keeps quantities, trips and hourly work in context', async () => {
  expect(await interpret('I need snacks 3 juice and 3 chips\n2 juice bottles instead')).toMatchObject({
    id: 'quick_commerce',
    highlights: '2 × juice · 3 × chips',
  });
  expect(
    await interpret('I need a driver\n3-4 days Bangalore Kochi Mysore, Hebbal Kempapura in my own car'),
  ).toMatchObject({ id: 'driver_hire', area: 'Hebbal Kempapura' });
  expect(
    await interpret('i need a house works for 3 hrs i will pay them only rs500 for 3 hrs'),
  ).toMatchObject({ id: 'house_cleaning', budget: 500 });
});

test('nearby verified workers see a request, only one wins and can send updates', async () => {
  const root = '/api/v1/market';
  const options = (await request(app).get(root + '/options')).body;
  expect(options.radiusKm).toBe(150);
  expect(options.radii.quick_commerce).toBe(10);
  expect(options.radii.house_cleaning).toBe(20);

  async function account(name: string) {
    const auth = await request(app)
      .post('/api/v1/auth/register')
      .send({ email: `${name}@example.com`, password: 'market-test' })
      .expect(201);
    const header = { Authorization: `Bearer ${auth.body.token}` };
    return {
      photos: (id: string) =>
        request(app)
          .get(root + '/photos/' + id)
          .set(header),
      post: (path: string, body = {}) =>
        request(app)
          .post(root + path)
          .set(header)
          .send(body),
      board: async (query = '') => (await request(app).get(root + query).set(header).expect(200)).body,
      feed: async () => (await request(app).get(root).set(header).expect(200)).body.feed,
    };
  }

  const customer = await account('asker');
  const nearby = await account('nearby');
  const farCity = await account('far-city');
  const farState = await account('far-state');
  for (const w of [nearby, farCity, farState]) {
    await w
      .post('/apply', {
        area: w === nearby ? 'Indiranagar' : w === farCity ? 'Mysuru' : 'Kolar',
        name: 'Local store',
        skills: ['quick_commerce'],
      })
      .expect(200);
  }

  const draft = { text: '2 juice bottles', area: 'Indiranagar', category: 'quick_commerce' };
  await customer.post('/jobs', { ...draft, text: 'buy guns' }).expect(422);
  const order = {
    ...draft,
    requestId: '186d95cd-3796-4818-b911-c721c53b97c8',
    list: ['2 juice bottles'],
    photo: 'data:image/jpeg;base64,/9j/2Q==',
  };
  const job = await customer.post('/jobs', order).expect(201);
  await customer.post('/jobs', order).expect(201);
  expect(await customer.feed()).toHaveLength(1);
  await nearby.post('/jobs', order).expect(409);

  const path = '/jobs/' + job.body.id;
  expect(await farCity.feed()).toHaveLength(0);
  expect(await farState.feed()).toHaveLength(0);
  await farCity.post(path, { type: 'accept' }).expect(409);
  for (const w of [nearby, farCity, farState]) await w.post('/simulate').expect(200);
  expect(await farCity.feed()).toHaveLength(0);
  await farState.post(path, { type: 'accept' }).expect(409);
  expect((await customer.feed())[0].reached).toBe(1);
  expect((await nearby.feed())[0].km).toBeLessThan(15);
  expect((await nearby.feed())[0].photo).toBeUndefined();
  await nearby.photos(job.body.id).expect(404);
  await nearby.post(path, { type: 'accept' }).expect(200);
  expect((await nearby.photos(job.body.id)).body.photo).toBe(order.photo);

  await nearby.post(path, { type: 'substitute', index: 0, label: '2 mango juices' }).expect(200);
  await farCity.post(path, { type: 'approve', index: 0, label: '2 mango juices' }).expect(409);
  await nearby.post(path, { type: 'done' }).expect(409);
  await customer.post(path, { type: 'approve', index: 0, label: '2 mango juices' }).expect(200);
  await nearby.post(path, { type: 'check', index: 0, checked: true }).expect(200);
  expect((await customer.feed())[0].tasks[0]).toMatchObject({ label: '2 mango juices', checked: true });
  await nearby.post(path, { type: 'quote', amount: 200 }).expect(200);
  const revision = (await customer.feed())[0].offer.revision;
  await nearby.post(path, { type: 'agree', revision }).expect(409);
  await customer.post(path, { type: 'quote', amount: 150 }).expect(200);
  await nearby.post(path, { type: 'agree', revision }).expect(409);
  await nearby.post(path, { type: 'agree', revision: (await nearby.feed())[0].offer.revision }).expect(200);
  await farState.post(path, { type: 'accept' }).expect(409);
  await farState.post(path, { type: 'travel' }).expect(409);
  await nearby.post(path, { type: 'travel' }).expect(200);
  expect((await customer.feed())[0].state).toBe('travelling');
  await customer.post(path, { type: 'message', message: 'Meet by the gate' }).expect(200);
  expect((await nearby.feed())[0].messages[0].text).toBe('Meet by the gate');
  await nearby.post(path, { type: 'done' }).expect(200);
  await nearby.post(path, { type: 'rate', stars: 5 }).expect(409);
  await customer.post(path, { type: 'rate', stars: 5 }).expect(200);
  await customer.post(path, { type: 'rate', stars: 1 }).expect(409);
  await customer.post(path, { type: 'pay' }).expect(200);
  expect((await nearby.feed())[0].paid).toEqual({ gross: 150, fee: 15, net: 135 });
  expect((await nearby.photos(job.body.id)).body.photo).toBeUndefined();

  // Live GPS matching and job-scoped location sharing.
  const pin = { lat: 12.97, lng: 77.64 };
  const gpsJob = await customer.post('/jobs', { ...draft, pin }).expect(201);
  const jobId = gpsJob.body.id;
  const gpsPath = '/jobs/' + jobId;
  const remote = { lat: 16, lng: 77.64 };
  await nearby.post('/gps', { fix: remote }).expect(200);
  expect((await nearby.feed()).some((j: { id: string }) => j.id === jobId)).toBe(false);
  await nearby.post('/gps', { fix: pin }).expect(200);
  const nearbyFeed = await nearby.feed();
  expect(nearbyFeed[0].id).toBe(jobId);
  expect(nearbyFeed[0].km).toBe(0);
  expect(nearbyFeed[0].pin).toBeUndefined();
  await nearby.post('/gps', { jobId, fix: pin }).expect(403);
  await nearby.post(gpsPath, { type: 'accept' }).expect(200);
  expect((await customer.feed())[0].partnerGps).toBeUndefined();
  await nearby.post('/gps', { jobId, fix: pin }).expect(200);
  await farState.post('/gps', { jobId, fix: pin }).expect(403);
  expect((await customer.feed())[0].partnerGps).toMatchObject(pin);
  await nearby.post('/gps', { jobId, fix: null }).expect(200);
  expect((await customer.feed())[0].partnerGps).toBeUndefined();
  await nearby.post('/gps', { jobId, fix: pin }).expect(200);
  await customer.post(gpsPath, { type: 'done' }).expect(200);
  expect((await customer.feed())[0].partnerGps).toBeUndefined();
  expect((await nearby.feed())[0].state).toBe('done');
  await nearby.post('/gps', { jobId, fix: pin }).expect(403);

  // Batches validate atomically and the feed paginates by cursor.
  const other = { ...draft, text: 'Find a driver', category: 'driver_hire' };
  await customer.post('/jobs', { requests: [draft, { ...other, text: 'buy guns' }] }).expect(422);
  expect(await customer.feed()).toHaveLength(2);
  const batch = await customer.post('/jobs', { requests: [draft, other] }).expect(201);
  expect(batch.body.ids).toHaveLength(2);
  const all = await customer.feed();
  expect(all).toHaveLength(4);
  expect((await nearby.feed()).some((j: { id: string }) => j.id === batch.body.ids[1])).toBe(false);

  const seen: string[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 10; page++) {
    const board = await customer.board(`?limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    expect(board.feed).toHaveLength(1);
    seen.push(board.feed[0].id);
    cursor = board.nextCursor;
    if (!cursor) break;
  }
  expect(seen).toHaveLength(4);
  expect(new Set(seen).size).toBe(4);
  expect(seen[0]).toBe(batch.body.ids[1]);
  await customer.board('?cursor=not-a-cursor').catch(() => undefined);
});
