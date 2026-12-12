'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { api } from '@/app/lib/api';
export default function Support() {
  const [description,setDescription]=useState(''); const [type,setType]=useState('general'); const [order,setOrder]=useState<string|null>(null);
  const [message,setMessage]=useState(''); const [busy,setBusy]=useState(false);
  useEffect(()=>{setOrder(new URLSearchParams(window.location.search).get('order'));},[]);
  return <main className="mx-auto max-w-lg space-y-4 p-6"><Link href="/bookings" className="underline">Back to bookings</Link><h1 className="text-2xl font-bold">Booking support</h1>
    <p>Describe the problem so the support team can review it. This form does not automatically cancel an ongoing service.</p>
    <form className="space-y-4" onSubmit={async e=>{
      e.preventDefault();setBusy(true);setMessage('');
      try { const r=await api.support.create({type,description,...(order?{order_id:order}:{})});const d=await r.json();setMessage(r.ok?'Support ticket saved. The team can review it in their queue.':d.message||'Please sign in and try again.'); }
      catch {setMessage('Unable to reach support. Please retry.');} finally {setBusy(false);}
    }}><label>Issue type<select className="input" value={type} onChange={e=>setType(e.target.value)}>{['general','cancellation','complaint','dispute','incident'].map(v=><option key={v}>{v}</option>)}</select></label>
    <label>What happened?<textarea className="input" value={description} onChange={e=>setDescription(e.target.value)} required minLength={5} maxLength={3000} /></label>
    <button className="btn-primary" disabled={busy}>Submit support request</button></form>{message&&<p role="status">{message}</p>}</main>;
}
