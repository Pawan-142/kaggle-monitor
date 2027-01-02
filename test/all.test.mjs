import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eventKind, pickForStatus, notifText, fmtDuration, fmtAgo, runDurationSec, parseLog } from '../public/shared/monitor.js';
import { authHeader, durationSeconds } from '../src/kaggle.js';
import { encryptPayload, generateVapidKeys, vapidAuthHeader, b64urlDecode, b64urlEncode } from '../src/webpush.js';
import worker, { runChecks } from '../src/worker.js';

// ---------- monitor logic ----------
test('only important events fire', () => {
  const t1 = '2027-01-01T10:00:00.000Z';
  const t2 = '2027-01-01T12:00:00.000Z';
  assert.equal(eventKind(undefined, { status: 'COMPLETE', lastRunTime: t1 }), null, 'first look is silent');
  assert.equal(eventKind({ status: 'RUNNING', lastRunTime: t1 }, { status: 'COMPLETE', lastRunTime: t1 }), 'complete');
  assert.equal(eventKind({ status: 'RUNNING', lastRunTime: t1 }, { status: 'ERROR', lastRunTime: t1 }), 'failed');
  assert.equal(eventKind({ status: 'QUEUED', lastRunTime: t1 }, { status: 'CANCEL_ACKNOWLEDGED', lastRunTime: t1 }), 'stopped');
  assert.equal(eventKind({ status: 'COMPLETE', lastRunTime: t1 }, { status: 'COMPLETE', lastRunTime: t1 }), null, 'no repeat');
  assert.equal(eventKind({ status: 'COMPLETE', lastRunTime: t1 }, { status: 'COMPLETE', lastRunTime: t2 }), 'complete', 'short run between checks');
  assert.equal(eventKind({ status: 'COMPLETE', lastRunTime: t1 }, { status: 'RUNNING', lastRunTime: t2 }), null, 'start is not an alert');
  assert.equal(eventKind({ status: 'RUNNING', lastRunTime: t1 }, { status: 'QUEUED', lastRunTime: t1 }), null);
});

test('picks recent and previously active notebooks', () => {
  const now = Date.parse('2027-01-10T00:00:00Z');
  const ks = [
    { ref: 'u/a', lastRunTime: '2027-01-09T00:00:00Z' },
    { ref: 'u/b', lastRunTime: '2026-11-01T00:00:00Z' },
    { ref: 'u/c', lastRunTime: '2026-10-01T00:00:00Z' },
  ];
  const picked = pickForStatus(ks, { 'u/c': { status: 'RUNNING', lastRunTime: '2026-10-01T00:00:00Z' } }, now);
  assert.deepEqual(picked.map((k) => k.ref), ['u/c', 'u/a']);
});

test('formatting', () => {
  assert.equal(fmtDuration(3725), '1h 2m');
  assert.equal(fmtDuration(125), '2m 5s');
  assert.equal(fmtDuration(42), '42s');
  const now = Date.parse('2027-01-01T12:00:00Z');
  assert.equal(fmtAgo('2027-01-01T11:55:00Z', now), '5m ago');
  assert.equal(fmtAgo('2027-01-01T09:00:00Z', now), '3h ago');
  assert.equal(fmtAgo('2027-01-03T12:00:00Z', now), 'in 2d');
  assert.equal(runDurationSec('2027-01-01T11:00:00Z', now), 3600);
  const n = notifText('failed', { title: 'My NB', owner: 'me', durationSec: 90, failureMessage: 'OOM' });
  assert.equal(n.title, 'Run failed');
  assert.match(n.body, /My NB \(me\) after 1m 30s\nOOM/);
  assert.equal(durationSeconds('151.500s'), 151.5);
});

test('log parsing', () => {
  const log = JSON.stringify([{ stream_name: 'stdout', time: 1, data: 'a\n' }, { stream_name: 'stderr', time: 2, data: 'b\n' }]);
  assert.equal(parseLog(log), 'a\nb');
  assert.equal(parseLog('plain text'), 'plain text');
});

