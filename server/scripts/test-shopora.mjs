import { chromium, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';

const origin = process.env.SHOPORA_TEST_URL || 'http://localhost:3011';
const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'msedge' });
const click = (page, name) => page.getByRole('button', { name, exact: true }).click();
async function account(worker = false) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(12000);
  const api = origin + '/api/v1';
  const options = await page.request.get(api + '/market/options');
  expect((await options.json()).local).toBe(true);
  const auth = await page.request.post(api + '/auth/register', {
    data: { email: `${randomUUID()}@example.com`, password: 'market-test' },
  });
  expect(auth.status()).toBe(201);
  const { token } = await auth.json();
  if (worker) {
    const profile = { area: 'Indiranagar', name: 'Market store', skills: ['quick_commerce'] };
    for (const [route, data] of [['apply', profile], ['simulate', {}]]) {
      const res = await page.request.post(`${api}/market/${route}`, {
        headers: { Authorization: `Bearer ${token}` }, data,
      });
      expect(res.ok()).toBe(true);
    }
  }
  await page.addInitScript(t => localStorage.setItem('everyday_ai_token', t), token);
  await page.goto(origin, { waitUntil: 'networkidle' });
  return page;
}
try {
  const customer = await account();
  const worker = await account(true);
  const unique = randomUUID().slice(0, 8);
  await customer.getByLabel('What do you need?').fill(`2 juice bottles for ${unique}; Hire a driver`);
  await click(customer, 'Split into 2 separate requests');
  await click(customer, 'Send 2 requests');
  await customer.getByText('Hire a driver', { exact: true }).waitFor();
  await click(worker, /Find work/);
  const card = worker.locator('article').filter({ hasText: unique });
  await click(card, 'Accept job');
  await card.getByPlaceholder(/Total price/).fill('120');
  await click(card, 'Offer price');
  await click(customer, 'Agree');
  await click(card, 'Suggest change');
  await card.getByPlaceholder(/Replace/).fill('3 mango juices');
  await click(card, 'Suggest');
  await click(customer, 'approve');
  const checkbox = { name: '3 mango juices' };
  await card.getByRole('checkbox', checkbox).check();
  await expect(customer.getByRole('checkbox', checkbox)).toBeChecked({ timeout: 10000 });
  await click(customer, 'Mark complete');
  await click(customer, /Simulate payment/);
  await expect(customer.getByText(/Demo receipt/)).toContainText('₹108 partner payout');
  expect(await customer.evaluate(() => document.body.scrollWidth)).toBeLessThanOrEqual(390);
  console.log('ShoporA: split jobs, negotiation, substitution, shared basket and demo receipt passed.');
} finally {
  await browser.close();
}
