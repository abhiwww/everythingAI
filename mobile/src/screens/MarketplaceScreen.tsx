import { useCallback, useEffect, useState } from 'react';
import { Alert, Button, ScrollView, Text, TextInput, View } from 'react-native';
import { API_BASE, getToken } from '../api';
import { useAuth } from '../context/AuthContext';

async function call(path: string, body?: unknown) {
  const r = await fetch(`${API_BASE}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken()}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const data = await r.json(); if (!r.ok) throw new Error(data.message || 'Request failed'); return data;
}
function Field({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return <View style={{ marginVertical: 5 }}><Text>{label}</Text><TextInput accessibilityLabel={label} value={value} onChangeText={onChange} style={{ borderWidth: 1, borderColor: '#64748b', padding: 10, borderRadius: 6, color: '#0f172a' }} /></View>;
}
function OfferForm({ row, busy, submit }: { row: any; busy: boolean; submit: (price: number) => void }) {
  const [price, setPrice] = useState('');
  return <View><Field label="Total offer in INR" value={price} onChange={setPrice} /><Button title="Send offer" disabled={busy || !Number.isFinite(Number(price)) || Number(price) <= 0 || Number(price) > Number(row.attributes.budget_max)} onPress={() => submit(Number(price))} /></View>;
}
export default function MarketplaceScreen() {
  const { user, signOut } = useAuth(); const provider = user?.role === 'provider';
  const [requests, setRequests] = useState<any[]>([]); const [orders, setOrders] = useState<any[]>([]);
  const [offers, setOffers] = useState<Record<string, any[]>>({});
  const [profile, setProfile] = useState<any>(null);
  const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [notice, setNotice] = useState('');
  const [scope, setScope] = useState(''); const [address, setAddress] = useState(''); const [area, setArea] = useState('Indiranagar');
  const [hours, setHours] = useState('2'); const [budget, setBudget] = useState('1000'); const [date, setDate] = useState(''); const [time, setTime] = useState('09:00');
  const [name, setName] = useState('');
  const refresh = useCallback(async () => {
    const [r,o] = await Promise.all([call(provider ? '/providers/inbox' : '/requests'),call('/orders')]);
    setRequests(r.requests); setOrders(o.orders);
    if (!provider) {
      const entries = await Promise.all(r.requests.filter((x: any) => x.status === 'quoted').map(async (x: any) => [x.id,(await call(`/requests/${x.id}/offers`)).offers])); setOffers(Object.fromEntries(entries));
    } else {
      const r = await fetch(`${API_BASE}/providers/me`, { headers: { Authorization: `Bearer ${getToken()}` } });
      if(r.status===404) setProfile(null); else if(r.ok) setProfile((await r.json()).provider); else throw new Error('Unable to load provider profile');
    }
  }, [provider]);
  async function act(fn: () => Promise<unknown>, text: string) {
    setBusy(true); setError('');
    try { await fn(); await refresh(); setNotice(text); } catch(e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  useEffect(() => { void act(refresh, 'Updated'); }, [refresh]);
  const attrs = () => {
    const start = new Date(`${date}T${time}:00`);
    if(!Number.isFinite(start.getTime())) throw new Error('Enter the date as YYYY-MM-DD and time as HH:mm.');
    return { scope,address,area,hours:Number(hours),budget_max:Number(budget),scheduled_for:start.toISOString() };
  };
  return <ScrollView contentContainerStyle={{ padding: 20, gap: 12, backgroundColor: '#f8fafc' }}>
    <Text style={{ fontSize: 24, fontWeight: '700' }}>{provider ? 'Provider workspace' : 'My bookings'}</Text>
    <Text>Home cleaning in Bengaluru. No payments are collected in this app. Review the provider, total, address and time before confirming.</Text>
    <Button title="Refresh" disabled={busy} onPress={() => act(refresh,'Updated')} /><Button title="Sign out" onPress={signOut} />
    {!!error && <Text accessibilityRole="alert" style={{ color: '#b91c1c' }}>{error}</Text>}{!!notice && <Text accessibilityLiveRegion="polite">{notice}</Text>}
    {!provider && <View>
      <Text style={{ fontSize: 18, fontWeight: '600' }}>New request or complete a chat draft</Text>
      <Field label="Cleaning scope" value={scope} onChange={setScope} /><Field label="Area" value={area} onChange={setArea} />
      <Field label="Service address" value={address} onChange={setAddress} /><Field label="Hours" value={hours} onChange={setHours} />
      <Field label="Maximum budget in INR" value={budget} onChange={setBudget} /><Field label="Date (YYYY-MM-DD)" value={date} onChange={setDate} /><Field label="Local time (HH:mm)" value={time} onChange={setTime} />
      <Button title="Create draft" disabled={busy} onPress={() => act(() => call('/requests',{ category_slug:'house_cleaning',attributes:attrs() }),'Draft created. Review before sending.')} />
    </View>}
    {provider && !profile && <View><Field label="Business or display name" value={name} onChange={setName} /><Field label="Service area" value={area} onChange={setArea} /><Button title="Submit profile for verification" disabled={busy} onPress={() => act(() => call('/providers/onboard',{display_name:name,service_areas:[area]}),'Awaiting admin verification')} /></View>}
    {provider && profile && <Text>Verification: {profile.verification_status}</Text>}
    <Text style={{ fontSize: 18, fontWeight: '600' }}>Requests</Text>
    {requests.length===0 && <Text>No matching requests. Refresh to check again.</Text>}
    {requests.map(r => <View key={r.id} style={{ borderWidth: 1, borderColor: '#cbd5e1', borderRadius: 8, padding: 12, gap: 8 }}>
      <Text>{r.attributes.scope} · {r.attributes.area} · {r.status}</Text><Text>Budget ₹{r.attributes.budget_max || 'not set'} · {r.attributes.hours} hours</Text>
      {!!r.attributes.scheduled_for && <Text>{new Date(r.attributes.scheduled_for).toLocaleString()}</Text>}
      {!provider && <Text>{r.attributes.address}</Text>}
      {!provider && ['awaiting_confirmation','collecting_details'].includes(r.status) && <>
        <Button title="Save form details to this draft" disabled={busy} onPress={() => act(() => call(`/requests/${r.id}/details`,{attributes:attrs()}),'Draft updated')} />
        <Button title="Send to providers" disabled={busy} onPress={() => act(() => call(`/requests/${r.id}/confirm`,{}),'Sent to matching providers')} />
      </>}
      {!provider && ['awaiting_confirmation','collecting_details','matching','quoted','confirmed'].includes(r.status) && <Button title="Cancel request" disabled={busy} onPress={() => act(() => call(`/requests/${r.id}/cancel`,{}),'Cancelled')} />}
      {provider && (r.offer_status ? <Text>Your offer: {r.offer_status}</Text> : <OfferForm row={r} busy={busy} submit={price => act(() => call(`/requests/${r.id}/offers`,{price}),'Offer sent; awaiting customer acceptance')} />)}
      {(offers[r.id]||[]).map(o => <View key={o.id}><Text>{o.provider_name} · ₹{o.price} total · {o.status}</Text><Text>{o.message}</Text>
        {o.status==='offered' && <Button title="Review and confirm booking" disabled={busy} onPress={() => Alert.alert('Confirm booking',`${o.provider_name}\n₹${o.price} total\n${r.attributes.address}\n${new Date(r.attributes.scheduled_for).toLocaleString()}\n${r.attributes.hours} hours\nCancel before work starts; contact support afterwards.`,[{text:'Back',style:'cancel'},{text:'Confirm booking',onPress:() => act(() => call(`/requests/${r.id}/offers/${o.id}/accept`,{confirmation:true}),'Booking confirmed')}])} />}
      </View>)}
    </View>)}
    <Text style={{ fontSize: 18, fontWeight: '600' }}>Booking history</Text>
    {orders.length===0 && <Text>No confirmed bookings yet.</Text>}
    {orders.map(o => <View key={o.id} style={{ borderWidth: 1, borderColor: '#cbd5e1', borderRadius: 8, padding: 12, gap: 8 }}>
      <Text>{o.provider_name} · ₹{o.total} · {o.status}</Text><Text>{o.attributes.scope} · {o.attributes.address}</Text><Text>{new Date(o.attributes.scheduled_for).toLocaleString()}</Text>
      {provider && ['confirmed','preparing','in_progress'].includes(o.status) && <Button title={o.status==='in_progress'?'Mark completed':'Start service'} disabled={busy} onPress={() => act(() => call(`/orders/${o.id}/status`,{status:o.status==='in_progress'?'completed':'in_progress'}),'Status updated')} />}
      {provider && ['confirmed','preparing'].includes(o.status) && <Button title="Decline booking" disabled={busy} onPress={() => act(() => call(`/orders/${o.id}/status`,{status:'cancelled'}),'Booking cancelled')} />}
    </View>)}
  </ScrollView>;
}