test('auth header by key type', () => {
  assert.equal(authHeader('alice', 'KGAT_0123456789abcdef0123456789abcdef'), 'Bearer KGAT_0123456789abcdef0123456789abcdef');
  assert.equal(authHeader('alice', 'deadbeef'), 'Basic ' + Buffer.from('alice:deadbeef').toString('base64'));
});

// ---------- web push crypto ----------
async function decryptPayload(body, uaKeyPair, authSecret) {
  const salt = body.slice(0, 16);
  const idlen = body[20];
  const asPublic = body.slice(21, 21 + idlen);
  const ct = body.slice(21 + idlen);
  const uaPublic = new Uint8Array(await crypto.subtle.exportKey('raw', uaKeyPair.publicKey));
  const asKey = await crypto.subtle.importKey('raw', asPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: asKey }, uaKeyPair.privateKey, 256));
  const hmac = async (k, d) => new Uint8Array(await crypto.subtle.sign('HMAC', await crypto.subtle.importKey('raw', k, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']), d));
  const te = new TextEncoder();
  const cat = (...a) => Uint8Array.from(a.flatMap((x) => [...x]));
  const ikm = await hmac(await hmac(authSecret, shared), cat(te.encode('WebPush: info\0'), uaPublic, asPublic, [1]));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, cat(te.encode('Content-Encoding: aes128gcm\0'), [1]))).slice(0, 16);
  const nonce = (await hmac(prk, cat(te.encode('Content-Encoding: nonce\0'), [1]))).slice(0, 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']);
  const pt = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, key, ct));
  assert.equal(pt[pt.length - 1], 2, 'padding delimiter');
  return new TextDecoder().decode(pt.slice(0, -1));
}

async function fakeBrowserSubscription(endpoint = 'https://fcm.googleapis.com/fcm/send/abc123') {
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  return { kp, auth, sub: { endpoint, keys: { p256dh: b64urlEncode(pub), auth: b64urlEncode(auth) } } };
}

test('payload encryption round-trips (RFC 8291)', async () => {
  const { kp, auth, sub } = await fakeBrowserSubscription();
  const body = await encryptPayload('{"title":"hi ✅"}', sub);
  assert.equal(await decryptPayload(body, kp, auth), '{"title":"hi ✅"}');
});

test('VAPID JWT verifies with the public key', async () => {
  const v = await generateVapidKeys();
  const hdr = await vapidAuthHeader('https://fcm.googleapis.com/fcm/send/x', v, 'https://km.example.workers.dev');
  const m = hdr.match(/^vapid t=([^,]+), k=(.+)$/);
  const [h, c, s] = m[1].split('.');
  const claims = JSON.parse(Buffer.from(b64urlDecode(c)).toString());
  assert.equal(claims.aud, 'https://fcm.googleapis.com');
  assert.equal(claims.sub, 'https://km.example.workers.dev');
  const pub = await crypto.subtle.importKey('raw', b64urlDecode(m[2]), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, b64urlDecode(s), new TextEncoder().encode(`${h}.${c}`));
  assert.ok(ok);
});

// ---------- worker with mocked Kaggle + KV ----------
class MemKV {
  constructor() {
    this.m = new Map();
    this.writes = 0;
  }
  async get(k, type) {
    const v = this.m.get(k);
    if (v == null) return null;
    return type === 'json' ? JSON.parse(v) : v;
  }
  async put(k, v) {
    this.writes++;
    this.m.set(k, v);
  }
  async delete(k) {
    this.m.delete(k);
  }
  async list({ prefix }) {
    return { keys: [...this.m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })) };
  }
}

