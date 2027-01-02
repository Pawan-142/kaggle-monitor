import { kaggleCall, ALLOWED_METHODS, KaggleError } from './kaggle.js';
import { checkAccount } from './checker.js';
import { generateVapidKeys, sendWebPush } from './webpush.js';
import { notifText, KIND_TEXT } from '../public/shared/monitor.js';

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });

function safeEqual(a, b) {
  a = String(a || '');
  b = String(b || '');
  if (!a || !b || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

async function sha256Hex(text) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return Array.from(d, (x) => x.toString(16).padStart(2, '0')).join('');
}

function alertsReady(env) {
  return !!env.KV;
}

function randomToken() {
  const b = crypto.getRandomValues(new Uint8Array(24));
  let bin = '';
  for (const x of b) bin += String.fromCharCode(x);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Who may set up alerts: APP_SECRET if you set one; otherwise the first phone to turn
// alerts on gets an owner key (kept in KV and in that phone's app), and later calls need it.
async function authorize(req, env, { mayClaim = false } = {}) {
  if (!alertsReady(env)) return { ok: false };
  const sent = req.headers.get('X-App-Secret') || '';
  if (env.APP_SECRET) return { ok: safeEqual(sent, env.APP_SECRET) };
  const owner = await env.KV.get('owner_key');
  if (owner) return { ok: safeEqual(sent, owner) };
  if (!mayClaim) return { ok: false };
  const key = randomToken();
  await env.KV.put('owner_key', key);
  return { ok: true, claimed: key };
}

export async function getVapid(env) {
  let v = await env.KV.get('vapid', 'json');
  if (!v) {
    v = await generateVapidKeys();
    await env.KV.put('vapid', JSON.stringify(v));
  }
  return v;
}

function cleanAccounts(list) {
  return (Array.isArray(list) ? list : [])
    .filter((a) => a && a.username && a.key)
    .slice(0, 5)
    .map((a) => ({ username: String(a.username).trim().slice(0, 64), key: String(a.key).trim().slice(0, 128) }));
}

const validId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(id);

// Send one event to every channel the device set up. Returns false if the push subscription is gone.
export async function deliver(watch, ev, vapid, fetchImpl = fetch) {
  const { title, body, tag } = notifText(ev.kind, ev);
  let alive = true;
  if (watch.subscription) {
    try {
      const r = await sendWebPush(
        watch.subscription,
        { title, body, url: ev.url, tag: `${ev.ref}:${ev.lastRunTime}` },
        vapid,
        watch.origin || 'https://example.com',
        fetchImpl,
      );
      if (r.gone) alive = false;
    } catch {
      /* ignore one failed push */
    }
  }
  if (watch.ntfyTopic) {
    try {
      await fetchImpl(watch.ntfyServer || 'https://ntfy.sh/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          topic: watch.ntfyTopic,
          title: KIND_TEXT[ev.kind].title,
          message: body,
          tags: [tag],
          priority: ev.kind === 'complete' ? 4 : 5,
          click: ev.url,
        }),
      });
    } catch {
      /* ignore */
    }
  }
  return alive;
}

