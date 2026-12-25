import request from 'supertest';
import app from '../src/index.js';
import { randomUUID } from 'node:crypto';

async function register() {
  const r = await request(app).post('/api/v1/auth/register')
    .send({ email: randomUUID() + '@example.com', role: 'customer', password: 'Fixture123!' }).expect(201);
  return 'Bearer ' + r.body.token;
}

it('restricts both sides of chat to the owner and retains complete ordered turns', async () => {
  const [owner, other] = await Promise.all([register(), register()]);
  const conv = await request(app).post('/api/v1/conversations').set('Authorization', owner).send({}).expect(201);
  const path = '/api/v1/conversations/' + conv.body.conversation.id + '/messages';
  const send = (content: string) => request(app).post(path).set('Authorization', owner).send({content}).expect(201);
  const first = await send('I need a cleaner');
  await request(app).get(path).set('Authorization', other).expect(404);
  await request(app).post(path).set('Authorization', other).send({content:'yes'}).expect(404);
  const second = await send('Indiranagar');
  expect(second.body.assistant.card.attributes.area).toBe('Indiranagar');
  const history = (await request(app).get(path).set('Authorization', owner).expect(200)).body.messages;
  expect(history.map((m:any) => m.role)).toEqual(['customer','assistant','customer','assistant']);
  expect(history[1].metadata).toEqual(first.body.assistant);
  expect(history[3].metadata).toEqual(second.body.assistant);
  expect((await send('I need a plumber instead')).body.assistant.card.category.slug).toBe('plumbing');
});