function fakeKaggle(world) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    const u = String(url);
    if (u.startsWith('https://api.kaggle.com/')) {
      const auth = init.headers.Authorization;
      const user = world.auth[auth];
      if (!user) return new Response(JSON.stringify({ code: 401, message: 'Unauthenticated' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
      const method = u.split('/').pop();
      const body = JSON.parse(init.body);
      let out;
      if (method === 'ListKernels') {
        assert.equal(body.group, 'PROFILE');
        assert.equal(body.sortBy, 'DATE_RUN');
        out = { kernels: world.kernels[user].map((k) => ({ ref: `${user}/${k.slug}`, author: user, slug: k.slug, title: k.title, lastRunTime: k.lastRunTime })) };
      } else if (method === 'GetKernelSessionStatus') {
        const k = world.kernels[user].find((x) => x.slug === body.kernelSlug);
        out = { status: k.status, failureMessage: k.fail || '' };
      } else out = {};
      return new Response(JSON.stringify(out), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (u.startsWith('https://fcm.googleapis.com/')) return new Response('', { status: 201 });
    if (u.startsWith('https://ntfy.sh/')) return new Response('{}', { status: 200 });
    throw new Error('unexpected fetch ' + u);
  };
  return { fetchImpl, calls };
}

test('proxy forwards to Kaggle with the right auth and never stores keys', async () => {
  const world = { auth: { ['Basic ' + Buffer.from('alice:k1').toString('base64')]: 'alice' }, kernels: { alice: [{ slug: 'nb', title: 'NB', lastRunTime: '2027-01-01T00:00:00Z', status: 'RUNNING' }] } };
  const { fetchImpl, calls } = fakeKaggle(world);
  const orig = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    const kv = new MemKV();
    const env = { KV: kv };
    const req = new Request('https://km.example.dev/api/kaggle/GetKernelSessionStatus', {
      method: 'POST',
      headers: { 'X-Kaggle-Username': 'alice', 'X-Kaggle-Key': 'k1' },
      body: JSON.stringify({ userName: 'alice', kernelSlug: 'nb' }),
    });
    const res = await worker.fetch(req, env, { waitUntil() {} });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'RUNNING', failureMessage: '' });
    assert.equal(calls[0].url, 'https://api.kaggle.com/v1/kernels.KernelsApiService/GetKernelSessionStatus');
    assert.equal(kv.m.size, 0, 'nothing stored');

    const bad = await worker.fetch(new Request('https://km.example.dev/api/kaggle/ListKernels', { method: 'POST', headers: { 'X-Kaggle-Username': 'alice', 'X-Kaggle-Key': 'wrong' }, body: '{}' }), env, { waitUntil() {} });
    assert.equal(bad.status, 401);
    assert.match((await bad.json()).message, /rejected/);

    const blocked = await worker.fetch(new Request('https://km.example.dev/api/kaggle/SaveKernel', { method: 'POST', headers: { 'X-Kaggle-Key': 'k1' }, body: '{}' }), env, { waitUntil() {} });
    assert.equal(blocked.status, 400, 'write methods are not proxied');
  } finally {
    globalThis.fetch = orig;
  }
});

