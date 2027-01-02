'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  ArrowUpRight,
  Bell,
  Bike,
  BriefcaseBusiness,
  Building2,
  CarFront,
  Check,
  ChevronDown,
  CircleUserRound,
  Clock3,
  House,
  MapPin,
  Package,
  PaintRoller,
  Send,
  ShoppingBasket,
  Shirt,
  Sparkles,
  X,
  Wrench,
  ShieldCheck,
  Store,
  LayoutGrid,
} from 'lucide-react';
import { api, apiRequest, restoreSession, setToken } from './lib/api';
import { SignIn } from './signin';
import { RequestTools, resize } from './RequestTools';
import './market.css';

type User = { email: string; role: string; id: string };
type Category = { id: string; name: string; licence?: string };
type Options = {
  categories: Category[];
  areas: string[];
  local: boolean;
  radiusKm?: number;
  visionEnabled?: boolean;
  paymentsEnabled?: boolean;
  paymentProvider?: string | null;
};
type Worker = { name: string; area: string; skills: string[]; verified: boolean };
type Job = {
  id: string;
  mine: boolean;
  category: string;
  area: string;
  budget?: number;
  text: string;
  created: number;
  highlights: string;
  name?: string;
  km?: number;
  partnerGps?: Fix & { expires: number };
  reached?: number;
  tasks?: { label: string; checked: boolean; replacement?: string }[];
  offer?: { amount: number; customer: boolean; revision: string };
  agreed?: number;
  rating?: number;
  paid?: { gross: number; fee: number; net: number };
  paymentStatus?: string;
  paymentId?: string;
  hasPhoto: boolean;
  sampleCount: number;
  choice?: number;
  state: keyof typeof labels;
  messages: { by: string; text: string }[];
};
type Board = {
  feed: Job[];
  self?: Worker;
  pending: (Worker & { id: string; revision: string })[];
  member?: boolean;
  stats?: { total: number; completed: number; cancelled: number };
};
const labels = {
  open: 'Finding a match',
  accepted: 'Accepted',
  travelling: 'On the way',
  done: 'Completed',
  cancelled: 'Cancelled',
};
const examples = [
  ['Home help', House, 'I need help with housework for 3 hours today. I can pay ₹500.', '#daf5e9', '#087959'],
  [
    'Groceries',
    ShoppingBasket,
    'Bring 3 bottles of juice and 3 packets of chips for a party.',
    '#fff0cb',
    '#ad6009',
  ],
  [
    'Drivers',
    CarFront,
    'I need a driver for a 3–4 day trip in my own car from Hebbal Kempapura.',
    '#deecff',
    '#3159ba',
  ],
  ['Delivery', Package, 'Pick up a parcel and deliver it to my office this afternoon.', '#ffe3d7', '#c45226'],
  ['Repairs', Wrench, 'Find a plumber to fix a leaking kitchen tap today.', '#ede5ff', '#7541b7'],
  ['Painting', PaintRoller, 'I need a painter for two bedrooms this weekend.', '#ffdee8', '#b63364'],
  ['Property', Building2, 'Find a 2 BHK apartment to rent under ₹30,000 per month.', '#d7f3f6', '#137581'],
  ['Shopping', Shirt, 'Find a white cotton shirt in size M under ₹900.', '#f5edcd', '#876518'],
] as const;
const empty: Board = { feed: [], pending: [] };
function newId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  return Array.from(
    bytes,
    (b, i) => ([4, 6, 8, 10].includes(i) ? '-' : '') + b.toString(16).padStart(2, '0'),
  ).join('');
}
async function market(path: string, body?: object) {
  const res = await apiRequest('/market' + path, {
    method: body ? 'POST' : 'GET',
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 404 || res.status >= 500)
    throw Error('Marketplace unavailable. Check that the ShoporA API is running, then refresh this page.');
  if (res.status === 401) throw Error('Session expired. Please sign in again.');
  const data = await res.json();
  if (!res.ok) throw Error(data.message || 'Please try again.');
  return data;
}

let razorpayScriptPromise: Promise<void> | null = null;
function loadRazorpayCheckout(): Promise<void> {
  if (typeof window === 'undefined') return Promise.resolve();
  if ((window as any).Razorpay) return Promise.resolve();
  if (!razorpayScriptPromise) {
    razorpayScriptPromise = new Promise<void>((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://checkout.razorpay.com/v1/checkout.js';
      script.async = true;
      script.onload = () => resolve();
      script.onerror = () => reject(Error('Could not load Razorpay checkout.'));
      document.head.appendChild(script);
    });
  }
  return razorpayScriptPromise;
}

type Fix = { lat: number; lng: number; accuracy: number };

function useGps(mode: 'pin' | 'work' | 'share', enabled: boolean, jobId?: string) {
  const [on, setOn] = useState(false);
  const [fix, setFix] = useState<Fix>();
  const [problem, setProblem] = useState('');
  useEffect(() => {
    if (!on || !enabled) return;
    let stopped = false,
      lastSent = 0,
      lastFix = 0;
    let pending = Promise.resolve();
    function fail(message: string) {
      if (!stopped) {
        setProblem(message);
        setOn(false);
      }
    }
    function send(position: Fix | null) {
      pending = pending
        .then(async () => {
          if (stopped && position) return;
          const res = await apiRequest('/market/gps', {
            method: 'POST',
            body: JSON.stringify({ fix: position, jobId }),
            keepalive: true,
            signal: AbortSignal.timeout(10000),
          });
          if (!res.ok) throw Error();
        })
        .catch(() => fail('GPS update failed. Check your connection and try again.'));
    }
    const success = (pos: GeolocationPosition) => {
      if (stopped || Date.now() - pos.timestamp > 30000) return;
      const { latitude: lat, longitude: lng, accuracy } = pos.coords;
      const point = { lat, lng, accuracy };
      lastFix = Date.now();
      setFix(point);
      if (mode !== 'pin' && lastFix - lastSent >= 4000) {
        lastSent = lastFix;
        send(point);
      }
    };
    const denied = () => fail('Location unavailable. Allow location access or use a saved area.');
    const settings = { enableHighAccuracy: true, maximumAge: 3000, timeout: 18000 };
    const watch = navigator.geolocation.watchPosition(success, denied, settings);
    const timer = setInterval(() => {
      if (lastFix && Date.now() - lastFix > 35000) return denied();
      navigator.geolocation.getCurrentPosition(success, denied, settings);
    }, 15000);
    const stop = () => {
      if (stopped) return;
      stopped = true;
      navigator.geolocation.clearWatch(watch);
      clearInterval(timer);
      if (mode !== 'pin') send(null);
      setOn(false);
      setFix(undefined);
    };
    window.addEventListener('pagehide', stop);
    return () => {
      window.removeEventListener('pagehide', stop);
      stop();
    };
  }, [on, enabled, mode, jobId]);
  const label = mode === 'pin' ? 'Use live GPS' : mode === 'work' ? 'Match by live GPS' : 'Share live GPS';
  const start = () => {
    if (!navigator.geolocation) {
      setProblem('GPS requires HTTPS or localhost and a supported browser.');
      return;
    }
    setProblem('');
    setOn(true);
  };
  const control = (
    <div>
      <button
        type="button"
        className="light"
        aria-pressed={on}
        onClick={() => {
          if (on) setOn(false);
          else start();
        }}
      >
        <MapPin size={16} />
        {on ? (fix ? `Stop GPS · ±${Math.round(fix.accuracy)} m` : 'Locating… Cancel') : label}
      </button>
      {problem && <small role="alert">{problem}</small>}
    </div>
  );
  return {
    on,
    fix: on && enabled ? fix : undefined,
    control,
    start,
    problem,
  };
}

export default function Marketplace() {
  const [options, setOptions] = useState<Options>({ categories: [], areas: [], local: false });
  const [user, setUser] = useState<User>();
  const [page, setPage] = useState('Explore');
  const [modal, setModal] = useState('');
  const [text, setText] = useState('');
  const [photo, setPhoto] = useState('');
  const [list, setList] = useState('');
  const [others, setOthers] = useState<
    { requestId: string; text: string; category: string; budget: string }[]
  >([]);
  const [hint, setPriceHint] = useState<{ category: string; count: number; median: number }>();
  const autoList = useRef('');
  const [language, setLanguage] = useState('en-IN');
  const [queued, setQueued] = useState(false);
  const [online, setOnline] = useState(true);
  const queueKey = user ? `shopora-outbox:${user.id}` : '';
  const requestId = useRef('');
  const [area, setArea] = useState('Indiranagar');
  const [budget, setBudget] = useState('');
  const [category, setCategory] = useState('');
  const priceHint = user && online && hint?.category === category ? hint : undefined;
  useEffect(() => {
    let current = true;
    if (user && category && online)
      market('/prices/' + category)
        .then((data) => {
          if (current) setPriceHint(data.median ? { ...data, category } : undefined);
        })
        .catch(() => {});
    return () => {
      current = false;
    };
  }, [category, user, online]);
  const [summary, setSummary] = useState('');
  const [highlights, setHighlights] = useState('');
  const [picked, setPicked] = useState('');
  const [extra, setExtra] = useState('');
  const [board, setBoard] = useState<Board>(empty);
  const gps = useGps('pin', page === 'Explore');
  const workGps = useGps('work', page === 'Find work' && !!user && !!board.self?.verified);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [alerts, setAlerts] = useState<string[]>([]);
  const previous = useRef<Job[] | null>(null);
  const sequence = useRef(0);
  const composer = useRef<HTMLTextAreaElement>(null);
  const name = useCallback((id: string) => options.categories.find((c) => c.id === id)?.name || id, [options]);
  const report = (err: Error) => {
    setError(err.message);
    if (err.message.startsWith('Session expired')) {
      setUser(undefined);
      setBoard(empty);
      setModal('login');
    }
  };
  async function run(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (e) {
      report(e as Error);
    } finally {
      setBusy(false);
    }
  }
  async function login(nextToken?: string) {
    if (nextToken) setToken(nextToken);
    const res = await api.auth.me();
    if (res.ok) {
      setUser((await res.json()).user);
      setModal('');
      setError('');
    } else {
      setToken(null);
    }
  }
  useEffect(() => {
    let active = true;
    market('/options').then(data => {
      if (data.scheduledOnly) window.location.replace('/chat');
      else setOptions(data);
    }).catch(report);
    restoreSession()
      .then((session) => {
        if (!active || !session) return undefined;
        return login();
      })
      .catch(report);
    return () => { active = false; };
  }, []);
  const refresh = useCallback(async () => {
    const seq = ++sequence.current;
    const next: Board = await market('');
    if (seq !== sequence.current) return;
    if (previous.current) {
      const changes: string[] = [];
      for (const j of next.feed) {
        const old = previous.current.find((o) => o.id === j.id);
        if (!old && !j.mine && j.state === 'open') changes.push(`New job in ${j.area}: ${name(j.category)}`);
        if (old && old.state !== j.state)
          changes.push(`${j.name || name(j.category)} · ${labels[j.state]} · ${j.area}`);
        if (old && old.messages.length < j.messages.length)
          changes.push(`New message about ${name(j.category)}`);
        if (old && old.offer?.revision !== j.offer?.revision && j.offer && j.offer.customer !== j.mine)
          changes.push(`New quote · ₹${j.offer.amount}`);
        if (old && JSON.stringify(old.tasks) !== JSON.stringify(j.tasks))
          changes.push(`Checklist updated · ${name(j.category)}`);
      }
      if (changes.length) {
        setAlerts((a) => [...changes, ...a].slice(0, 30));
        setNotice(changes[0]);
        if (typeof Notification !== 'undefined' && Notification.permission === 'granted' && document.hidden) {
          try {
            new Notification('ShoporA', { body: changes[0] });
          } catch {}
        }
      }
    }
    previous.current = next.feed;
    setBoard(next);
  }, [name]);
  useEffect(() => {
    if (!user) return;
    previous.current = null;
    const poll = () => {
      if (navigator.onLine) refresh().catch(report);
    };
    poll();
    const timer = setInterval(poll, 3500);
    let events: EventSource | undefined;
    try {
      const source = new EventSource('/api/v1/market/events');
      events = source;
      const onEvent = () => {
        if (navigator.onLine) refresh().catch(report);
      };
      source.addEventListener('market.board_changed', onEvent);
      source.addEventListener('market.job_created', onEvent);
      source.addEventListener('market.job_action', onEvent);
      source.addEventListener('market.payment_updated', onEvent);
      source.addEventListener('market.notification', onEvent);
    } catch {
      // Polling remains the fallback when SSE is unavailable behind a proxy.
    }
    return () => {
      clearInterval(timer);
      events?.close();
      sequence.current++;
    };
  }, [user, refresh]);
  useEffect(() => {
    let disposed = false;
    const sync = async () => {
      setOnline(navigator.onLine);
      if (!queueKey) return;
      const entry = sessionStorage.getItem(queueKey);
      setQueued(!!entry);
      if (!entry || !navigator.onLine) return;
      try {
        await market('/jobs', JSON.parse(entry));
        if (disposed) return;
        sessionStorage.removeItem(queueKey);
        setQueued(false);
        setNotice('Queued request sent.');
        await refresh();
      } catch (e) {
        if (!disposed) report(e as Error);
      }
    };
    sync();
    window.addEventListener('online', sync);
    window.addEventListener('offline', sync);
    return () => {
      disposed = true;
      window.removeEventListener('online', sync);
      window.removeEventListener('offline', sync);
    };
  }, [queueKey, refresh]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 6000);
    return () => clearTimeout(timer);
  }, [notice]);
  function navigate(target: string) {
    setPage(target);
    setModal('');
    setError('');
    if (target !== 'Explore' && !user) setModal('login');
    window.scrollTo(0, 0);
  }
  function suggest(value: string, skill = '') {
    setPhoto('');
    setList('');
    setOthers([]);
    navigate('Explore');
    setCategory('');
    setSummary('');
    setBudget('');
    setText(value);
    setPicked(skill);
    setExtra('');
    requestAnimationFrame(() => composer.current?.focus());
  }
  const parts = text
    .split(/(?:\n+|;\s*|\s+and\s+(?=(?:also |get |hire |find |book |i need )))/i)
    .map((t) => t.trim())
    .filter(Boolean);
  function analyze(split = false) {
    run(async () => {
      const full = split ? parts[0] : [text.trim(), extra.trim()].filter(Boolean).join('\n');
      if (full.length < 2) throw Error('Add a short description first.');
      const data = navigator.onLine
        ? await market('/interpret', { text: full })
        : { id: picked || 'other', highlights: '' };
      if (split) {
        const services = await Promise.all(
          parts.slice(1).map(async (value) => {
            const info = await market('/interpret', { text: value });
            return {
              text: value,
              category: info.id,
              requestId: newId(),
              budget: info.budget ? String(info.budget) : '',
            };
          }),
        );
        setOthers(services);
      }
      requestId.current = newId();
      const detected =
        data.highlights
          ?.split(' · ')
          .filter((s: string) => s.includes(' × '))
          .join('\n') || '';
      if (!list || list === autoList.current) setList(detected);
      autoList.current = detected;
      setText(full);
      setExtra('');
      setSummary(data.summary);
      setHighlights(data.highlights);
      setCategory(picked || data.id);
      if (data.area) setArea(data.area);
      if (data.budget) setBudget(String(data.budget));
    });
  }
  function publish() {
    if (!user) {
      setModal('login');
      return;
    }
    run(async () => {
      if (gps.on && !gps.fix) throw Error('Wait for GPS or select an area.');
      const primary = {
        requestId: requestId.current,
        photo: photo || undefined,
        list: list
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean),
        text,
        area,
        category,
        pin: gps.fix,
        budget: budget ? Number(budget) : undefined,
      };
      const payload = others.length
        ? {
            requests: [
              primary,
              ...others.map((o) => ({
                ...o,
                area,
                pin: gps.fix,
                budget: o.budget ? Number(o.budget) : undefined,
              })),
            ],
          }
        : primary;
      if (!navigator.onLine) {
        if (gps.on) throw Error('Select an area before queuing offline.');
        if (sessionStorage.getItem(queueKey)) throw Error('Send or discard your queued request first.');
        sessionStorage.setItem(queueKey, JSON.stringify(payload));
        setQueued(true);
      } else await market('/jobs', payload);
      setPhoto('');
      setList('');
      setOthers([]);
      setCategory('');
      setText('');
      setExtra('');
      setBudget('');
      setSummary('');
      setPicked('');
      navigate('My requests');
      if (navigator.onLine) await refresh();
    });
  }
  const act = (path: string, data: object) =>
    run(async () => {
      await market(path, data);
      setModal('');
      await refresh();
    });
  const jobs = board.feed.filter((j) => j.mine === (page === 'My requests'));
  const incoming = board.feed.filter((j) => !j.mine && j.state === 'open').length;
  const location = gps.on ? (
    gps.control
  ) : (
    <>
      <label className="location">
        <MapPin size={17} />
        {area}
        <ChevronDown size={15} />
        <select
          aria-label="Request location"
          value={area}
          onChange={(e) => (e.target.value === 'gps' ? gps.start() : setArea(e.target.value))}
        >
          <option value="gps">Use live GPS</option>
          {options.areas.map((a) => (
            <option key={a}>{a}</option>
          ))}
        </select>
      </label>
      {gps.problem && <small role="alert">{gps.problem}</small>}
    </>
  );
  const money = (
    <label className="money">
      ₹
      <input
        aria-label="Budget in rupees"
        type="number"
        min="1"
        placeholder="Budget"
        value={budget}
        onChange={(e) => setBudget(e.target.value)}
      />
    </label>
  );
  return (
    <div className="market">
      <header>
        <div className="shell topbar">
          <button className="brand" onClick={() => navigate('Explore')}>
            <span>
              <Sparkles fill="currentColor" size={24} />
            </span>
            <div className="text-left leading-none">
              ShoporA
              <small className="mt-1 block text-[11px] font-medium tracking-normal text-emerald-800">
                built by BuildorA
              </small>
            </div>
          </button>
          <nav>
            {['Explore', 'My requests', 'Find work'].map((p, i) => (
              <button key={p} className={page === p ? 'current' : ''} onClick={() => navigate(p)}>
                {i === 0 ? <LayoutGrid /> : i === 1 ? <Clock3 /> : <BriefcaseBusiness />}
                {p}
                {i === 2 && incoming > 0 && <b>{incoming}</b>}
              </button>
            ))}
          </nav>
          <div className="row">
            <button
              className="bell"
              aria-label="Notifications"
              onClick={() => {
                setModal('alerts');
                setNotice('');
              }}
            >
              <Bell size={21} />
              {alerts.length > 0 && <i />}
            </button>
            <button className="account" onClick={() => setModal(user ? 'account' : 'login')}>
              {user ? (
                <>
                  <b>{user.email[0].toUpperCase()}</b>
                  <ChevronDown size={16} />
                </>
              ) : (
                <>
                  <CircleUserRound size={19} /> Sign in
                </>
              )}
            </button>
          </div>
        </div>
      </header>
      <main className="shell">
        {(!online || (user && queued)) && (
          <div className="row wrap brief" role="status">
            {!online && 'Offline · keep this tab open.'}
            {user && queued && (
              <>
                One request queued for reconnect.
                <button
                  className="light"
                  onClick={() => {
                    sessionStorage.removeItem(queueKey);
                    setQueued(false);
                  }}
                >
                  Discard queued request
                </button>
              </>
            )}
          </div>
        )}
        {page === 'Explore' && (
          <>
            {!category ? (
              <section className="hero">
                <div className="intro">
                  <div className="eyebrow">
                    <span /> Bengaluru, India
                  </div>
                  <h1>
                    Ask for <em>anything.</em>
                  </h1>
                  <p>
                    {language === 'hi-IN'
                      ? 'बताइए आपको क्या चाहिए। आसपास के सत्यापित लोगों से जुड़ें।'
                      : language === 'kn-IN'
                        ? 'ನಿಮಗೆ ಏನು ಬೇಕು ಎಂದು ಹೇಳಿ. ಹತ್ತಿರದ ಪರಿಶೀಲಿಸಿದ ಜನರನ್ನು ಸಂಪರ್ಕಿಸಿ.'
                        : 'Say it, show it or sketch it. Find verified help nearby.'}
                  </p>
                  <div className="compose">
                    <textarea
                      aria-label="What do you need?"
                      rows={2}
                      ref={composer}
                      maxLength={1800}
                      value={text}
                      onChange={(e) => {
                        setText(e.target.value);
                        if (!e.target.value) setPicked('');
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey && text.trim()) {
                          e.preventDefault();
                          analyze();
                        }
                      }}
                      placeholder={
                        language === 'hi-IN'
                          ? 'मुझे कल एक ड्राइवर चाहिए…'
                          : language === 'kn-IN'
                            ? 'ನಾಳೆ ಚಾಲಕ ಬೇಕು…'
                            : 'I need a driver for a weekend trip…'
                      }
                    />
                    <RequestTools
                      photo={photo}
                      setPhoto={setPhoto}
                      language={language}
                      setLanguage={setLanguage}
                      append={(s) => setText((t) => `${t} ${s}`.trim().slice(0, 1800))}
                      describe={
                        options.visionEnabled
                          ? () => {
                              if (!user) return setModal('login');
                              run(async () => {
                                const result = await market('/describe', { image: photo });
                                setText((t) => `${t}\n${result.draft}`.trim().slice(0, 1800));
                              });
                            }
                          : undefined
                      }
                    />
                    {online && !others.length && parts.length > 1 && parts.length <= 5 && (
                      <button className="light mt-3" disabled={busy} onClick={() => analyze(true)}>
                        Split into {parts.length} separate requests
                      </button>
                    )}
                    {others.length > 0 && (
                      <small>Editing the first request · {others.length} more on review</small>
                    )}
                    {!online && text && (
                      <button
                        className="light"
                        onClick={async () => {
                          try {
                            if (navigator.share) await navigator.share({ title: 'ShoporA draft', text });
                            else {
                              await navigator.clipboard.writeText(text);
                              setNotice('Draft copied.');
                            }
                          } catch (e) {
                            if ((e as Error).name !== 'AbortError') report(e as Error);
                          }
                        }}
                      >
                        Share draft text
                      </button>
                    )}
                    <div className="row tools">
                      {location}
                      {money}
                      <button
                        disabled={busy}
                        className="go"
                        onClick={() => (text.trim() ? analyze() : composer.current?.focus())}
                      >
                        <Sparkles size={17} />
                        {busy
                          ? 'Reading…'
                          : !online
                            ? 'Review'
                            : language === 'hi-IN'
                              ? 'जाँचें'
                              : language === 'kn-IN'
                                ? 'ಪರಿಶೀಲಿಸಿ'
                                : 'Ask AI'}
                        <ArrowRight size={17} />
                      </button>
                    </div>
                  </div>
                </div>
              </section>
            ) : (
              <section className="panel review">
                <div className="row spread">
                  <h2>Review your request</h2>
                  <button onClick={() => setCategory('')}>Edit request</button>
                </div>
                <p className="brief">{text}</p>
                {priceHint && (
                  <button className="light" onClick={() => setBudget(String(priceHint.median))}>
                    Use category median · ₹{priceHint.median} across {priceHint.count} completed jobs
                  </button>
                )}
                {photo && <img src={photo} className="preview" alt="Attachment for accepted partner" />}
                <label>
                  Shopping list or steps · optional
                  <textarea
                    className="input"
                    rows={3}
                    value={list}
                    placeholder="One item or task per line"
                    onChange={(e) => setList(e.target.value)}
                  />
                </label>
                {summary ? (
                  <p>
                    <strong>AI summary · </strong>
                    {summary}
                  </p>
                ) : (
                  highlights && (
                    <p>
                      <strong>Details · </strong>
                      {highlights}
                    </p>
                  )
                )}
                <div className="row wrap">
                  <select
                    aria-label="Category"
                    value={category}
                    onChange={(e) => {
                      setCategory(e.target.value);
                      setPicked(e.target.value);
                    }}
                  >
                    {options.categories.map((c) => (
                      <option value={c.id} key={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                  {location}
                  {money}
                </div>
                <form
                  className="row"
                  onSubmit={(e) => {
                    e.preventDefault();
                    analyze();
                  }}
                >
                  <input
                    className="input"
                    placeholder="Add details or correct a quantity…"
                    value={extra}
                    onChange={(e) => setExtra(e.target.value)}
                  />
                  <button disabled={!extra.trim() || busy} className="light">
                    Update
                  </button>
                </form>
                {others.map((service, i) => {
                  const edit = (patch: Partial<typeof service>) =>
                    setOthers((rows) => rows.map((o) => (o === service ? { ...o, ...patch } : o)));
                  return (
                    <div className="tracker" key={service.requestId}>
                      <div className="row spread">
                        <strong>Separate request {i + 2}</strong>
                        <button onClick={() => setOthers((rows) => rows.filter((o) => o !== service))}>
                          Remove
                        </button>
                      </div>
                      <textarea
                        className="input"
                        aria-label={`Request ${i + 2}`}
                        value={service.text}
                        onChange={(e) => edit({ text: e.target.value })}
                      />
                      <div className="row wrap">
                        <select
                          aria-label={`Category ${i + 2}`}
                          value={service.category}
                          onChange={(e) => edit({ category: e.target.value })}
                        >
                          {options.categories.map((c) => (
                            <option value={c.id} key={c.id}>
                              {c.name}
                            </option>
                          ))}
                        </select>
                        <input
                          type="number"
                          placeholder="Budget ₹"
                          className="input"
                          value={service.budget}
                          onChange={(e) => edit({ budget: e.target.value })}
                        />
                      </div>
                    </div>
                  );
                })}
                {others.length < 4 && (
                  <button
                    className="light"
                    onClick={() =>
                      setOthers([...others, { requestId: newId(), category: 'other', text: '', budget: '' }])
                    }
                  >
                    + Add another service
                  </button>
                )}
                {!!others.length && (
                  <small>
                    Each request goes to its own matching partners at the same location. Attachments and
                    checklist apply to the first only.
                  </small>
                )}
                <p>
                  {!gps.on && (
                    <button className="light mb-3" type="button" onClick={gps.start}>
                      Use live GPS
                    </button>
                  )}
                  Your full request goes to verified {name(category).toLowerCase()} partners within{' '}
                  {options.radiusKm} km of {gps.on ? 'your GPS position at the time of sending' : area}. Share
                  your exact address privately after acceptance. No payment is taken.
                </p>
                <button
                  className="go"
                  disabled={
                    busy ||
                    !!extra.trim() ||
                    others.some((o) => o.text.trim().length < 2) ||
                    (gps.on && !gps.fix)
                  }
                  onClick={publish}
                >
                  <Send size={16} />
                  {online
                    ? others.length
                      ? `Send ${others.length + 1} requests`
                      : 'Send to nearby partners'
                    : 'Queue for reconnect'}
                </button>
              </section>
            )}
            <div className="row spread sectionTitle">
              <h2>Explore categories</h2>
              <button onClick={() => setModal('categories')}>
                View all <ArrowRight size={16} />
              </button>
            </div>
            <div className="tiles">
              {examples.map(([label, Icon, prompt, bg, color]) => (
                <button key={label} onClick={() => suggest(prompt)}>
                  <span style={{ background: bg, color }}>
                    <Icon size={26} />
                  </span>
                  {label}
                </button>
              ))}
            </div>
            <div className="sectionTitle">
              <h2>Try a request</h2>
            </div>
            <div className="ideas">
              {(
                [
                  [Bike, 'A used bike under ₹80,000', 'Help me find a used bike under ₹80,000.'],
                  [Store, 'Snacks for a house party', examples[1][2]],
                  [House, 'House help for 3 hours', examples[0][2]],
                ] as const
              ).map(([Icon, label, value]) => {
                return (
                  <button key={label} onClick={() => suggest(value)}>
                    <Icon size={21} />
                    {label}
                    <ArrowUpRight size={18} />
                  </button>
                );
              })}
            </div>
          </>
        )}
        {page !== 'Explore' && (
          <section className="workspace">
            <div className="row spread">
              <h1>{page}</h1>
              {page === 'My requests' && (
                <button className="go" onClick={() => navigate('Explore')}>
                  New request <ArrowRight size={17} />
                </button>
              )}
            </div>
            {!user ? (
              <button className="go" onClick={() => setModal('login')}>
                Sign in to continue
              </button>
            ) : (
              <>
                {page === 'Find work' && (
                  <div className="panel">
                    <h2>
                      {board.self
                        ? `${board.self.name} · ${board.self.verified ? 'Verified' : 'Pending review'}`
                        : 'Earn in your neighbourhood'}
                    </h2>
                    <p>
                      {board.self
                        ? `${board.self.area} · ${board.self.skills.map(name).join(', ')}`
                        : `Anyone can apply. Choose what you do or sell and receive matching requests within ${options.radiusKm} km after verification.`}
                    </p>
                    <div className="row wrap">
                      <button className="light" onClick={() => setModal('apply')}>
                        {board.self ? 'Edit application' : 'Apply to work'}
                      </button>
                      {board.self?.verified && workGps.control}
                      {options.local && board.self && !board.self.verified && (
                        <button className="go" onClick={() => act('/simulate', {})}>
                          Simulate approval · demo only
                        </button>
                      )}
                    </div>
                  </div>
                )}
                {board.stats && (
                  <div className="panel">
                    <h2>Marketplace activity</h2>
                    {board.stats.total} requests · {board.stats.completed} completed · {board.stats.cancelled}{' '}
                    cancelled
                  </div>
                )}
                {options.local && page === 'My requests' && (
                  <div className="row wrap">
                    <button className="light" onClick={() => act('/membership', { enabled: !board.member })}>
                      {board.member ? 'Leave' : 'Try'} Gold · demo
                    </button>
                    <small>Simulated commission: {board.member ? 0 : 10}% · no real charges</small>
                  </div>
                )}
                {board.pending.map((p) => (
                  <article key={p.id} className="panel">
                    <h3>
                      {p.name} · {p.area}
                    </h3>
                    <p>
                      {p.skills
                        .map(
                          (id) =>
                            `${name(id)} (${options.categories.find((c) => c.id === id)?.licence || 'ID check'})`,
                        )
                        .join(', ')}
                    </p>
                    <p>Account: {p.id}</p>
                    <button
                      className="light"
                      onClick={() => act('/verify', { id: p.id, revision: p.revision })}
                    >
                      I checked identity and all required credentials · Approve
                    </button>
                  </article>
                ))}
                {!jobs.length && (
                  <p className="panel">
                    {page === 'My requests'
                      ? 'No requests yet. Start with a message on Explore.'
                      : 'No matching jobs right now. New requests appear here automatically.'}
                  </p>
                )}
                {jobs.map((j) => (
                  <JobCard
                    key={j.id}
                    job={j}
                    title={name(j.category)}
                    busy={busy}
                    act={act}
                    demo={options.local}
                    paymentsEnabled={Boolean(options.paymentsEnabled)}
                    paymentProvider={options.paymentProvider ?? null}
                  />
                ))}
              </>
            )}
          </section>
        )}
        <footer>
          <ShieldCheck size={16} />
          {options.local
            ? 'Local demo · simulated verification, data resets on API restart'
            : 'GPS and area matching · Bengaluru'}
          <a href="/support">Support</a>
        </footer>
      </main>
      {modal && (
        <div className="veil" onClick={() => setModal('')}>
          <div
            className={'dialog ' + (modal === 'login' ? 'auth' : '')}
            role="dialog"
            aria-modal="true"
            onClick={(e) => e.stopPropagation()}
          >
            <button className="close" aria-label="Close" onClick={() => setModal('')}>
              <X size={20} />
            </button>
            {modal === 'login' && <SignIn onLogin={(t) => login(t).catch(report)} />}
            {modal === 'categories' && (
              <>
                <h2>All categories</h2>
                <div className="choices">
                  {options.categories.map((c) => (
                    <button
                      key={c.id}
                      onClick={() => suggest(`I need help with ${c.name.toLowerCase()}: `, c.id)}
                    >
                      {c.name}
                    </button>
                  ))}
                </div>
              </>
            )}
            {modal === 'alerts' && (
              <>
                <h2>Notifications</h2>
                {!alerts.length && (
                  <p>New jobs, messages and status changes appear here while ShoporA is open.</p>
                )}
                {alerts.map((a, i) => (
                  <p key={i}>{a}</p>
                ))}
                <button className="light" onClick={() => setAlerts([])}>
                  Clear
                </button>
                {typeof Notification !== 'undefined' && (
                  <button
                    className="light"
                    onClick={async () =>
                      setNotice('Browser notifications: ' + (await Notification.requestPermission()))
                    }
                  >
                    Enable browser alerts
                  </button>
                )}
              </>
            )}
            {modal === 'account' && user && (
              <>
                <h2>My account</h2>
                <p>{user.email}</p>
                <a href="/chat">Previous chats</a>
                <a href="/bookings">Scheduled bookings</a>
                {user.role === 'admin' && <a href="/admin">Administration</a>}
                <button
                  className="light"
                  onClick={() => {
                    void api.auth.logout().finally(() => window.location.reload());
                  }}
                >
                  Sign out
                </button>
              </>
            )}
            {modal === 'apply' && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const data = new FormData(e.currentTarget);
                  act('/apply', {
                    name: data.get('name'),
                    area: data.get('area'),
                    skills: data.getAll('skills'),
                  });
                }}
              >
                <h2>Worker application</h2>
                <p>New applications and edits require review. Credentials are checked separately.</p>
                <input
                  name="name"
                  required
                  minLength={2}
                  maxLength={60}
                  className="input"
                  placeholder="Public name or business"
                  defaultValue={board.self?.name}
                />
                <select name="area" aria-label="Work area" defaultValue={board.self?.area || area}>
                  {options.areas.map((a) => (
                    <option key={a}>{a}</option>
                  ))}
                </select>
                <div className="choices">
                  {options.categories.map((c) => (
                    <label key={c.id}>
                      <input
                        type="checkbox"
                        name="skills"
                        value={c.id}
                        defaultChecked={board.self?.skills.includes(c.id)}
                      />{' '}
                      {c.name}
                      {c.licence && <small> · {c.licence}</small>}
                    </label>
                  ))}
                </div>
                <button className="go" disabled={busy}>
                  Submit application <Check size={16} />
                </button>
              </form>
            )}
          </div>
        </div>
      )}
      {(error || notice) && (
        <button
          role="alert"
          className={'toast ' + (error ? 'bad' : '')}
          onClick={() => {
            setError('');
            setNotice('');
          }}
        >
          {error || notice}
          <X size={18} />
        </button>
      )}
    </div>
  );
}