// One full pass: every registered device, every account on it.
export async function runChecks(env, { nowMs = Date.now(), fetchImpl = fetch, only } = {}) {
  if (!env.KV) return { devices: 0, events: 0 };
  const listed = await env.KV.list({ prefix: 'watch:' });
  const ids = listed.keys.map((k) => k.name.slice(6)).filter((id) => !only || id === only);
  const budget = { left: 45 };
  let total = 0;
  let vapid = null;
  for (const id of ids) {
    const watch = await env.KV.get('watch:' + id, 'json');
    if (!watch) continue;
    const prev = (await env.KV.get('state:' + id, 'json')) || {};
    const next = {};
    const events = [];
    const errors = {};
    for (const acct of watch.accounts || []) {
      const r = await checkAccount(acct, prev[acct.username], { nowMs, fetchImpl, budget });
      next[acct.username] = r.state;
      events.push(...r.events);
      if (r.error) errors[acct.username] = r.error;
    }
    if (JSON.stringify(next) !== JSON.stringify(prev)) await env.KV.put('state:' + id, JSON.stringify(next));
    if (events.length) {
      vapid = vapid || (await getVapid(env));
      let alive = true;
      for (const ev of events) alive = (await deliver(watch, ev, vapid, fetchImpl)) && alive;
      if (!alive) {
        watch.subscription = null;
        await env.KV.put('watch:' + id, JSON.stringify(watch));
      }
      const log = (await env.KV.get('events:' + id, 'json')) || [];
      await env.KV.put('events:' + id, JSON.stringify([...events.reverse(), ...log].slice(0, 60)));
      total += events.length;
    }
    const meta = { lastCheck: new Date(nowMs).toISOString(), errors };
    const oldMeta = await env.KV.get('meta:' + id, 'json');
    // Keep KV writes low (free plan: 1,000/day): only write when errors change or every ~hour.
    if (!oldMeta || JSON.stringify(oldMeta.errors) !== JSON.stringify(errors) || nowMs - Date.parse(oldMeta.lastCheck) > 55 * 60 * 1000) {
      await env.KV.put('meta:' + id, JSON.stringify(meta));
    }
  }
  return { devices: ids.length, events: total };
}