test('alerts: register, silent first look, then alert once on complete and on fail', async () => {
  const token = 'KGAT_0123456789abcdef0123456789abcdef';
  const world = {
    auth: { ['Basic ' + Buffer.from('alice:k1').toString('base64')]: 'alice', ['Bearer ' + token]: 'bob' },
    kernels: {
      alice: [
        { slug: 'train', title: 'Train', lastRunTime: '2027-01-01T10:00:00.000Z', status: 'RUNNING' },
        { slug: 'old', title: 'Old', lastRunTime: '2026-06-01T10:00:00.000Z', status: 'COMPLETE' },
      ],
      bob: [{ slug: 'eval', title: 'Eval', lastRunTime: '2027-01-01T11:00:00.000Z', status: 'QUEUED' }],
    },
  };
  const { fetchImpl, calls } = fakeKaggle(world);
  const kv = new MemKV();
  const env = { KV: kv, APP_SECRET: 's3cret-s3cret' };
  const { sub } = await fakeBrowserSubscription();
  const waits = [];
  const ctx = { waitUntil: (p) => waits.push(p) };

  // wrong secret
  let res = await worker.fetch(new Request('https://km.example.dev/api/watch', { method: 'POST', headers: { 'X-App-Secret': 'nope' }, body: '{}' }), env, ctx);
  assert.equal(res.status, 403);

  const orig = globalThis.fetch;
  globalThis.fetch = fetchImpl; // the registration's first look uses global fetch
  try {
    res = await worker.fetch(
      new Request('https://km.example.dev/api/watch', {
        method: 'POST',
        headers: { 'X-App-Secret': 's3cret-s3cret' },
        body: JSON.stringify({ id: 'device12345', subscription: sub, ntfyTopic: 'km-test-topic', accounts: [{ username: 'alice', key: 'k1' }, { username: 'bob', key: token }] }),
      }),
      env,
      ctx,
    );
    assert.equal(res.status, 200);
    await Promise.all(waits);
  } finally {
    globalThis.fetch = orig;
  }
  const now = Date.parse('2027-01-01T12:00:00Z');
  assert.equal(calls.filter((c) => c.url.includes('fcm')).length, 0, 'first look sends nothing');

  // Nothing changed -> nothing sent
  let r = await runChecks(env, { nowMs: now, fetchImpl });
  assert.equal(r.events, 0);

  // alice's run completes, bob's run fails
  world.kernels.alice[0].status = 'COMPLETE';
  world.kernels.bob[0].status = 'ERROR';
  world.kernels.bob[0].fail = 'CUDA out of memory';
  calls.length = 0;
  r = await runChecks(env, { nowMs: now, fetchImpl });
  assert.equal(r.events, 2);
  const pushes = calls.filter((c) => c.url.includes('fcm'));
  assert.equal(pushes.length, 2);
  assert.match(pushes[0].init.headers.Authorization, /^vapid t=.+, k=.+/);
  assert.equal(pushes[0].init.headers['Content-Encoding'], 'aes128gcm');
  const ntfy = calls.filter((c) => c.url.startsWith('https://ntfy.sh/')).map((c) => JSON.parse(c.init.body));
  assert.equal(ntfy.length, 2);
  const titles = ntfy.map((n) => n.title).sort();
  assert.deepEqual(titles, ['Run complete', 'Run failed']);
  const failed = ntfy.find((n) => n.title === 'Run failed');
  assert.match(failed.message, /Eval \(bob\) after 1h 0m\nCUDA out of memory/);
  assert.equal(failed.click, 'https://www.kaggle.com/code/bob/eval');
  assert.equal(calls.filter((c) => c.url.includes('kernelSlug') || (c.init?.body || '').includes('"old"')).length, 0, 'old notebook not polled');

  // No repeats
  calls.length = 0;
  r = await runChecks(env, { nowMs: now + 300000, fetchImpl });
  assert.equal(r.events, 0);

  // event log readable by the app
  res = await worker.fetch(new Request('https://km.example.dev/api/watch/events?id=device12345', { headers: { 'X-App-Secret': 's3cret-s3cret' } }), env, ctx);
  const ev = await res.json();
  assert.equal(ev.events.length, 2);
  assert.ok(!JSON.stringify(ev).includes('k1') && !JSON.stringify(ev).includes(token), 'keys not in event log');

  // Status endpoint does not echo keys
  res = await worker.fetch(new Request('https://km.example.dev/api/watch?id=device12345', { headers: { 'X-App-Secret': 's3cret-s3cret' } }), env, ctx);
  const st = await res.json();
  assert.deepEqual(st.accounts, ['alice', 'bob']);
  assert.ok(!JSON.stringify(st).includes(token));

  // Turning off deletes everything for the device
  res = await worker.fetch(new Request('https://km.example.dev/api/watch?id=device12345', { method: 'DELETE', headers: { 'X-App-Secret': 's3cret-s3cret' } }), env, ctx);
  assert.equal(res.status, 200);
  assert.deepEqual([...kv.m.keys()].filter((k) => k.includes('device12345')), []);
});

test('expired push subscription is dropped', async () => {
  const world = { auth: { ['Basic ' + Buffer.from('a:k').toString('base64')]: 'a' }, kernels: { a: [{ slug: 'x', title: 'X', lastRunTime: '2027-01-01T10:00:00Z', status: 'RUNNING' }] } };
  const base = fakeKaggle(world);
  const fetchImpl = async (u, i) => (String(u).includes('fcm') ? new Response('', { status: 410 }) : base.fetchImpl(u, i));
  const kv = new MemKV();
  const { sub } = await fakeBrowserSubscription();
  await kv.put('watch:dev000001', JSON.stringify({ accounts: [{ username: 'a', key: 'k' }], subscription: sub, origin: 'https://km.example.dev' }));
  const env = { KV: kv, APP_SECRET: 'x' };
  await runChecks(env, { nowMs: Date.parse('2027-01-01T11:00:00Z'), fetchImpl });
  world.kernels.a[0].status = 'COMPLETE';
  await runChecks(env, { nowMs: Date.parse('2027-01-01T11:05:00Z'), fetchImpl });
  const w = await kv.get('watch:dev000001', 'json');
  assert.equal(w.subscription, null);
});

