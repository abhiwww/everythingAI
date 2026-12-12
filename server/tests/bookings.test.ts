/** Legacy mutation coverage is replaced by real PostgreSQL workflow scenarios
 * in scripts/test-postgres.mjs, including authorization, concurrency and rollback. */
import request from 'supertest';
import app from '../src/index';
describe('Legacy booking containment', () => {
  it.each(['/bookings', '/bookings/provider/bookings/00000000-0000-4000-8000-000000000000/accept', '/bookings/provider/bookings/00000000-0000-4000-8000-000000000000/decline', '/bookings/00000000-0000-4000-8000-000000000000/cancel-request'])('rejects writes to %s', async path => {
    const res=await request(app).post('/api/v1'+path).send({confirmation:true});
    expect(res.status).toBe(410);
    expect(res.body.message).toContain('provider offers');
  });
  it('retains authenticated read access to legacy history', async()=>{
    expect((await request(app).get('/api/v1/bookings')).status).toBe(401);
  });
});