function JobCard({
  demo,
  paymentsEnabled,
  paymentProvider,
  job: j,
  title,
  busy,
  act,
}: {
  demo: boolean;
  paymentsEnabled?: boolean;
  paymentProvider?: string | null;
  job: Job;
  title: string;
  busy: boolean;
  act: (path: string, data: object) => Promise<void>;
}) {
  const [message, setMessage] = useState('');
  const change = (type: string) => act('/jobs/' + j.id, { type, message: message || undefined });
  const active = j.state === 'accepted' || j.state === 'travelling';
  return (
    <article className="panel">
      <div className="row spread">
        <h2>{title}</h2>
        <strong>{j.state === 'open' && !j.mine ? 'Available' : labels[j.state]}</strong>
      </div>
      <p>
        {j.area} {j.km !== undefined && `· ~${j.km} km`} ·{' '}
        {j.budget ? `₹${j.budget.toLocaleString('en-IN')}` : 'Budget open'} ·{' '}
        {new Date(j.created).toLocaleString()}
      </p>
      <p className="brief">{j.text}</p>
      {j.highlights && (
        <p>
          <strong>Details · </strong>
          {j.highlights}
        </p>
      )}
      {j.mine && j.state === 'open' && (
        <p>
          {j.reached
            ? `Visible to ${j.reached} nearby verified partner(s).`
            : 'No matching partners yet. Your request is open to new matches.'}
        </p>
      )}
      {j.mine && j.name && (
        <h3>
          {j.name}
          {j.state === 'travelling'
            ? ' is on the way'
            : j.state === 'accepted'
              ? ' accepted your request'
              : ''}
        </h3>
      )}
      {active && <LiveLocation job={j} />}
      {(active || j.state === 'done') && <ProgressPanel job={j} demo={demo} paymentsEnabled={paymentsEnabled} paymentProvider={paymentProvider} busy={busy} act={act} />}
      {j.messages.map((m, i) => (
        <p key={i}>
          <strong>{m.by}: </strong>
          {m.text}
        </p>
      ))}
      {active && (
        <form
          className="row"
          onSubmit={async (e) => {
            e.preventDefault();
            await change('message');
            setMessage('');
          }}
        >
          <input
            className="input"
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder="Send a private message…"
          />
          <button disabled={busy || message.trim().length < 2} className="go">
            Send
          </button>
        </form>
      )}
      <div className="row wrap">
        {!j.mine && j.state === 'open' && (
          <>
            <button className="go" disabled={busy} onClick={() => change('accept')}>
              Accept job
            </button>
            <button className="light" onClick={() => change('skip')}>
              Decline
            </button>
          </>
        )}
        {!j.mine && j.state === 'accepted' && (
          <button className="go" onClick={() => change('travel')}>
            I’m on the way
          </button>
        )}
        {active && (
          <button className="light" onClick={() => change('done')}>
            Mark complete
          </button>
        )}
        {(active || (j.mine && j.state === 'open')) && (
          <button className="light" onClick={() => change('cancel')}>
            Cancel request
          </button>
        )}
      </div>
    </article>
  );
}