async function handleApi(req, env, ctx, url) {
  const path = url.pathname;

  if (path === '/api/health') return json({ ok: true });

  if (path === '/api/config') {
    const ready = alertsReady(env);
    return json({
      alerts: ready,
      secretMode: env.APP_SECRET ? 'app_secret' : ready && (await env.KV.get('owner_key')) ? 'claimed' : 'open',
      vapidPublicKey: ready ? (await getVapid(env)).publicKey : null,
    });
  }

  // Read-only proxy to Kaggle. Credentials come from the app on each call and are not stored.
  const m = path.match(/^\/api\/kaggle\/([A-Za-z]+)$/);
  if (m) {
    if (req.method !== 'POST') return json({ message: 'POST only' }, 405);
    const method = m[1];
    if (!ALLOWED_METHODS.has(method)) return json({ message: 'Method not allowed' }, 400);
    const username = req.headers.get('X-Kaggle-Username') || '';
    const key = req.headers.get('X-Kaggle-Key') || '';
    if (!key) return json({ message: 'Missing Kaggle key' }, 401);
    let body = {};
    try {
      body = await req.json();
    } catch {
      body = {};
    }
    try {
      const data = await kaggleCall(method, body, { username, key });
      return json(data);
    } catch (e) {
      const status = e instanceof KaggleError && e.status >= 400 && e.status < 600 ? e.status : 502;
      return json({ message: e.message || 'Kaggle request failed' }, status);
    }
  }

  // End-to-end encrypted sync of the app login and saved accounts.
  // The phone sends only ciphertext; the id and secret come from the user's name and password.
  const sm = path.match(/^\/api\/sync\/([a-f0-9]{32})$/);
  if (sm) {
    if (!env.KV) return json({ message: 'Sync needs the KV storage on your server.' }, 503);
    const key = 'sync:' + sm[1];
    const secret = req.headers.get('X-Sync-Secret') || '';
    if (!/^[a-f0-9]{32}$/.test(secret)) return json({ message: 'Bad sync secret' }, 400);
    const secretHash = await sha256Hex(secret);
    const cur = await env.KV.get(key, 'json');
    if (cur && !safeEqual(cur.secretHash, secretHash)) return json({ message: 'No saved account matches that name and password.' }, 404);
    if (req.method === 'GET') {
      if (!cur) return json({ message: 'No saved account matches that name and password.' }, 404);
      return json({ blob: cur.blob, updatedAt: cur.updatedAt });
    }
    if (req.method === 'PUT') {
      const text = await req.text();
      if (text.length > 100000) return json({ message: 'Too large' }, 413);
      let b;
      try {
        b = JSON.parse(text);
      } catch {
        return json({ message: 'Bad JSON' }, 400);
      }
      const blob = b && b.blob;
      if (!blob || !blob.lock || !blob.lock.check || !blob.lock.salt) return json({ message: 'Bad sync data' }, 400);
      const updatedAt = new Date().toISOString();
      await env.KV.put(key, JSON.stringify({ secretHash, blob, updatedAt }));
      return json({ ok: true, updatedAt });
    }
    if (req.method === 'DELETE') {
      if (cur) await env.KV.delete(key);
      return json({ ok: true });
    }
    return json({ message: 'Method not allowed' }, 405);
  }

  if (path.startsWith('/api/watch')) {
    if (!alertsReady(env)) return json({ message: 'Background alerts are not set up on the server (KV storage missing).' }, 503);
    const auth = await authorize(req, env, { mayClaim: path === '/api/watch' && req.method === 'POST' });
    if (!auth.ok) return json({ message: env.APP_SECRET ? 'Wrong app secret' : 'Wrong owner key. Use the phone that first turned alerts on, or copy its key.' }, 403);
    const id = url.searchParams.get('id') || '';

    if (path === '/api/watch' && req.method === 'POST') {
      const b = await req.json().catch(() => ({}));
      if (!validId(b.id)) return json({ message: 'Bad device id' }, 400);
      const accounts = cleanAccounts(b.accounts);
      if (!accounts.length) return json({ message: 'Add at least one account' }, 400);
      const sub = b.subscription && b.subscription.endpoint && b.subscription.keys ? b.subscription : null;
      if (sub && !/^https:\/\//.test(sub.endpoint)) return json({ message: 'Bad push endpoint' }, 400);
      const topic = b.ntfyTopic ? String(b.ntfyTopic).trim() : '';
      if (topic && !/^[A-Za-z0-9_-]{6,64}$/.test(topic)) return json({ message: 'ntfy topic: 6-64 letters, digits, - or _' }, 400);
      if (!sub && !topic) return json({ message: 'Turn on phone notifications or add an ntfy topic' }, 400);
      const watch = { accounts, subscription: sub, ntfyTopic: topic, origin: url.origin, updatedAt: new Date().toISOString() };
      await env.KV.put('watch:' + b.id, JSON.stringify(watch));
      // First look is silent: it only records where each run is now.
      ctx.waitUntil(runChecks(env, { only: b.id }));
      return json({ ok: true, accounts: accounts.map((a) => a.username), push: !!sub, ntfy: !!topic, ownerKey: auth.claimed || undefined });
    }

    if (!validId(id)) return json({ message: 'Bad device id' }, 400);

    if (path === '/api/watch' && req.method === 'DELETE') {
      await Promise.all(['watch:', 'state:', 'events:', 'meta:'].map((p) => env.KV.delete(p + id)));
      return json({ ok: true });
    }

    if (path === '/api/watch' && req.method === 'GET') {
      const watch = await env.KV.get('watch:' + id, 'json');
      const meta = await env.KV.get('meta:' + id, 'json');
      return json({
        on: !!watch,
        accounts: watch ? watch.accounts.map((a) => a.username) : [],
        push: !!watch?.subscription,
        ntfy: !!watch?.ntfyTopic,
        meta,
      });
    }

    if (path === '/api/watch/events') {
      return json({ events: (await env.KV.get('events:' + id, 'json')) || [] });
    }

    if (path === '/api/watch/test' && req.method === 'POST') {
      const watch = await env.KV.get('watch:' + id, 'json');
      if (!watch) return json({ message: 'Alerts are off for this phone' }, 404);
      const vapid = await getVapid(env);
      const ev = {
        kind: 'complete',
        ref: 'test/test',
        owner: 'test',
        slug: 'test',
        title: 'Test alert from Kaggle Monitor',
        durationSec: 0,
        lastRunTime: new Date().toISOString(),
        url: url.origin + '/',
      };
      const alive = await deliver(watch, ev, vapid);
      return json({ ok: true, pushStillValid: alive });
    }
  }

  return json({ message: 'Not found' }, 404);
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname.startsWith('/api/')) {
      try {
        return await handleApi(req, env, ctx, url);
      } catch (e) {
        return json({ message: 'Server error' }, 500);
      }
    }
    if (env.ASSETS) return env.ASSETS.fetch(req);
    return new Response('Not found', { status: 404 });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runChecks(env));
  },
};
