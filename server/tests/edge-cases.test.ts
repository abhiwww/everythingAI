import { transaction } from '../src/db/transaction';
import { canOrderTransition } from '../src/domain/request-flow';
import { rateLimit } from '../src/middleware/rate-limit';
describe('Booking boundary safeguards',()=>{
  it('refuses to fake database transactions in demo mode',async()=>{
    const work=jest.fn();
    await expect(transaction(work)).rejects.toMatchObject({statusCode:503});
    expect(work).not.toHaveBeenCalled();
  });
  it('cannot complete a booking before work starts',()=>{
    expect(canOrderTransition('confirmed','completed')).toBe(false);
    expect(canOrderTransition('in_progress','completed')).toBe(true);
    expect(canOrderTransition('cancelled','in_progress')).toBe(false);
  });
  it('rate limits by IP even when request IDs change', async () => {
    const limit = rateLimit({ max: 1 });
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn(), setHeader: jest.fn() };
    const next = jest.fn();
    await limit({ ip: 'test-ip', requestId: 'one' } as any, res, next);
    await limit({ ip: 'test-ip', requestId: 'two' } as any, res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(429);
  });
});