function ProgressPanel({
  job: j,
  demo,
  paymentsEnabled,
  paymentProvider,
  busy,
  act,
}: {
  job: Job;
  demo: boolean;
  paymentsEnabled?: boolean;
  paymentProvider?: string | null;
  busy: boolean;
  act: (path: string, data: object) => Promise<void>;
}) {
  const [amount, setAmount] = useState('');
  const [entry, setEntry] = useState('');
  const [index, setIndex] = useState<number>();
  const [checking, setChecking] = useState<{index:number;checked:boolean}>();
  const [photos, setPhotos] = useState<{ photo?: string; samples: string[] }>({ samples: [] });
  const [problem, error] = useState('');
  const done = j.state === 'done';
  const send = (type: string, fields: object = {}) => act('/jobs/' + j.id, { type, ...fields });
  const [paying, setPaying] = useState(false);
  async function payNow() {
    if (paying || !j.agreed) return;
    setPaying(true);
    error('');
    try {
      const idempotencyKey = `job-${j.id}`;
      const orderRes = await api.payments.createOrder({ jobId: j.id, idempotencyKey });
      const order = await orderRes.json() as any;
      if (!orderRes.ok) throw Error(order.message || 'Could not start payment.');
      if (order.provider === 'razorpay') {
        await loadRazorpayCheckout();
        const Razorpay = (window as any).Razorpay;
        if (!Razorpay) throw Error('Razorpay checkout could not be loaded. Check your connection and retry.');
        const result = await new Promise<any>((resolve, reject) => {
          const checkout = new Razorpay({
            key: order.keyId,
            amount: order.payment.amountPaise,
            currency: order.payment.currency,
            order_id: order.providerOrderId,
            name: 'ShoporA',
            description: 'Completed job payment',
            theme: { color: '#076249' },
            handler: (response: any) => resolve(response),
            modal: { ondismiss: () => reject(Error('Payment cancelled.')) },
          });
          checkout.on('payment.failed', () => reject(Error('Payment failed. Please try again.')));
          checkout.open();
        });
        const verifyRes = await api.payments.verify({
          providerOrderId: result.razorpay_order_id,
          providerPaymentId: result.razorpay_payment_id,
          signature: result.razorpay_signature,
        });
        const verified = await verifyRes.json() as any;
        if (!verifyRes.ok) throw Error(verified.message || 'Payment verification failed.');
      } else if (order.mock) {
        const verifyRes = await api.payments.verify({
          providerOrderId: order.mock.providerOrderId,
          providerPaymentId: order.mock.providerPaymentId,
          signature: order.mock.signature,
        });
        const verified = await verifyRes.json() as any;
        if (!verifyRes.ok) throw Error(verified.message || 'Payment verification failed.');
      }
      await act('/jobs/' + j.id, { type: 'noop-refresh' }).catch(async () => {
        // Board refresh is handled by the parent poll/SSE effect.
      });
      window.location.reload();
    } catch (e) {
      error((e as Error).message || 'Payment failed. Please try again.');
    } finally {
      setPaying(false);
    }
  }
  useEffect(() => {
    if (done || !(j.hasPhoto || j.sampleCount)) return;
    let current = true;
    market('/photos/' + j.id)
      .then((data) => {
        if (current) setPhotos(data);
      })
      .catch(() => error('Could not load photos.'));
    return () => {
      current = false;
    };
  }, [j.id, j.hasPhoto, j.sampleCount, done]);
  const tasks = j.tasks || [];
  const offer = j.offer;
  return (
    <fieldset disabled={busy} className="tracker">
      {!done && photos.photo && <img className="preview" src={photos.photo} alt="Customer reference" />}
      {!done && (
        <div className="row wrap">
          {photos.samples.map((src, i) => (
            <button
              key={i}
              disabled={!j.mine}
              aria-pressed={j.choice === i}
              onClick={() => send('choose', { index: i })}
            >
              <img src={src} alt={`Option ${i + 1}`} />
              {j.choice === i ? 'Selected' : `Option ${i + 1}`}
            </button>
          ))}
          {!j.mine && j.sampleCount < 3 && (
            <label>
              Send a photo option
              <input
                type="file"
                accept="image/jpeg,image/png,image/webp"
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (file)
                    try {
                      await send('sample', { image: await resize(file) });
                    } catch (e) {
                      error((e as Error).message);
                    }
                }}
              />
            </label>
          )}
        </div>
      )}
      {problem && <small role="alert">{problem}</small>}
      {(tasks.length > 0 || (!done && j.mine)) && (
        <strong>
          {j.category === 'quick_commerce' ? 'Live basket' : 'Job checklist'} ·{' '}
          {tasks.filter((t) => t.checked).length}/{tasks.length}
        </strong>
      )}
      {tasks.map((task, i) => (
        <div className="row wrap" key={i}>
          <input
            type="checkbox"
            aria-label={task.label}
            checked={checking?.index===i?checking.checked:task.checked}
            disabled={done || j.mine || !!task.replacement}
            onChange={async (e) => {
              const next = { index: i, checked: e.target.checked };
              setChecking(next);
              try { await send('check', next); } finally { setChecking(undefined); }
            }}
          />
          {task.label}
          {!done && !j.mine && !task.checked && !task.replacement && (
            <button className="light" onClick={() => setIndex(i)}>
              Suggest change
            </button>
          )}
          {task.replacement && (
            <>
              {' '}
              → {task.replacement}
              {j.mine
                ? ['approve', 'reject'].map((type) => (
                    <button
                      key={type}
                      className="light"
                      onClick={() => send(type, { index: i, label: task.replacement })}
                    >
                      {type}
                    </button>
                  ))
                : 'Awaiting approval'}
            </>
          )}
        </div>
      ))}
      {!done && (j.mine || index !== undefined) && (
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            send(j.mine ? 'add' : 'substitute', { label: entry, index });
            setEntry('');
            setIndex(undefined);
          }}
        >
          <input
            className="input"
            maxLength={150}
            value={entry}
            onChange={(e) => setEntry(e.target.value)}
            placeholder={j.mine ? 'Add an item or step' : `Replace ${tasks[index!]?.label} with…`}
          />
          <button className="light" disabled={!entry.trim()}>
            {j.mine ? 'Add' : 'Suggest'}
          </button>
        </form>
      )}
      {j.agreed && <strong>Agreed total · ₹{j.agreed}</strong>}
      {!done && !j.agreed && (
        <>
          {offer && (
            <div className="row wrap">
              {offer.customer === j.mine ? 'Your quote' : 'Proposed total'} · ₹{offer.amount}
              {offer.customer !== j.mine && (
                <button className="go" onClick={() => send('agree', { revision: offer.revision })}>
                  Agree
                </button>
              )}
              <button className="light" onClick={() => send('reject', { revision: offer.revision })}>
                {offer.customer === j.mine ? 'Withdraw' : 'Reject'}
              </button>
            </div>
          )}
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault();
              send('quote', { amount: Number(amount) });
              setAmount('');
            }}
          >
            <input
              type="number"
              min="1"
              required
              className="input"
              value={amount}
              placeholder="Total price (₹)"
              onChange={(e) => setAmount(e.target.value)}
            />
            <button className="light">{offer ? 'Revise quote' : 'Offer price'}</button>
          </form>
        </>
      )}
      {done && j.mine && !j.rating && (
        <div className="row wrap">
          Rate your partner
          {[1, 2, 3, 4, 5].map((stars) => (
            <button className="light" key={stars} onClick={() => send('rate', { stars })}>
              {stars}★
            </button>
          ))}
        </div>
      )}
      {j.rating && <strong>Partner rating · {j.rating}/5</strong>}
      {done && paymentsEnabled && j.mine && j.agreed && !j.paid && j.paymentStatus !== 'captured' && (
        <button className="go" disabled={busy || paying} onClick={payNow}>
          {paying ? 'Processing payment…' : `Pay ₹${j.agreed}`}
        </button>
      )}
      {done && demo && !paymentsEnabled && j.mine && j.agreed && !j.paid && (
        <button className="go" onClick={() => send('pay')}>
          Simulate payment · ₹{j.agreed}
        </button>
      )}
      {(j.paid || j.paymentStatus === 'captured') && (
        <small>
          {demo && !paymentsEnabled ? 'Demo receipt' : 'Payment captured'} · ₹{j.paid?.gross ?? j.agreed} total · ₹{j.paid?.fee ?? 0} fee · ₹{j.paid?.net ?? j.agreed} partner payout
        </small>
      )}
    </fieldset>
  );
}

