import { useEffect, useState } from 'react';
import {
  Alert,
  Image,
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import * as Location from 'expo-location';
import * as Picker from 'expo-image-picker';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import { api } from '../api';
import { useAuth } from '../context/AuthContext';

type Point = { lat: number; lng: number };
type Job = {
  id: string;
  mine: boolean;
  state: string;
  text: string;
  area: string;
  name?: string;
  agreed?: number;
  paid?: { gross: number; fee: number; net: number };
  paymentStatus?: string;
  offer?: { customer: boolean; revision: string; amount: number };
  rating?: number;
  tasks?: { label: string; checked: boolean; replacement?: string }[];
  messages: { by: string; text: string }[];
  partnerGps?: Point & { expires: number };
  sampleCount: number;
  choice?: number;
  hasPhoto: boolean;
  budget?: number;
  km?: number;
};
type Options = {
  categories: { id: string; name: string }[];
  areas: string[];
  visionEnabled: boolean;
  local?: boolean;
  paymentsEnabled?: boolean;
  paymentProvider?: string | null;
};
function Button({ title, press }: { title: string; press: () => void }) {
  return (
    <Pressable accessibilityRole="button" style={styles.button} onPress={press}>
      <Text style={styles.buttonText}>{title}</Text>
    </Pressable>
  );
}
function failed(e: unknown) {
  Alert.alert('ShoporA', e instanceof Error ? e.message : 'Please try again.');
}
async function position() {
  const permission = await Location.requestForegroundPermissionsAsync();
  if (!permission.granted) throw Error('Location unavailable. Choose an area instead.');
  const { coords } = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
  return { lat: coords.latitude, lng: coords.longitude };
}

function LiveButton({ jobId }: { jobId?: string }) {
  const [sharing, share] = useState(false);
  const focused = useIsFocused();
  useEffect(() => {
    if (!sharing || !focused) {
      share(false);
      return;
    }
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const send = async () => {
      try {
        const fix = await position();
        if (stopped) return;
        await api.market('/gps', { jobId, fix });
        if (!stopped) timer = setTimeout(send, 15000);
        else await api.market('/gps', { jobId, fix: null });
      } catch (e) {
        if (!stopped) {
          share(false);
          failed(e);
        }
      }
    };
    send();
    return () => {
      stopped = true;
      clearTimeout(timer);
      api.market('/gps', { jobId, fix: null }).catch(() => {});
    };
  }, [sharing, focused, jobId]);
  return (
    <Button
      title={sharing ? 'Stop GPS' : jobId ? 'Share exact GPS with partner' : 'Match by live GPS'}
      press={() => share(!sharing)}
    />
  );
}

function Tracking({ job: j, refresh, paymentsEnabled }: { job: Job; refresh: () => Promise<void>; paymentsEnabled?: boolean }) {
  const [message, setMessage] = useState('');
  const [price, setPrice] = useState('');
  const [paying, setPaying] = useState(false);
  const [samples, setSamples] = useState<string[]>([]);
  const [reference, setReference] = useState<string>();
  const active = ['accepted', 'travelling'].includes(j.state);
  useEffect(() => {
    if (active && (j.sampleCount || j.hasPhoto))
      api
        .market('/photos/' + j.id)
        .then((r) => {
          setSamples(r.samples);
          setReference(r.photo);
        })
        .catch(failed);
  }, [active, j.id, j.sampleCount, j.hasPhoto]);
  async function act(type: string, extra: object = {}) {
    try {
      await api.market('/jobs/' + j.id, { type, ...extra });
      if (type === 'message' || type === 'add') setMessage('');
      await refresh();
    } catch (e) {
      failed(e);
    }
  }
  async function payNow() {
    if (paying || !j.agreed) return;
    setPaying(true);
    try {
      const order = await api.payments.createOrder({ jobId: j.id, idempotencyKey: `job-${j.id}` });
      if (order.provider === 'razorpay') {
        Alert.alert('Payment', 'Razorpay checkout is not embedded in this build yet. Complete payment from the web checkout, then pull to refresh.');
        return;
      }
      if (order.mock) {
        await api.payments.verify({
          providerOrderId: order.mock.providerOrderId,
          providerPaymentId: order.mock.providerPaymentId,
          signature: order.mock.signature,
        });
        Alert.alert('ShoporA', 'Payment captured.');
        await refresh();
      }
    } catch (e) {
      failed(e);
    } finally {
      setPaying(false);
    }
  }
  const offer = j.offer;
  const gps = j.partnerGps;
  return (
    <View style={styles.card}>
      <Text style={styles.title}>
        {j.name || 'Request'} · {j.state}
      </Text>
      <Text>
        {j.area} · {j.text}
      </Text>
      {!!j.budget && <Text>Budget ₹{j.budget}</Text>}
      {!j.mine && j.state === 'open' && (
        <View style={styles.row}>
          <Text>{j.km} km</Text>
          <Button title="Accept job" press={() => act('accept')} />
          <Button title="Skip" press={() => act('skip')} />
        </View>
      )}
      {j.agreed && <Text>Agreed price ₹{j.agreed}</Text>}
      {active && (
        <>
          {gps && gps.expires > Date.now() && (
            <Button
              title="View partner on Maps"
              press={() =>
                Linking.openURL(`https://www.google.com/maps/search/?api=1&query=${gps.lat},${gps.lng}`)
              }
            />
          )}
          <LiveButton jobId={j.id} />
          {reference && <Image source={{ uri: reference }} style={styles.photo} />}
          {!j.mine && j.state === 'accepted' && <Button title="On the way" press={() => act('travel')} />}
          {j.tasks?.map((task, index) => (
            <View key={index} style={styles.row}>
              <Text>
                {task.checked ? '✓' : '○'} {task.label}
              </Text>
              {task.replacement && (
                <>
                  <Text>Instead: {task.replacement}</Text>
                  {j.mine &&
                    ['approve', 'reject'].map((type) => (
                      <Button
                        title={type}
                        key={type}
                        press={() => act(type, { index, label: task.replacement })}
                      />
                    ))}
                </>
              )}
              {!j.mine && !task.replacement && (
                <>
                  <Button
                    title={task.checked ? 'Undo' : 'Check'}
                    press={() => act('check', { index, checked: !task.checked })}
                  />
                  {!task.checked && !!message.trim() && (
                    <Button
                      title={`Suggest ${message}`}
                      press={() => act('substitute', { index, label: message })}
                    />
                  )}
                </>
              )}
            </View>
          ))}
          {samples.map((uri, index) => (
            <View key={index}>
              <Image source={{ uri }} style={styles.photo} />
              {j.mine ? (
                <Button
                  title={j.choice === index ? 'Selected' : 'Select this option'}
                  press={() => act('choose', { index })}
                />
              ) : (
                <Text>{j.choice === index ? 'Selected' : 'Option'}</Text>
              )}
            </View>
          ))}
          {offer && (
            <View style={styles.row}>
              <Text>Quote ₹{offer.amount}</Text>
              {offer.customer !== j.mine && (
                <Button title="Agree" press={() => act('agree', { revision: offer.revision })} />
              )}
              <Button
                title={offer.customer === j.mine ? 'Withdraw' : 'Reject'}
                press={() => act('reject', { revision: offer.revision })}
              />
            </View>
          )}
          {!j.agreed && (
            <>
              <TextInput
                style={styles.input}
                keyboardType="number-pad"
                placeholder="Your price (₹)"
                value={price}
                onChangeText={setPrice}
              />
              <Button title="Offer price" press={() => act('quote', { amount: Number(price) })} />
            </>
          )}
          {j.messages.map((m, i) => (
            <Text key={i}>
              {m.by}: {m.text}
            </Text>
          ))}
          <TextInput
            style={styles.input}
            placeholder={j.mine ? 'Message or new item' : 'Message or suggested replacement'}
            value={message}
            onChangeText={setMessage}
          />
          <View style={styles.row}>
            <Button title="Send" press={() => act('message', { message })} />
            {j.mine && <Button title="Add item" press={() => act('add', { label: message })} />}
            <Button title="Mark complete" press={() => act('done')} />
          </View>
        </>
      )}
      {(active || (j.mine && j.state === 'open')) && (
        <Button
          title="Cancel request"
          press={() =>
            Alert.alert('Cancel this request?', j.text, [
              { text: 'Keep' },
              { text: 'Cancel request', onPress: () => act('cancel') },
            ])
          }
        />
      )}
      {j.mine && j.state === 'done' && !j.rating && (
        <View style={styles.row}>
          {[1, 2, 3, 4, 5].map((stars) => (
            <Button key={stars} title={`${stars}★`} press={() => act('rate', { stars })} />
          ))}
        </View>
      )}
      {j.mine && j.state === 'done' && paymentsEnabled && j.agreed && !j.paid && j.paymentStatus !== 'captured' && (
        <Button title={paying ? 'Processing payment…' : `Pay ₹${j.agreed}`} press={() => void payNow()} />
      )}
      {(j.paid || j.paymentStatus === 'captured') && (
        <Text>Payment captured · ₹{j.paid?.gross ?? j.agreed} total · ₹{j.paid?.fee ?? 0} fee · ₹{j.paid?.net ?? j.agreed} partner payout</Text>
      )}
    </View>
  );
}

export default function MarketScreen() {
  const { user, signOut } = useAuth();
  const [work, setWork] = useState(user?.role === 'provider');
  const [profile, setProfile] = useState<{ name: string; verified: boolean; area: string }>();
  const [name, setName] = useState('');
  const [skills, setSkills] = useState<string[]>([]);
  const [base, setBase] = useState('Indiranagar');
  const [options, setOptions] = useState<Options>({ categories: [], areas: [], visionEnabled: false });
  const [jobs, setJobs] = useState<Job[]>([]);
  const [text, setText] = useState('');
  const [category, setCategory] = useState('');
  const [area, setArea] = useState('Indiranagar');
  const [budget, setBudget] = useState('');
  const [list, setList] = useState('');
  const [photo, setPhoto] = useState('');
  const [pin, setPin] = useState<Point>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const focused = useIsFocused();
  async function refresh() {
    const board = await api.market('');
    setJobs(board.feed);
    setProfile(board.self);
    setProblem('');
  }
  useEffect(() => {
    if (!focused) return;
    api.market('/options').then(setOptions).catch(failed);
    const poll = () => refresh().catch(() => setProblem('Reconnecting to ShoporA…'));
    poll();
    const timer = setInterval(poll, 5000);
    return () => clearInterval(timer);
  }, [focused]);
  async function run(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      failed(e);
    } finally {
      setBusy(false);
    }
  }
  async function photoInput() {
    const result = await Picker.launchImageLibraryAsync({ mediaTypes: ['images'] });
    if (result.canceled) return;
    const asset = result.assets[0];
    const context = ImageManipulator.manipulate(asset.uri);
    context.resize(asset.width > asset.height ? { width: 800 } : { height: 800 });
    const ref = await context.renderAsync();
    const picture = await ref.saveAsync({ format: SaveFormat.JPEG, compress: 0.6, base64: true });
    if (!picture.base64 || picture.base64.length > 279900) throw Error('Crop your photo and retry.');
    setPhoto('data:image/jpeg;base64,' + picture.base64);
  }
  async function review() {
    const data = await api.market('/interpret', { text });
    setCategory(data.id);
    setBudget(data.budget ? String(data.budget) : '');
    if (data.area) setArea(data.area);
    setList(
      data.highlights
        .split(' · ')
        .filter((v: string) => v.includes(' × '))
        .join('\n'),
    );
  }
  async function submit() {
    await api.market('/jobs', {
      text,
      area,
      category,
      pin,
      photo: photo || undefined,
      budget: budget ? Number(budget) : undefined,
      list: list.split('\n').filter((v) => v.trim()),
    });
    setText('');
    setCategory('');
    setPhoto('');
    setPin(undefined);
    await refresh();
  }
  return (
    <ScrollView contentContainerStyle={styles.page} keyboardShouldPersistTaps="handled">
      <View style={styles.row}>
        <Button title={work ? 'Shop' : 'Find work'} press={() => setWork(!work)} />
        <Button title="Sign out" press={signOut} />
      </View>
      {work ? (
        <View style={styles.card}>
          <Text style={styles.title}>{profile ? `${profile.name} · ${profile.area}` : 'Apply to work'}</Text>
          {profile?.verified ? (
            <LiveButton />
          ) : profile ? (
            <>
              <Text>Pending verification</Text>
              {options.local && (
                <Button
                  title="Simulate approval · demo"
                  press={() =>
                    run(async () => {
                      await api.market('/simulate', {});
                      await refresh();
                    })
                  }
                />
              )}
            </>
          ) : (
            <>
              <TextInput
                style={styles.input}
                placeholder="Name or store"
                value={name}
                onChangeText={setName}
              />
              <Text>Base area · {base}</Text>
              <ScrollView horizontal>
                {options.areas.map((a) => (
                  <Button key={a} title={a} press={() => setBase(a)} />
                ))}
              </ScrollView>
              <Text>Select services · {skills.length} selected</Text>
              <ScrollView horizontal>
                {options.categories.map((c) => (
                  <Button
                    key={c.id}
                    title={(skills.includes(c.id) ? '✓ ' : '') + c.name}
                    press={() =>
                      setSkills(skills.includes(c.id) ? skills.filter((s) => s !== c.id) : [...skills, c.id])
                    }
                  />
                ))}
              </ScrollView>
              <Button
                title="Submit for verification"
                press={() =>
                  run(async () => {
                    await api.market('/apply', { name, area: base, skills });
                    await refresh();
                  })
                }
              />
            </>
          )}
        </View>
      ) : (
        <View style={styles.card}>
          <Text style={styles.title}>{category ? 'Review your request' : 'What do you need?'}</Text>
          <TextInput
            style={styles.input}
            placeholder="Bring milk and bread…"
            value={text}
            multiline
            maxLength={1800}
            onChangeText={(v) => {
              setText(v);
              setCategory('');
            }}
          />
          {photo && (
            <>
              <Image source={{ uri: photo }} style={styles.photo} />
              <Text>Visible to the partner after acceptance.</Text>
            </>
          )}
          {!category && (
            <View style={styles.row}>
              <Button
                title={photo ? 'Remove photo' : 'Add photo'}
                press={() => (photo ? setPhoto('') : run(photoInput))}
              />
              {photo && options.visionEnabled && (
                <Button
                  title="Read with OpenAI"
                  press={() =>
                    run(async () => {
                      const r = await api.market('/describe', { image: photo });
                      setText((t) => `${t} ${r.draft}`.trim());
                    })
                  }
                />
              )}
            </View>
          )}
          {category && (
            <>
              <Text>
                {options.categories.find((c) => c.id === category)?.name} · {pin ? 'GPS pin' : area}
              </Text>
              <ScrollView horizontal>
                {options.categories.map((c) => (
                  <Button key={c.id} title={c.name} press={() => setCategory(c.id)} />
                ))}
              </ScrollView>
              <Button
                title={pin ? 'Use saved area' : 'Use GPS here'}
                press={() => (pin ? setPin(undefined) : run(async () => setPin(await position())))}
              />
              {!pin && (
                <ScrollView horizontal>
                  {options.areas.map((a) => (
                    <Button key={a} title={a} press={() => setArea(a)} />
                  ))}
                </ScrollView>
              )}
              <TextInput
                style={styles.input}
                placeholder="Budget in ₹"
                keyboardType="number-pad"
                value={budget}
                onChangeText={setBudget}
              />
              <TextInput
                style={styles.input}
                placeholder="One item or step per line"
                multiline
                value={list}
                onChangeText={setList}
              />
            </>
          )}
          <Button
            title={busy ? 'Please wait…' : category ? 'Send to nearby partners' : 'Review request'}
            press={() => run(category ? submit : review)}
          />
        </View>
      )}
      <Text style={styles.title}>{work ? 'Work feed' : 'My requests'}</Text>
      {problem && <Text>{problem}</Text>}
      {jobs
        .filter((job) => job.mine !== work)
        .map((job) => (
          <Tracking key={job.id} job={job} refresh={refresh} paymentsEnabled={Boolean(options.paymentsEnabled)} />
        ))}
    </ScrollView>
  );
}
const styles = StyleSheet.create({
  page: { padding: 16, gap: 16, backgroundColor: '#e2f5ec' },
  card: { padding: 18, gap: 12, backgroundColor: 'white', borderRadius: 18 },
  title: { fontSize: 20, fontWeight: '700', color: '#123829' },
  row: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 },
  input: { padding: 12, borderRadius: 12, backgroundColor: '#eff6f2', fontSize: 16, color: '#17372c' },
  button: { backgroundColor: '#076249', borderRadius: 12, padding: 10, marginRight: 4, alignItems: 'center' },
  buttonText: { color: 'white', fontWeight: '600' },
  photo: { height: 160, resizeMode: 'contain' },
});