test('no APP_SECRET: first phone claims an owner key, others are refused', async () => {
  const kv = new MemKV();
  const env = { KV: kv };
  const ctx = { waitUntil() {} };
  const { sub } = await fakeBrowserSubscription();
  const body = JSON.stringify({ id: 'phoneone123', subscription: sub, accounts: [{ username: 'a', key: 'k' }] });
  const orig = globalThis.fetch;
  globalThis.fetch = async () => new Response('{"kernels":[]}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  try {
    let cfg = await (await worker.fetch(new Request('https://km.example.dev/api/config'), env, ctx)).json();
    assert.equal(cfg.secretMode, 'open');
    let res = await worker.fetch(new Request('https://km.example.dev/api/watch', { method: 'POST', body }), env, ctx);
    assert.equal(res.status, 200);
    const { ownerKey } = await res.json();
    assert.ok(ownerKey && ownerKey.length >= 30);
    cfg = await (await worker.fetch(new Request('https://km.example.dev/api/config'), env, ctx)).json();
    assert.equal(cfg.secretMode, 'claimed');
    res = await worker.fetch(new Request('https://km.example.dev/api/watch', { method: 'POST', body: body.replace('phoneone123', 'strangerphone') }), env, ctx);
    assert.equal(res.status, 403, 'second phone without the key is refused');
    res = await worker.fetch(new Request('https://km.example.dev/api/watch?id=phoneone123', { headers: { 'X-App-Secret': ownerKey } }), env, ctx);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).on, true);
  } finally {
    globalThis.fetch = orig;
  }
});

test('encrypted sync: store, fetch with the right secret only, delete', async () => {
  const kv = new MemKV();
  const env = { KV: kv };
  const ctx = { waitUntil() {} };
  const id = 'a'.repeat(32);
  const secret = 'b'.repeat(32);
  const blob = { app: 'kaggle-monitor', v: 1, lock: { salt: 'c2FsdA==', check: { iv: 'x', ct: 'y' } }, vault: { iv: 'i', ct: 'encrypted' } };
  const call = (method, sec, body) =>
    worker.fetch(new Request(`https://km.example.dev/api/sync/${id}`, { method, headers: { 'X-Sync-Secret': sec }, body: body ? JSON.stringify(body) : undefined }), env, ctx);
  assert.equal((await call('GET', secret)).status, 404, 'nothing yet');
  assert.equal((await call('PUT', secret, { blob })).status, 200);
  const stored = JSON.parse(kv.m.get('sync:' + id));
  assert.ok(!JSON.stringify(stored).includes(secret), 'secret itself is not stored');
  const got = await (await call('GET', secret)).json();
  assert.deepEqual(got.blob, blob);
  assert.equal((await call('GET', 'c'.repeat(32))).status, 404, 'wrong secret cannot read');
  assert.equal((await call('PUT', 'c'.repeat(32), { blob })).status, 404, 'wrong secret cannot overwrite');
  assert.equal((await call('DELETE', secret)).status, 200);
  assert.equal(kv.m.has('sync:' + id), false);
});

test('sync ids come from name and password only', async () => {
  const { syncIds } = await import('../public/lock.js');
  const a = await syncIds('Pawan', 'secret12');
  const b = await syncIds(' pawan ', 'secret12');
  const c = await syncIds('Pawan', 'other-pass');
  assert.deepEqual(a, b, 'name is case and space insensitive');
  assert.notEqual(a.id, c.id);
  assert.match(a.id, /^[a-f0-9]{32}$/);
  assert.match(a.secret, /^[a-f0-9]{32}$/);
});
