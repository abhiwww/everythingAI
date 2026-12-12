'use client';
import { FormEvent, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { api, setToken } from '@/app/lib/api';
import { SignIn } from '@/app/signin';

type Row = { id: string; status: string; attributes: Record<string, string | number>; price?: string; total?: string; provider_name?: string; valid_until?: string; offer_status?: string; message?: string };
async function call(path: string, body?: unknown) {
  const r = await fetch(`/api/v1${path}`, { method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${localStorage.getItem('everyday_ai_token') || ''}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const data = await r.json();
  if (!r.ok) throw new Error(data.message || 'Request failed. Please retry.');
  return data;
}
const areas = ['Indiranagar', 'Koramangala', 'HSR Layout', 'Whitefield'];
function Area() { return <label>Area<select className="input" name="area">{areas.map(a => <option key={a}>{a}</option>)}</select></label>; }
export function BookingWorkspace({ provider = false }: { provider?: boolean }) {
  const [user, setUser] = useState<{ email: string; role: string } | null>(null);
  const [ready, setReady] = useState(false);
  const [rows, setRows] = useState<Row[]>([]);
  const [orders, setOrders] = useState<Row[]>([]);
  const [offers, setOffers] = useState<Record<string, Row[]>>({});
  const [profile, setProfile] = useState<{ verification_status: string } | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [demo, setDemo] = useState(true);
  const [selected, setSelected] = useState<string | null>(null);
  const [approved, setApproved] = useState(false);
  const refresh = useCallback(async () => {
    const [requests, bookings] = await Promise.all([call(provider ? '/providers/inbox' : '/requests'), call('/orders')]);
    setRows(requests.requests); setOrders(bookings.orders);
    if (!provider) {
      const entries = await Promise.all(requests.requests.filter((r: Row) => r.status === 'quoted').map(async (r: Row) => [r.id, (await call(`/requests/${r.id}/offers`)).offers]));
      setOffers(Object.fromEntries(entries));
    } else {
      const r = await api.providers.me();
      if (r.status === 404) setProfile(null);
      else if (r.ok) setProfile((await r.json()).provider);
      else throw new Error('Could not load provider profile');
    }
  }, [provider]);
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const r = await api.auth.me(); if (!r.ok) return;
        const data = await r.json(); if (!active) return; setUser(data.user);
        const health = await fetch('/api/health').then(r => r.json()).catch(() => ({ demo_mode: true }));
        setDemo(health.demo_mode !== false);
        if (data.user.role === (provider ? 'provider' : 'customer')) await refresh();
      } catch (e) { if (active) setError((e as Error).message); }
      finally { if (active) setReady(true); }
    })();
    return () => { active = false; };
  }, [provider, refresh]);
  async function action(fn: () => Promise<unknown>, message: string) {
    setBusy(true); setError(''); setNotice('');
    try { await fn(); setSelected(null); setApproved(false); await refresh(); setNotice(message); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); const f = new FormData(e.currentTarget);
    void action(() => call('/requests', { category_slug: 'house_cleaning', city: 'Bengaluru', attributes: {
      scope: f.get('scope'), area: f.get('area'), address: f.get('address'), hours: Number(f.get('hours')),
      budget_max: Number(f.get('budget')), scheduled_for: new Date(String(f.get('date'))).toISOString(),
    } }), 'Draft created. Review it below before sending to providers.');
  }
  if (!ready) return <main className="p-8" role="status">Loading bookings…</main>;
  if (!user) return <SignIn onLogin={token => { setToken(token); localStorage.setItem('everyday_ai_token', token); window.location.reload(); }} />;
  if (user.role !== (provider ? 'provider' : 'customer')) return <main className="p-8">This page is for {provider ? 'providers' : 'customers'}. <Link href={user.role === 'provider' ? '/providers/requests' : '/bookings'}>Open your workspace</Link></main>;
  return <main className="mx-auto max-w-5xl space-y-6 p-4 sm:p-8">
    <header className="flex flex-wrap items-center justify-between gap-3"><div><Link href="/" className="text-sm underline">Back to chat</Link><h1 className="text-2xl font-bold">{provider ? 'Provider workspace' : 'My bookings'}</h1><p>{user.email}</p></div>
      <button className="btn-secondary" disabled={busy} onClick={() => action(refresh, 'Updated.')}>Refresh</button>
      <button className="btn-secondary" onClick={() => { localStorage.removeItem('everyday_ai_token'); setToken(null); setUser(null); }}>Sign out</button></header>
    {demo && <p className="rounded-lg bg-amber-100 p-3">Demo environment — test bookings only. No payments are collected.</p>}
    <p>Home cleaning in Bengaluru. A provider sends an offer; the customer reviews and accepts it to confirm. Cancel before work starts; contact support afterwards. No payment is taken here.</p>
    {error && <p role="alert" className="rounded-lg bg-rose-100 p-3">{error}</p>}
    {notice && <p role="status" className="rounded-lg bg-emerald-100 p-3">{notice}</p>}
    {!provider && <form onSubmit={create} className="card grid gap-3 p-5 sm:grid-cols-2">
      <h2 className="text-lg font-semibold sm:col-span-2">Request home cleaning</h2>
      <label>What needs cleaning?<input className="input" name="scope" required maxLength={500} /></label><Area />
      <label className="sm:col-span-2">Service address<input className="input" name="address" required minLength={5} maxLength={500} /></label>
      <label>Date and time (your local time)<input className="input" type="datetime-local" name="date" required /></label>
      <label>Hours<input className="input" type="number" name="hours" min="0.5" max="12" step="0.5" defaultValue="2" required /></label>
      <label>Maximum budget (INR)<input className="input" type="number" name="budget" min="1" max="10000000" required /></label>
      <button className="btn-primary self-end" disabled={busy}>Create draft</button></form>}
    {provider && !profile && <form className="card space-y-3 p-5" onSubmit={e => {
      e.preventDefault(); const f = new FormData(e.currentTarget);
      void action(() => call('/providers/onboard', { display_name: f.get('name'), service_areas: [f.get('area')] }), 'Submitted for admin verification.');
    }}><h2 className="text-lg font-semibold">Create your cleaning provider profile</h2>
      <label>Business or display name<input className="input" name="name" minLength={2} maxLength={100} required /></label><Area />
      <button className="btn-primary" disabled={busy}>Submit profile for verification</button></form>}
    {provider && profile && <p role="status">Provider verification: <strong>{profile.verification_status}</strong>. Only verified providers receive matching requests.</p>}
    <section className="space-y-3"><h2 className="text-lg font-semibold">{provider ? 'Matching requests' : 'Your requests'}</h2>
      {rows.length === 0 && <p>No requests available. Refresh to check again.</p>}
      {rows.map(r => <article className="card space-y-3 p-5" key={r.id}>
        <h3 className="font-semibold">{String(r.attributes.scope || 'Home cleaning')} · {String(r.attributes.area)}</h3>
        <p>{r.status.replaceAll('_', ' ')} · {String(r.attributes.hours)} hours · Budget ₹{String(r.attributes.budget_max || 'not specified')}</p>
        {r.attributes.scheduled_for && <p>{new Date(String(r.attributes.scheduled_for)).toLocaleString()}</p>}
        {!provider && <p>{String(r.attributes.address || 'Create a new request with an address before booking.')}</p>}
        {!provider && ['awaiting_confirmation', 'collecting_details'].includes(r.status) && <details className="rounded-lg border p-3"><summary>Complete or edit details</summary><form className="mt-3 grid gap-3 sm:grid-cols-2" onSubmit={e => {
          e.preventDefault(); const f = new FormData(e.currentTarget);
          void action(() => call(`/requests/${r.id}/details`, { attributes: { scope: f.get('scope'), area: f.get('area'), address: f.get('address'), hours: Number(f.get('hours')), budget_max: Number(f.get('budget')), scheduled_for: new Date(String(f.get('date'))).toISOString() } }), 'Details saved. Review and send to providers.');
        }}>
          <label>Cleaning scope<input className="input" name="scope" defaultValue={String(r.attributes.scope || '')} required /></label><Area />
          <label>Address<input className="input" name="address" defaultValue={String(r.attributes.address || '')} minLength={5} required /></label>
          <label>Service date and time<input className="input" type="datetime-local" name="date" required /></label>
          <label>Service hours<input className="input" type="number" name="hours" min="0.5" max="12" step="0.5" defaultValue={Number(r.attributes.hours || 2)} required /></label>
          <label>Budget (INR)<input className="input" type="number" name="budget" min="1" max="10000000" defaultValue={Number(r.attributes.budget_max || 1000)} required /></label>
          <button className="btn-secondary" disabled={busy}>Save details</button>
        </form></details>}
        {!provider && ['awaiting_confirmation', 'collecting_details'].includes(r.status) && <button disabled={busy} className="btn-primary" onClick={() => action(() => call(`/requests/${r.id}/confirm`, {}), 'Request sent. Waiting for provider offers.')}>Send to providers</button>}
        {!provider && ['awaiting_confirmation', 'collecting_details', 'matching', 'quoted', 'confirmed'].includes(r.status) && <button disabled={busy} className="btn-secondary ml-2" onClick={() => action(() => call(`/requests/${r.id}/cancel`, {}), 'Request cancelled.')}>Cancel request</button>}
        {provider && (r.offer_status ? <p>Your offer: {r.offer_status}</p> : <form className="flex flex-wrap items-end gap-3" onSubmit={e => {
          e.preventDefault(); const f = new FormData(e.currentTarget);
          void action(() => call(`/requests/${r.id}/offers`, { price: Number(f.get('price')), message: f.get('message') }), 'Offer sent. Awaiting customer acceptance.');
        }}><label>Total offer (INR)<input className="input" type="number" name="price" min="1" max={Number(r.attributes.budget_max)} required /></label>
          <label>Offer details<input className="input" name="message" maxLength={1000} /></label><button className="btn-primary" disabled={busy}>Send offer</button></form>)}
        {(offers[r.id] || []).map(o => <div key={o.id} className="rounded-lg border p-3">
          <p className="font-semibold">{o.provider_name} · ₹{o.price} total</p><p>{o.message}</p><p>Offer {o.status} · expires {new Date(o.valid_until!).toLocaleString()}</p>
          {o.status === 'offered' && (selected !== o.id ? <button className="btn-secondary" onClick={() => { setSelected(o.id); setApproved(false); }}>Review offer</button> : <div className="space-y-3">
            <p>Book {o.provider_name} for ₹{o.price} at {String(r.attributes.address)} on {new Date(String(r.attributes.scheduled_for)).toLocaleString()} for {String(r.attributes.hours)} hours.</p>
            <label className="flex gap-2"><input type="checkbox" checked={approved} onChange={e => setApproved(e.target.checked)} />I approve this provider, price, time and address.</label>
            <button className="btn-primary" disabled={busy || !approved} onClick={() => action(() => call(`/requests/${r.id}/offers/${o.id}/accept`, { confirmation: true }), 'Booking confirmed.')}>Confirm booking</button>
          </div>)}</div>)}
      </article>)}</section>
    <section className="space-y-3"><h2 className="text-lg font-semibold">Booking history</h2>{orders.length === 0 && <p>No confirmed bookings yet.</p>}
      {orders.map(o => <article key={o.id} className="card space-y-2 p-5" data-testid="booking"><h3 className="font-semibold">{o.provider_name} · ₹{o.total}</h3><p>Booking status: <strong>{o.status.replaceAll('_', ' ')}</strong></p>
        <Link href={`/support?order=${o.id}`} className="block underline">Get help with this booking</Link>
        <p>{String(o.attributes.scope)} · {String(o.attributes.address)}</p><p>{new Date(String(o.attributes.scheduled_for)).toLocaleString()} · {String(o.attributes.hours)} hours</p>
        {provider && ['confirmed', 'preparing', 'in_progress'].includes(o.status) && <button className="btn-primary" disabled={busy} onClick={() => action(() => call(`/orders/${o.id}/status`, { status: o.status === 'in_progress' ? 'completed' : 'in_progress' }), 'Booking status updated.')}>{o.status === 'in_progress' ? 'Mark completed' : 'Start service'}</button>}
        {provider && ['confirmed', 'preparing'].includes(o.status) && <button className="btn-secondary ml-2" disabled={busy} onClick={() => action(() => call(`/orders/${o.id}/status`, { status: 'cancelled', reason: 'Provider unavailable' }), 'Booking cancelled.')}>Decline booking</button>}
      </article>)}</section>
  </main>;
}