function LiveLocation({ job }: { job: Job }) {
  const gps = useGps('share', true, job.id);
  const point = job.partnerGps;
  const expires = point?.expires;
  const [map, showMap] = useState(false);
  const [activeUntil, setActiveUntil] = useState<number>();
  useEffect(() => {
    const remaining = (expires ?? 0) - Date.now();
    const check = requestAnimationFrame(() => {
      if (expires && Date.now() < expires) setActiveUntil(expires);
      else showMap(false);
    });
    const timer = setTimeout(() => {
      setActiveUntil(undefined);
      showMap(false);
    }, Math.max(0, remaining));
    return () => { cancelAnimationFrame(check); clearTimeout(timer); };
  }, [expires]);
  return (
    <section className="brief">
      {gps.control}
      <small>
        Share your exact position with {job.mine ? job.name : 'the customer'} while this job is open on this
        screen.
      </small>
      {point && activeUntil === point.expires && (
        <>
          <button className="light" onClick={() => showMap(!map)}>
            {map ? 'Hide map' : 'View live on OpenStreetMap'}
          </button>
          {map && (
            <iframe
              title="Partner position"
              width="100%"
              height="245"
              referrerPolicy="no-referrer"
              src={`https://www.openstreetmap.org/export/embed.html?bbox=${point.lng - 0.008},${point.lat - 0.008},${point.lng + 0.008},${point.lat + 0.008}&layer=mapnik&marker=${point.lat},${point.lng}`}
            />
          )}
          <a
            target="_blank"
            rel="noreferrer"
            href={`https://www.google.com/maps/search/?api=1&query=${point.lat},${point.lng}`}
          >
            View {job.mine ? 'worker' : 'customer'} location on Google Maps ↗
          </a>
        </>
      )}
    </section>
  );
}
