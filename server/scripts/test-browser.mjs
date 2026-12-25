import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { mkdir } from 'node:fs/promises';

export async function runBrowserJourney({ app, root, customer, provider, staff }) {
  const server = await new Promise((resolve, reject) => {
    const listener = app.listen(4000, '127.0.0.1', () => resolve(listener)); listener.on('error', reject);
  });
  const web = spawn(process.execPath, ['node_modules/next/dist/bin/next','start','--hostname','127.0.0.1','--port','3107'], { cwd:path.join(root,'web'), env:{...process.env,NODE_ENV:'production',NEXT_TELEMETRY_DISABLED:'1'}, windowsHide:true, stdio:'pipe' });
  let log=''; web.stdout.on('data',x=>log+=x); web.stderr.on('data',x=>log+=x);
  let browser;
  try {
    let ready=false;
    for(let i=0;i<100;i++) { try { const r=await fetch('http://127.0.0.1:3107'); if(r.ok){ready=true;break;} } catch {} await new Promise(r=>setTimeout(r,200)); }
    assert.ok(ready,`Web server did not start: ${log}`);
    browser=await chromium.launch({headless:true});
    const customerContext=await browser.newContext({viewport:{width:390,height:844}});
    const providerContext=await browser.newContext({viewport:{width:1280,height:900}});
    const cp=await customerContext.newPage(); const pp=await providerContext.newPage();
    for(const page of [cp,pp]) { page.setDefaultTimeout(15000); page.setDefaultNavigationTimeout(15000); }
    const errors=[]; for(const page of [cp,pp]) page.on('pageerror',e=>errors.push(e.message));
    async function login(page,email,route) {
      await page.goto(`http://127.0.0.1:3107${route}`);
      await page.getByLabel('Email',{exact:true}).fill(email);
      await page.getByLabel('Password',{exact:true}).fill('TestPassword123!');
      await page.getByRole('button',{name:'Sign in',exact:true}).click();
    }
    const adminPage=await browser.newPage();
    adminPage.setDefaultTimeout(10000);
    await adminPage.goto('http://127.0.0.1:3107/admin');
    await adminPage.getByText('Admin access required.').waitFor();
    await login(adminPage,staff.email,'/chat');
    await adminPage.getByText('Open workspace').click();
    const candidate=adminPage.getByRole('row').filter({hasText:'Review Fixture'});
    await candidate.getByText('Review',{exact:true}).click();
    await candidate.getByLabel('Decision').selectOption('rejected');
    await candidate.getByLabel('Review reason').fill('Missing documentation');
    await candidate.getByRole('button',{name:'Save review'}).click();
    await candidate.getByText('rejected',{exact:true}).waitFor();
    await adminPage.reload();
    await candidate.getByText('rejected',{exact:true}).waitFor();
    await adminPage.getByText('provider_verify',{exact:true}).first().waitFor();
    console.log('BROWSER admin denial, review and audit');
    console.log('BROWSER customer login');
    await login(cp,customer.email,'/chat');
    await cp.getByLabel('Message',{exact:true}).fill('2 hours house cleaning in Indiranagar, browser verified clean');
    await cp.getByRole('button',{name:'Send message',exact:true}).click();
    console.log('BROWSER chat request sent');
    const reviewLink=cp.getByRole('link',{name:'Complete details, review offers and track this request'}).last();
    await cp.getByText('Home cleaning · Details needed',{exact:true}).last().waitFor();
    await cp.reload();
    await cp.getByText('Home cleaning · Details needed',{exact:true}).last().waitFor();
    await reviewLink.click();
    const card=cp.locator('article').filter({hasText:'browser verified clean'}).first();
    await card.getByText('Complete or edit details',{exact:true}).click();
    await card.getByLabel('Address',{exact:true}).fill('456 Browser Test Road, Indiranagar');
    const date=new Date(Date.now()+200*86400000).toISOString().slice(0,16);
    await card.getByLabel('Service date and time',{exact:true}).fill(date);
    await card.getByLabel('Budget (INR)',{exact:true}).fill('1200');
    await card.getByRole('button',{name:'Save details',exact:true}).click();
    await cp.getByText('Details saved. Review and send to providers.',{exact:true}).waitFor();
    await card.getByRole('button',{name:'Send to providers',exact:true}).click();
    await cp.getByText('Request sent. Waiting for provider offers.',{exact:true}).waitFor();
    console.log('BROWSER provider login');
    await login(pp,provider.email,'/providers/requests');
    const providerCard=pp.locator('article').filter({hasText:'browser verified clean'}).first();
    await providerCard.getByLabel('Total offer (INR)',{exact:true}).fill('900');
    await providerCard.getByLabel('Offer details',{exact:true}).fill('All cleaning supplies included');
    await providerCard.getByRole('button',{name:'Send offer',exact:true}).click();
    await pp.getByText('Offer sent. Awaiting customer acceptance.',{exact:true}).waitFor();
    console.log('BROWSER offer sent');
    await cp.getByRole('button',{name:'Refresh',exact:true}).click();
    await card.getByRole('button',{name:'Review offer',exact:true}).click();
    const confirm=card.getByRole('button',{name:'Confirm booking',exact:true});
    assert.equal(await confirm.isDisabled(),true,'Explicit approval is required');
    await card.getByRole('checkbox').check(); await confirm.click();
    await cp.getByText('Booking confirmed.',{exact:true}).waitFor();
    await cp.reload();
    const customerBooking=cp.getByTestId('booking').filter({hasText:'browser verified clean'});
    await customerBooking.getByText('confirmed',{exact:true}).waitFor();
    await pp.getByRole('button',{name:'Refresh',exact:true}).click();
    const providerBooking=pp.getByTestId('booking').filter({hasText:'browser verified clean'});
    await providerBooking.getByRole('button',{name:'Start service',exact:true}).click();
    await providerBooking.getByRole('button',{name:'Mark completed',exact:true}).click();
    await cp.getByRole('button',{name:'Refresh',exact:true}).click();
    await customerBooking.getByText('completed',{exact:true}).waitFor();
    assert.deepEqual(errors,[],'No browser runtime errors');
    assert.ok(await cp.evaluate(()=>document.documentElement.scrollWidth <= window.innerWidth),'Customer page must fit mobile viewport');
    const artifacts=path.join(root,'work','browser-artifacts'); await mkdir(artifacts,{recursive:true});
    await customerBooking.screenshot({path:path.join(artifacts,'customer-completed.png')});
    await providerBooking.screenshot({path:path.join(artifacts,'provider-completed.png')});
    await cp.goto('http://127.0.0.1:3107/chat');
    await cp.getByLabel('Message',{exact:true}).fill('House cleaning; scope: 2BHK; 2 hours in Indiranagar; address: 42 Test Road; budget 1500; 2099-04-01 11:00');
    await cp.getByRole('button',{name:'Send message',exact:true}).click();
    const requestOffers=cp.getByRole('button',{name:'Request offers',exact:true});
    await requestOffers.waitFor();
    await cp.reload();
    await requestOffers.waitFor();
    await cp.screenshot({path:path.join(artifacts,'draft-reload.png')});
    await requestOffers.click();
    await cp.getByText('Home cleaning · Waiting for offers',{exact:true}).last().waitFor();
    await cp.reload();
    await cp.getByText('Home cleaning · Waiting for offers',{exact:true}).last().waitFor();
    assert.equal(await requestOffers.count(),0);
    assert.deepEqual(errors,[]);
  } finally {
    if(browser) await browser.close();
    web.kill();
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
  }
}
