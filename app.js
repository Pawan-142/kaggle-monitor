import { statusMeta, fmtAgo, fmtDuration, eventKind, notifText, ACTIVE, TERMINAL, runDurationSec, pickForStatus, parseLog } from './shared/monitor.js?v=16';
import { mockApi, DEMO_ACCOUNTS } from './demo.js?v=16';
import { createLogin, unlock, seal, open as openBox, exportKey, importKey, syncIds, makeBackup, readBackup } from './lock.js?v=16';

// ---------- storage ----------
const LS = {
  get(k, d) {
    try {
      const v = localStorage.getItem('km.' + k);
      return v == null ? d : JSON.parse(v);
    } catch {
      return d;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem('km.' + k, JSON.stringify(v));
    } catch {
      /* storage blocked */
    }
  },
  del(k) {
    try {
      localStorage.removeItem('km.' + k);
    } catch {
      /* storage blocked */
    }
  },
};

const COLORS = ['#20beff', '#f0b43c', '#b57cff', '#3ccf7e', '#ff7a59'];
const DEMO = !!window.__KM_DEMO__ || new URLSearchParams(location.search).has('demo') || LS.get('demo', false);
const NO_SERVER = location.protocol === 'file:' || !!window.__KM_NO_SERVER__;
// Static hosting (GitHub Pages): no server, so the app calls Kaggle straight from the browser.
const DIRECT = !DEMO && !NO_SERVER && (location.hostname.endsWith('.github.io') || new URLSearchParams(location.search).has('direct'));

const S = {
  accounts: DEMO ? DEMO_ACCOUNTS : [],
  key: null, // AES key from the app password, only in memory
  unlocked: DEMO,
  settings: Object.assign({ interval: 60, localAlerts: true, accountFilter: 'all', statusFilter: 'all' }, LS.get('settings', {})),
  data: {}, // accountId -> { kernels, quota, error, loadedAt }
  seen: DEMO ? {} : LS.get('seen', {}), // accountId -> ref -> {status,lastRunTime}
  hist: DEMO ? {} : LS.get('hist', {}), // ref -> [{status,lastRunTime,at,durationSec}]
  loading: false,
  lastLoad: null,
  timer: null,
  search: '',
  config: null,
};
if (!S.settings.deviceId) {
  const b = crypto.getRandomValues(new Uint8Array(12));
  S.settings.deviceId = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  LS.set('settings', S.settings);
}
const saveSettings = () => LS.set('settings', S.settings);
async function saveAccounts() {
  if (DEMO || !S.key) return;
  LS.set('vault', await seal(S.key, S.accounts));
  LS.del('accounts');
  pushSync();
}

// ---------- backup and sync ----------
const HAS_SERVER = !DEMO && !NO_SERVER && !DIRECT;

function currentBackup() {
  return makeBackup(LS.get('lock', null), LS.get('vault', null));
}

async function syncCall(ids, method, body) {
  const r = await fetch('api/sync/' + ids.id, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Sync-Secret': ids.secret },
    body: body ? JSON.stringify(body) : undefined,
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.message || `Sync failed (${r.status})`);
  return d;
}

let pushTimer = null;
function pushSync() {
  const ids = LS.get('sync', null);
  if (!HAS_SERVER || !ids) return;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => syncCall(ids, 'PUT', { blob: currentBackup() }).catch((e) => toast('Sync: ' + e.message, 4000)), 400);
}

function applyBackup(b) {
  if (LS.get('lock', null) && !confirm('Replace the login saved in this browser with the one from the backup?')) return false;
  LS.set('lock', b.lock);
  if (b.vault) LS.set('vault', b.vault);
  else LS.del('vault');
  LS.del('sk');
  SS.del('sk');
  return true;
}
const SS = {
  get: (k) => {
    try {
      return sessionStorage.getItem('km.' + k);
    } catch {
      return null;
    }
  },
  set: (k, v) => {
    try {
      sessionStorage.setItem('km.' + k, v);
    } catch {
      /* blocked */
    }
  },
  del: (k) => {
    try {
      sessionStorage.removeItem('km.' + k);
    } catch {
      /* blocked */
    }
  },
};
const saveSeen = () => !DEMO && LS.set('seen', S.seen);
const saveHist = () => !DEMO && LS.set('hist', S.hist);

// ---------- helpers ----------
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const h = (html) => {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content;
};
function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), ms);
}
const fmtDate = (iso) => {
  const d = new Date(iso);
  return isNaN(d) ? '—' : d.toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
};
const secs = (v) => {
  if (v == null) return null;
  const m = String(v).match(/^(-?\d+(?:\.\d+)?)s$/);
  return typeof v === 'number' ? v : m ? parseFloat(m[1]) : null;
};
const kaggleUrl = (k) => `https://www.kaggle.com/code/${encodeURIComponent(k.owner)}/${encodeURIComponent(k.slug)}`;
const acctById = (id) => S.accounts.find((a) => a.id === id);

async function pool(items, n, fn) {
  const out = [];
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx]).catch((e) => ({ __error: e }));
      }
    }),
  );
  return out;
}

// ---------- API ----------
async function kcall(acct, method, body = {}) {
  if (DEMO) return mockApi(acct, method, body);
  if (NO_SERVER) throw new Error('This copy of the app has no server. Open it from your deployed address.');
  if (DIRECT) return directCall(acct, method, body);
  const r = await fetch('api/kaggle/' + method, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Kaggle-Username': acct.username, 'X-Kaggle-Key': acct.key },
    body: JSON.stringify(body),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.message || `Request failed (${r.status})`);
  return d;
}
function authHeader(username, key) {
  const k = String(key || '').trim();
  if (/^KGAT_/i.test(k)) return 'Bearer ' + k;
  const bytes = new TextEncoder().encode(`${String(username || '').trim()}:${k}`);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return 'Basic ' + btoa(bin);
}

async function directCall(acct, method, body) {
  let r;
  try {
    r = await fetch('https://api.kaggle.com/v1/kernels.KernelsApiService/' + method, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: authHeader(acct.username, acct.key) },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error("Kaggle blocked this request from the browser. The GitHub Pages version can't reach it; the Cloudflare version can.");
  }
  const d = await r.json().catch(() => ({}));
  if (r.status === 401 || d.code === 401) throw new Error('Kaggle rejected the username or API key.');
  if (!r.ok || (typeof d.code === 'number' && d.code >= 400)) throw new Error(d.message || d.error?.message || `Kaggle returned ${r.status}`);
  return d;
}

const listBody = (pageSize = 50) => ({ group: 'PROFILE', sortBy: 'DATE_RUN', pageSize, pageToken: '', user: '', language: 'all', kernelType: 'all', outputType: 'all', search: '', dataset: '', competition: '', parentKernel: '' });

async function serverApi(path, opts = {}) {
  const r = await fetch('api/' + path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', 'X-App-Secret': S.settings.appSecret || '', ...(opts.headers || {}) },
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.message || `Request failed (${r.status})`);
  return d;
}

// ---------- loading ----------
async function loadAccount(acct) {
  const prevSeen = S.seen[acct.id] || {};
  const prevData = S.data[acct.id];
  const [list, quota] = await Promise.all([kcall(acct, 'ListKernels', listBody(50)), kcall(acct, 'GetAcceleratorQuotaStatistics', {}).catch(() => null)]);
  const kernels = (list.kernels || []).map((k) => {
    const ref = k.ref || `${k.author}/${k.slug}`;
    const [owner, slug] = ref.split('/');
    const old = prevData?.kernels?.find((x) => x.ref === ref);
    return { ...k, ref, owner, slug, accountId: acct.id, status: old?.status || 'UNKNOWN', failureMessage: old?.failureMessage || '', checkedAt: old?.checkedAt };
  });
  // Always check the 6 most recent plus anything that ran in the last 14 days or was running.
  const recent = pickForStatus(kernels, prevSeen, Date.now(), { days: 14, max: 20 });
  const toCheck = [...new Set([...kernels.slice(0, 6), ...recent])];
  const results = await pool(toCheck, 4, (k) => kcall(acct, 'GetKernelSessionStatus', { userName: k.owner, kernelSlug: k.slug }));
  const now = Date.now();
  const events = [];
  toCheck.forEach((k, i) => {
    const r = results[i];
    if (!r || r.__error) return;
    k.status = r.status || 'UNKNOWN';
    k.failureMessage = r.failureMessage || '';
    k.checkedAt = new Date(now).toISOString();
    const prev = prevSeen[k.ref];
    const cur = { status: k.status, lastRunTime: k.lastRunTime || '' };
    const kind = eventKind(prev, cur);
    if (kind) events.push({ kind, k });
    if (TERMINAL.has(k.status) && (!prev || prev.lastRunTime !== cur.lastRunTime || !TERMINAL.has(prev.status))) {
      addHistory(k, prev && ACTIVE.has(prev.status) ? runDurationSec(k.lastRunTime, now) : null, now);
    }
    if (ACTIVE.has(k.status)) cur.activeSince = prev?.activeSince && prev.lastRunTime === cur.lastRunTime ? prev.activeSince : new Date(now).toISOString();
    prevSeen[k.ref] = cur;
  });
  S.seen[acct.id] = prevSeen;
  S.data[acct.id] = { kernels, quota, error: null, loadedAt: now };
  return events;
}

function addHistory(k, durationSec, now) {
  const list = S.hist[k.ref] || [];
  if (list[0] && list[0].lastRunTime === k.lastRunTime && list[0].status === k.status) return;
  list.unshift({ status: k.status, lastRunTime: k.lastRunTime, at: new Date(now).toISOString(), durationSec, version: k.currentVersionNumber });
  S.hist[k.ref] = list.slice(0, 15);
}

async function refresh({ quiet = false } = {}) {
  if (S.loading || !S.accounts.length) return;
  S.loading = true;
  $('#refresh').classList.add('spin');
  const all = await Promise.all(
    S.accounts.map((a) =>
      loadAccount(a).catch((e) => {
        S.data[a.id] = { ...(S.data[a.id] || { kernels: [] }), error: e.message };
        return [];
      }),
    ),
  );
  saveSeen();
  saveHist();
  S.lastLoad = Date.now();
  S.loading = false;
  $('#refresh').classList.remove('spin');
  render();
  const events = all.flat();
  for (const ev of events) alertLocal(ev);
  if (!quiet && !events.length && document.visibilityState === 'visible') {
    const errs = S.accounts.filter((a) => S.data[a.id]?.error).length;
    if (errs) toast(`Couldn't reach ${errs} account${errs > 1 ? 's' : ''}`);
  }
  schedule();
}

async function alertLocal({ kind, k }) {
  const n = notifText(kind, { ...k, durationSec: null });
  toast(`${n.title}: ${k.title}`, 4000);
  if (!S.settings.localAlerts || !('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    const opts = { body: n.body, tag: `${k.ref}:${k.lastRunTime}`, data: { url: kaggleUrl(k) }, icon: 'icons/icon-192.png', badge: 'icons/badge-96.png' };
    if (reg) await reg.showNotification(n.title, opts);
    else new Notification(n.title, opts);
  } catch {
    /* ignore */
  }
}

function schedule() {
  clearTimeout(S.timer);
  let sec = Number(S.settings.interval) || 0;
  if (!sec) return;
  // Check more often while something is running.
  const anyActive = Object.values(S.data).some((d) => d.kernels?.some((k) => ACTIVE.has(k.status)));
  if (anyActive) sec = Math.min(sec, 30);
  S.timer = setTimeout(() => {
    if (document.visibilityState === 'visible') refresh({ quiet: true });
    else schedule();
  }, sec * 1000);
}

// ---------- rendering ----------
function allKernels() {
  const ids = S.settings.accountFilter === 'all' ? S.accounts.map((a) => a.id) : [S.settings.accountFilter];
  const out = [];
  for (const id of ids) for (const k of S.data[id]?.kernels || []) out.push(k);
  out.sort((a, b) => {
    const pa = ACTIVE.has(a.status) ? 0 : 1;
    const pb = ACTIVE.has(b.status) ? 0 : 1;
    if (pa !== pb) return pa - pb;
    return (Date.parse(b.lastRunTime || '') || 0) - (Date.parse(a.lastRunTime || '') || 0);
  });
  return out;
}

const FILTERS = [
  ['all', 'All'],
  ['active', 'Running'],
  ['done', 'Complete'],
  ['bad', 'Failed / stopped'],
];
function matchFilter(k) {
  const f = S.settings.statusFilter;
  if (f === 'active' && !ACTIVE.has(k.status)) return false;
  if (f === 'done' && k.status !== 'COMPLETE') return false;
  if (f === 'bad' && !['ERROR', 'CANCEL_ACKNOWLEDGED'].includes(k.status)) return false;
  const q = S.search.trim().toLowerCase();
  if (q && !`${k.title} ${k.slug} ${k.owner}`.toLowerCase().includes(q)) return false;
  return true;
}

function render() {
  $('#lock').hidden = S.unlocked;
  if (!S.unlocked) {
    $('#login').hidden = true;
    $('#main').hidden = true;
    return renderLock();
  }
  const hasAccounts = S.accounts.length > 0;
  $('#login').hidden = hasAccounts;
  $('#main').hidden = !hasAccounts;
  $('#demo-badge').hidden = !DEMO;
  $('#exit-demo').hidden = !DEMO || !!window.__KM_DEMO__;
  if (!hasAccounts) return renderLogin();

  if (S.settings.accountFilter !== 'all' && !acctById(S.settings.accountFilter)) S.settings.accountFilter = 'all';
  const ks = allKernels();
  const day = Date.now() - 86400000;
  const running = ks.filter((k) => k.status === 'RUNNING').length;
  const queued = ks.filter((k) => k.status === 'QUEUED' || k.status === 'CANCEL_REQUESTED').length;
  const bad = ks.filter((k) => ['ERROR', 'CANCEL_ACKNOWLEDGED'].includes(k.status) && Date.parse(k.lastRunTime) > day).length;
  const parts = [];
  if (running) parts.push(`<b>${running}</b> running`);
  if (queued) parts.push(`<b>${queued}</b> queued`);
  if (bad) parts.push(`<b class="bad">${bad}</b> failed or stopped in the last 24 hours`);
  $('#summary').innerHTML = parts.length ? parts.join(', ') + '.' : 'Nothing is running right now.';

  // Accounts: sidebar on wide screens, a scrolling row on phones (same markup).
  const count = (id) => (S.data[id]?.kernels || []).length;
  const total = S.accounts.reduce((n, a) => n + count(a.id), 0);
  const acctBtn = (id, label, color, n) =>
    `<button class="acct" data-acct="${esc(id)}" aria-pressed="${S.settings.accountFilter === id}">${color ? `<span class="dot" style="background:${esc(color)}"></span>` : '<span class="dot all"></span>'}<span class="acct-name">${esc(label)}</span><span class="acct-n">${n}</span></button>`;
  $('#side-accounts').innerHTML =
    acctBtn('all', 'All accounts', '', total) +
    S.accounts.map((a) => acctBtn(a.id, a.label || a.username, a.color, count(a.id))).join('') +
    (DEMO ? '' : '<button class="acct add" data-add-account><span class="plus">+</span><span class="acct-name">Add account</span></button>');

  $('#filter-chips').innerHTML = FILTERS.map(([v, l]) => {
    const n = ks.filter((k) => (v === 'all' ? true : v === 'active' ? ACTIVE.has(k.status) : v === 'done' ? k.status === 'COMPLETE' : ['ERROR', 'CANCEL_ACKNOWLEDGED'].includes(k.status))).length;
    return `<button class="tab" data-filter="${v}" aria-pressed="${S.settings.statusFilter === v}">${l}<span class="tab-n">${n}</span></button>`;
  }).join('');

  const cur = S.settings.accountFilter === 'all' ? null : acctById(S.settings.accountFilter);
  $('#page-title').textContent = cur ? (cur.label || cur.username) : 'Your runs';
  $('#page-sub').textContent = cur ? `Kaggle account ${cur.username}` : `${S.accounts.length} Kaggle account${S.accounts.length > 1 ? 's' : ''}`;

  renderQuota();

  const errs = S.accounts.filter((a) => S.data[a.id]?.error && (S.settings.accountFilter === 'all' || S.settings.accountFilter === a.id));
  $('#errors').innerHTML = errs.map((a) => `<div class="errbox"><b>${esc(a.label || a.username)}:</b> ${esc(S.data[a.id].error)}</div>`).join('');

  const shown = ks.filter(matchFilter);
  const multi = S.accounts.length > 1 && S.settings.accountFilter === 'all';
  $('#table').classList.toggle('one-acct', !multi);
  $('#list').innerHTML = shown
    .map((k) => {
      const m = statusMeta(k.status);
      const a = acctById(k.accountId);
      const active = ACTIVE.has(k.status);
      const h = (S.hist[k.ref] || []).find((x) => x.lastRunTime === k.lastRunTime);
      const runtime = active ? fmtDuration((Date.now() - Date.parse(k.lastRunTime)) / 1000) : h?.durationSec ? fmtDuration(h.durationSec) : '';
      const acc = k.enableTpu ? 'TPU' : k.enableGpu ? 'GPU' : 'CPU';
      return `<tr class="item" data-ref="${esc(k.ref)}" data-acct="${esc(k.accountId)}" tabindex="0">
        <td class="c-name">
          <div class="nb-title">${esc(k.title || k.slug)}</div>
          <div class="nb-sub">${esc(k.ref)}${k.isPrivate === false ? ' <span class="tag">Public</span>' : ''}</div>
          ${k.failureMessage && !active ? `<div class="nb-fail">${esc(k.failureMessage)}</div>` : ''}
        </td>
        <td class="c-status"><span class="pill tone-${m.tone}">${esc(m.label)}</span></td>
        <td class="c-acct">${a ? `<span class="dot" style="background:${esc(a.color)}"></span>${esc(a.label || a.username)}` : ''}</td>
        <td class="c-time" title="${esc(fmtDate(k.lastRunTime))}"><span class="m-label">Started </span>${esc(fmtAgo(k.lastRunTime))}</td>
        <td class="c-run">${runtime ? `<span class="m-label">${k.status === 'QUEUED' ? 'Waiting ' : active ? 'Running for ' : 'Took '}</span>${esc(runtime)}` : '<span class="none">–</span>'}</td>
        <td class="c-ver">${k.currentVersionNumber ? 'v' + esc(k.currentVersionNumber) : ''}</td>
        <td class="c-acc"><span class="acc acc-${acc.toLowerCase()}">${acc}</span></td>
      </tr>`;
    })
    .join('');
  const anyLoaded = S.accounts.some((a) => S.data[a.id]);
  $('#table').hidden = !shown.length;
  $('#empty').hidden = !anyLoaded || shown.length > 0;
  $('#empty').innerHTML = ks.length
    ? 'No notebooks match this filter. <button class="link-btn inline" data-filter="all">Show all</button>'
    : 'This account has no notebooks yet. Runs appear here as soon as you save a version on Kaggle.';
  renderUserMenu();
  updateUpdated();
}

function renderUserMenu() {
  const rec = LS.get('lock', null);
  const name = DEMO ? 'Demo' : rec?.name || 'You';
  $('#avatar').textContent = name.trim().slice(0, 1).toUpperCase() || 'Y';
  $('#menu-name').textContent = name;
  $('#menu-signout').hidden = DEMO;
}

function renderQuota() {
  const ids = S.settings.accountFilter === 'all' ? S.accounts.map((a) => a.id) : [S.settings.accountFilter];
  const blocks = [];
  for (const id of ids) {
    const q = S.data[id]?.quota;
    if (!q) continue;
    const a = acctById(id);
    const row = (name, qq) => {
      if (!qq) return '';
      const used = secs(qq.timeUsed) || 0;
      const total = secs(qq.totalTimeAllowed) || 0;
      if (!total) return '';
      const pct = Math.min(100, (used / total) * 100);
      const cls = pct >= 100 ? 'full' : pct >= 80 ? 'high' : '';
      return `<div class="qrow"><span class="q-name">${name}</span><span class="q-val">${(used / 3600).toFixed(1)} of ${(total / 3600).toFixed(0)} h</span><div class="bar"><i class="${cls}" style="width:${pct.toFixed(1)}%"></i></div></div>`;
    };
    const rows = row('GPU', q.gpuQuota) + row('TPU', q.tpuQuota);
    if (!rows) continue;
    blocks.push(`<div class="quota">${ids.length > 1 ? `<div class="q-acct"><span class="dot" style="background:${esc(a?.color)}"></span>${esc(a?.label || a?.username)}</div>` : ''}${rows}</div>`);
  }
  const anyQ = ids.map((id) => S.data[id]?.quota?.quotaRefreshTime).find(Boolean);
  $('#quota').innerHTML = blocks.length
    ? `<div class="side-h">Weekly quota</div>${blocks.join('')}${anyQ ? `<p class="q-reset" title="${esc(fmtDate(anyQ))}">Resets ${esc(fmtAgo(anyQ))}</p>` : ''}`
    : '';
}

function updateUpdated() {
  $('#updated').textContent = S.loading ? 'Updating…' : S.lastLoad ? `Updated ${fmtAgo(S.lastLoad)}` : 'Not loaded yet';
}

// ---------- detail sheet ----------
async function openDetail(acctId, ref) {
  const acct = acctById(acctId);
  const k = S.data[acctId]?.kernels?.find((x) => x.ref === ref);
  if (!acct || !k) return;
  const m = statusMeta(k.status);
  const running = ACTIVE.has(k.status);
  const hist = S.hist[k.ref] || [];
  const lastDur = hist.find((x) => x.lastRunTime === k.lastRunTime)?.durationSec;
  const body = $('#detail-body');
  body.innerHTML = `
    <div class="sheet-head">
      <h2>${esc(k.title || k.slug)}</h2>
      <button class="icon-btn" data-close aria-label="Close"><svg viewBox="0 0 24 24" width="22" height="22"><path fill="currentColor" d="M19 6.4 17.6 5 12 10.6 6.4 5 5 6.4 10.6 12 5 17.6 6.4 19 12 13.4 17.6 19 19 17.6 13.4 12z"/></svg></button>
    </div>
    <p><span class="pill tone-${m.tone}">${esc(m.label)}</span></p>
    ${k.failureMessage ? `<div class="errbox">${esc(k.failureMessage)}</div>` : ''}
    <dl class="kv">
      <dt>Account</dt><dd>${esc(acct.label || acct.username)} (${esc(acct.username)})</dd>
      <dt>Notebook</dt><dd>${esc(k.ref)}</dd>
      <dt>Last run started</dt><dd>${esc(fmtDate(k.lastRunTime))} · ${esc(fmtAgo(k.lastRunTime))}</dd>
      ${running ? `<dt>Running for</dt><dd>${esc(fmtDuration((Date.now() - Date.parse(k.lastRunTime)) / 1000))}</dd>` : ''}
      ${!running && lastDur ? `<dt>Took about</dt><dd>${esc(fmtDuration(lastDur))}</dd>` : ''}
      <dt>Version</dt><dd>${k.currentVersionNumber ? 'v' + esc(k.currentVersionNumber) : '—'}</dd>
      <dt>Setup</dt><dd>${[k.kernelType, k.language, k.enableGpu && 'GPU', k.enableTpu && 'TPU', k.enableInternet && 'Internet on', k.isPrivate ? 'Private' : 'Public'].filter(Boolean).map(esc).join(' · ')}</dd>
      <dt>Status checked</dt><dd>${k.checkedAt ? esc(fmtAgo(k.checkedAt)) : 'not yet'}</dd>
    </dl>
    <div class="btn-row">
      <a class="btn primary" href="${esc(kaggleUrl(k))}" target="_blank" rel="noopener">Open on Kaggle</a>
      <button class="btn ghost" id="d-check">Check now</button>
      <button class="btn ghost" id="d-log">Log &amp; outputs</button>
    </div>
    <div id="d-out"></div>
    <h3>Run history on this phone</h3>
    ${
      hist.length
        ? `<ul class="rows">${hist
            .map((x) => {
              const mm = statusMeta(x.status);
              return `<li><span>${esc(fmtDate(x.lastRunTime))}${x.version ? ` · v${esc(x.version)}` : ''}${x.durationSec ? ` · ${esc(fmtDuration(x.durationSec))}` : ''}</span><span class="pill tone-${mm.tone}">${esc(mm.label)}</span></li>`;
            })
            .join('')}</ul>`
        : '<p class="muted small">Runs show up here as the app sees them finish.</p>'
    }`;
  $('#detail').showModal();

  $('#d-check').onclick = async (e) => {
    e.target.disabled = true;
    try {
      const r = await kcall(acct, 'GetKernelSessionStatus', { userName: k.owner, kernelSlug: k.slug });
      k.status = r.status || 'UNKNOWN';
      k.failureMessage = r.failureMessage || '';
      k.checkedAt = new Date().toISOString();
      render();
      openDetail(acctId, ref);
    } catch (err) {
      toast(err.message);
      e.target.disabled = false;
    }
  };
  $('#d-log').onclick = async (e) => {
    e.target.disabled = true;
    const out = $('#d-out');
    out.innerHTML = '<p class="muted small">Loading…</p>';
    try {
      const r = await kcall(acct, 'ListKernelSessionOutput', { userName: k.owner, kernelSlug: k.slug, pageSize: 50, pageToken: '' });
      const text = parseLog(r.log);
      const files = r.files || [];
      out.innerHTML = `
        <h3>Log (last lines)</h3>
        ${text ? `<pre class="log">${esc(text)}</pre>` : '<p class="muted small">No log yet. Kaggle shares the log once a run has finished.</p>'}
        <h3>Output files</h3>
        ${
          files.length
            ? `<ul class="rows">${files.map((f) => `<li><span>${esc(f.fileName)}</span>${/^https:\/\//.test(f.url || '') ? `<a class="btn ghost" href="${esc(f.url)}" target="_blank" rel="noopener">Download</a>` : ''}</li>`).join('')}</ul>`
            : '<p class="muted small">No output files.</p>'
        }`;
    } catch (err) {
      out.innerHTML = `<p class="err">${esc(err.message)}</p>`;
      e.target.disabled = false;
    }
  };
}

// ---------- app login ----------
function renderLock() {
  const rec = LS.get('lock', null);
  const creating = !rec;
  $('#lock-title').textContent = creating ? 'Create your login' : `Welcome back${rec.name ? ', ' + rec.name : ''}`;
  $('#lock-sub').textContent = creating ? 'Set a password for this app. You will use it each time you open Kaggle Monitor.' : 'Enter your app password.';
  $('#lock-name-wrap').hidden = !creating;
  $('#lock-pass2-wrap').hidden = !creating;
  $('#lock-pass').autocomplete = creating ? 'new-password' : 'current-password';
  $('#lock-submit').textContent = creating ? 'Create login' : 'Sign in';
  $('#lock-reset').hidden = creating;
  $('#try-demo').hidden = !creating;
  $('#have-account').hidden = !creating;
  $('#lock-help').textContent = creating
    ? 'Your password stays on this phone and locks your saved Kaggle keys. There is no way to recover it, so keep it safe.'
    : '';
}

async function afterUnlock(key, keep) {
  S.key = key;
  const vault = LS.get('vault', null);
  S.accounts = vault ? await openBox(key, vault) : LS.get('accounts', []);
  await saveAccounts();
  const raw = await exportKey(key);
  SS.set('sk', raw);
  if (keep) LS.set('sk', raw);
  else LS.del('sk');
  S.unlocked = true;
  render();
  if (S.accounts.length) refresh({ quiet: true });
}

async function tryAutoUnlock() {
  const rec = LS.get('lock', null);
  const raw = SS.get('sk') || LS.get('sk', null);
  if (!rec || !raw) return false;
  try {
    const key = await importKey(raw);
    const vault = LS.get('vault', null);
    if (vault) await openBox(key, vault);
    await afterUnlock(key, !!LS.get('sk', null));
    return true;
  } catch {
    SS.del('sk');
    LS.del('sk');
    return false;
  }
}

function signOut() {
  SS.del('sk');
  LS.del('sk');
  clearTimeout(S.timer);
  S.key = null;
  S.accounts = [];
  S.data = {};
  S.unlocked = false;
  for (const d of document.querySelectorAll('dialog')) d.close();
  $('#lock-form').reset();
  render();
}

function showRestore(on) {
  $('#restore').hidden = !on;
  $('#lock-form').hidden = on;
  $('#lock-title').parentElement.querySelector('.auth-links').hidden = on;
  $('#sync-signin').hidden = !HAS_SERVER;
  $('#restore-h').textContent = HAS_SERVER ? 'Or restore from a backup' : 'Restore from a backup';
  if (on && !HAS_SERVER) {
    $('#restore-note').textContent =
      'On the device where you set up your login, open Settings and tap Download backup. Open that file here, then sign in with the same password. Automatic sync between devices works once the app runs on your Cloudflare server.';
  }
  $('#lock-title').textContent = on ? 'Welcome back' : $('#lock-title').textContent;
  $('#lock-sub').textContent = on ? 'Bring your login and Kaggle accounts to this device.' : $('#lock-sub').textContent;
  if (!on) renderLock();
}

function restoreFromText(text) {
  const err = $('#restore-err');
  err.hidden = true;
  try {
    const b = readBackup(text);
    if (!applyBackup(b)) return;
    showRestore(false);
    toast('Backup loaded. Sign in with your password.');
    $('#lock-pass').focus();
  } catch (e) {
    err.textContent = e.message;
    err.hidden = false;
  }
}

function wireLock() {
  $('#have-account').onclick = () => showRestore(true);
  $('#restore-back').onclick = () => showRestore(false);
  $('#restore-file').onchange = async (e) => {
    const f = e.target.files[0];
    if (f) restoreFromText(await f.text());
    e.target.value = '';
  };
  $('#restore-paste').onclick = () => restoreFromText($('#restore-text').value.trim());
  $('#sync-signin').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#ss-err');
    err.hidden = true;
    const btn = e.target.querySelector('[type=submit]');
    btn.disabled = true;
    try {
      const name = $('#ss-name').value.trim();
      const pass = $('#ss-pass').value;
      const ids = await syncIds(name, pass);
      const { blob } = await syncCall(ids, 'GET');
      const key = await unlock(blob.lock, pass);
      if (!key) throw new Error('No saved account matches that name and password.');
      if (!applyBackup(blob)) return;
      LS.set('sync', ids);
      e.target.reset();
      showRestore(false);
      await afterUnlock(key, false);
    } catch (ex) {
      err.textContent = ex.message;
      err.hidden = false;
    } finally {
      btn.disabled = false;
    }
  });
  document.addEventListener('click', (e) => {
    const t = e.target.closest('[data-toggle-pass]');
    if (t) {
      const i = document.getElementById(t.dataset.togglePass);
      i.type = i.type === 'password' ? 'text' : 'password';
      t.textContent = i.type === 'password' ? 'Show' : 'Hide';
    }
  });
  $('#lock-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#lock-err');
    err.hidden = true;
    const pass = $('#lock-pass').value;
    const keep = $('#lock-keep').checked;
    const rec = LS.get('lock', null);
    const btn = $('#lock-submit');
    btn.disabled = true;
    try {
      if (!rec) {
        if (pass.length < 6) throw new Error('Use at least 6 characters.');
        if (pass !== $('#lock-pass2').value) throw new Error("The passwords don't match.");
        const name = $('#lock-name').value.trim().slice(0, 40);
        if (HAS_SERVER) {
          // Same name and password as a synced account: sign in to it instead of starting empty.
          const ids = await syncIds(name, pass);
          const found = await syncCall(ids, 'GET').catch(() => null);
          if (found?.blob) {
            const key = await unlock(found.blob.lock, pass);
            if (key) {
              LS.set('lock', found.blob.lock);
              if (found.blob.vault) LS.set('vault', found.blob.vault);
              LS.set('sync', ids);
              await afterUnlock(key, keep);
              toast('Signed in to your existing account');
              $('#lock-form').reset();
              return;
            }
          }
          LS.set('sync', ids);
        }
        const { record, key } = await createLogin(name, pass);
        LS.set('lock', record);
        await afterUnlock(key, keep);
      } else {
        const key = await unlock(rec, pass);
        if (!key) throw new Error('Wrong password.');
        await afterUnlock(key, keep);
      }
      $('#lock-form').reset();
    } catch (ex) {
      err.textContent = ex.message;
      err.hidden = false;
    } finally {
      btn.disabled = false;
    }
  });
  $('#lock-reset').onclick = () => resetApp('This removes your app login, your saved Kaggle accounts and settings from this phone. Continue?');
  $('#sign-out').onclick = signOut;
  $('#change-pass').onclick = () => {
    $('#pass-form').hidden = !$('#pass-form').hidden;
  };
  $('#pass-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#pw-err');
    err.hidden = true;
    const rec = LS.get('lock', null);
    try {
      if (!rec || !(await unlock(rec, $('#pw-old').value))) throw new Error('Current password is wrong.');
      const np = $('#pw-new').value;
      if (np.length < 6) throw new Error('Use at least 6 characters.');
      const { record, key } = await createLogin(rec.name, np);
      S.key = key;
      LS.set('lock', record);
      const oldIds = LS.get('sync', null);
      if (oldIds && HAS_SERVER) {
        const ids = await syncIds(rec.name || '', np);
        LS.set('sync', ids);
        await syncCall(oldIds, 'DELETE').catch(() => {});
      }
      await saveAccounts();
      const raw = await exportKey(key);
      SS.set('sk', raw);
      if (LS.get('sk', null)) LS.set('sk', raw);
      e.target.reset();
      e.target.hidden = true;
      toast('Password changed');
    } catch (ex) {
      err.textContent = ex.message;
      err.hidden = false;
    }
  });
}

async function resetApp(question) {
  if (!confirm(question)) return;
  if (S.settings.alertsOn && !DEMO) await serverApi('watch?id=' + S.settings.deviceId, { method: 'DELETE' }).catch(() => {});
  try {
    Object.keys(localStorage)
      .filter((k) => k.startsWith('km.'))
      .forEach((k) => localStorage.removeItem(k));
  } catch {
    /* blocked */
  }
  SS.del('sk');
  location.href = location.pathname;
}

// ---------- accounts ----------
function accountFormHtml(prefix, submitLabel) {
  return `
    <label>Kaggle username
      <input name="username" type="text" required autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="your-kaggle-username" />
    </label>
    <label>API token or key
      <span class="key-wrap"><input name="key" type="password" required autocomplete="off" spellcheck="false" placeholder="KGAT_… or key from kaggle.json" /><button type="button" class="icon-btn" data-toggle-key aria-label="Show key">Show</button></span>
      <span class="help">On kaggle.com: Settings → API → Create New Token. Paste the token, or the "key" from kaggle.json.</span>
    </label>
    <label>Name for this account <span class="help">(optional)</span>
      <input name="label" type="text" placeholder="e.g. Main, Lab" />
    </label>
    <p class="err" data-err hidden></p>
    <button class="btn primary" type="submit">${submitLabel}</button>
    <p class="help">${DIRECT ? 'Your key stays on this phone and goes only to Kaggle.' : 'Your key stays on this phone. It only goes to your own server, which passes requests on to Kaggle.'}</p>`;
}

function wireAccountForm(form, onDone) {
  form.addEventListener('click', (e) => {
    if (e.target.matches('[data-toggle-key]')) {
      const i = form.querySelector('[name=key]');
      i.type = i.type === 'password' ? 'text' : 'password';
      e.target.textContent = i.type === 'password' ? 'Show' : 'Hide';
    }
  });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const username = String(fd.get('username') || '').trim();
    const key = String(fd.get('key') || '').trim();
    const label = String(fd.get('label') || '').trim();
    const err = form.querySelector('[data-err]');
    err.hidden = true;
    if (S.accounts.some((a) => a.username.toLowerCase() === username.toLowerCase())) {
      err.textContent = 'That account is already added.';
      err.hidden = false;
      return;
    }
    const btn = form.querySelector('[type=submit]');
    btn.disabled = true;
    btn.textContent = 'Checking…';
    const acct = { id: 'a' + Date.now().toString(36), username, key, label, color: COLORS[S.accounts.length % COLORS.length], authType: /^KGAT_/i.test(key) ? 'token' : 'key' };
    try {
      await kcall(acct, 'ListKernels', listBody(1));
      S.accounts.push(acct);
      saveAccounts();
      form.reset();
      onDone?.(acct);
      toast(`Added ${label || username}`);
      syncAlerts();
      refresh({ quiet: true });
      render();
    } catch (ex) {
      err.textContent = ex.message;
      err.hidden = false;
    } finally {
      btn.disabled = false;
      btn.textContent = btn.dataset.label;
    }
  });
  form.querySelector('[type=submit]').dataset.label = form.querySelector('[type=submit]').textContent;
}

function renderLogin() {
  const f = $('#login-form');
  if (!f.dataset.ready) {
    f.innerHTML = accountFormHtml('l', 'Sign in');
    wireAccountForm(f);
    f.dataset.ready = '1';
  }
}

function renderAccountList() {
  $('#account-list').innerHTML = S.accounts
    .map(
      (a) => `<li><span><span class="dot" style="background:${esc(a.color)}"></span> <b>${esc(a.label || a.username)}</b> <span class="muted small">${esc(a.username)} · ${a.authType === 'token' ? 'token' : 'key'} •••${esc((a.key || '').slice(-4))}</span></span>
      ${DEMO ? '' : `<button class="btn ghost danger" data-remove="${esc(a.id)}">Remove</button>`}</li>`,
    )
    .join('');
}

// ---------- background alerts ----------
async function loadConfig() {
  if (DEMO || NO_SERVER || DIRECT) return null;
  try {
    S.config = await fetch('api/config').then((r) => r.json());
  } catch {
    S.config = null;
  }
  return S.config;
}

function urlB64ToUint8Array(b64) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

async function getPushSubscription(create) {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) throw new Error('This browser has no push support. Use Chrome, or add an ntfy topic.');
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub && create) {
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') throw new Error('Notifications are blocked for this app. Allow them in Chrome site settings.');
    sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToUint8Array(S.config.vapidPublicKey) });
  }
  return sub;
}

async function renderAlerts() {
  const st = $('#alerts-state');
  const form = $('#alerts-form');
  $('#app-secret').value = S.settings.appSecret || '';
  $('#ntfy-topic').value = S.settings.ntfyTopic || '';
  $('#use-push').checked = S.settings.usePush !== false;
  if (DEMO) {
    st.textContent = 'Background alerts need your own server. In the demo, alerts show while the app is open.';
    form.hidden = true;
    $('#alert-log').innerHTML = '';
    return;
  }
  if (DIRECT) {
    st.textContent = 'Background alerts need the Cloudflare version of this app. Here, alerts show while the app is open.';
    form.hidden = true;
    $('#alert-log').innerHTML = '';
    return;
  }
  form.hidden = false;
  const cfg = S.config || (await loadConfig());
  if (!cfg) {
    st.textContent = "Can't reach your server.";
    return;
  }
  if (!cfg.alerts) {
    st.innerHTML = 'Your server is missing its <b>KV</b> storage. Deploy it again with the wrangler.jsonc from the repo.';
    form.hidden = true;
    return;
  }
  // No APP_SECRET on the server: the first phone to turn alerts on gets an owner key automatically.
  $('#secret-wrap').hidden = cfg.secretMode === 'open' && !S.settings.appSecret;
  if (!S.settings.alertsOn) {
    st.textContent = 'Off.';
    $('#alert-log').innerHTML = '';
    return;
  }
  try {
    const w = await serverApi('watch?id=' + S.settings.deviceId);
    const ch = [w.push && 'phone notifications', w.ntfy && 'ntfy'].filter(Boolean).join(' + ');
    const when = w.meta?.lastCheck ? ` Last check ${fmtAgo(w.meta.lastCheck)}.` : ' First check within 5 minutes.';
    const errs = Object.entries(w.meta?.errors || {});
    st.innerHTML = w.on
      ? `<b>On</b> for ${esc(w.accounts.join(', '))} via ${esc(ch || 'nothing')}.${esc(when)}${errs.length ? `<br><span class="err">${errs.map(([u, m]) => `${esc(u)}: ${esc(m)}`).join('<br>')}</span>` : ''}`
      : 'Off on the server. Tap Turn on again.';
    const ev = await serverApi('watch/events?id=' + S.settings.deviceId);
    $('#alert-log').innerHTML = ev.events.length
      ? ev.events
          .slice(0, 20)
          .map((e) => {
            const m = statusMeta(e.status);
            return `<li><span><b>${esc(e.title)}</b><br><span class="muted small">${esc(e.account)} · ${esc(fmtDate(e.at))}${e.durationSec ? ' · ' + esc(fmtDuration(e.durationSec)) : ''}</span></span><span class="pill tone-${m.tone}">${esc(m.label)}</span></li>`;
          })
          .join('')
      : '<li class="muted small">No alerts yet.</li>';
  } catch (e) {
    st.innerHTML = `<span class="err">${esc(e.message)}</span>`;
  }
}

async function turnOnAlerts() {
  if ($('#settings').open) {
    const typed = $('#app-secret').value.trim();
    if (typed) S.settings.appSecret = typed;
    S.settings.ntfyTopic = $('#ntfy-topic').value.trim();
    S.settings.usePush = $('#use-push').checked;
  }
  saveSettings();
  const cfg = S.config || (await loadConfig());
  if (!cfg?.alerts) throw new Error('Server alerts are not set up yet.');
  const sub = S.settings.usePush ? await getPushSubscription(true) : null;
  const res = await serverApi('watch', {
    method: 'POST',
    body: JSON.stringify({
      id: S.settings.deviceId,
      subscription: sub ? sub.toJSON() : null,
      ntfyTopic: S.settings.ntfyTopic,
      accounts: S.accounts.map((a) => ({ username: a.username, key: a.key })),
    }),
  });
  if (res.ownerKey) S.settings.appSecret = res.ownerKey;
  S.settings.alertsOn = true;
  saveSettings();
}

// Keep the server's copy of the accounts in step with this phone.
async function syncAlerts() {
  if (DEMO || !S.settings.alertsOn) return;
  try {
    if (!S.accounts.length) {
      await serverApi('watch?id=' + S.settings.deviceId, { method: 'DELETE' });
      S.settings.alertsOn = false;
      saveSettings();
      return;
    }
    await turnOnAlerts();
  } catch (e) {
    toast('Alerts not updated: ' + e.message, 4000);
  }
}

// ---------- events ----------
function renderSync() {
  const ids = LS.get('sync', null);
  $('#sync-box').hidden = !HAS_SERVER;
  $('#sync-note').textContent = DEMO
    ? 'Backups and sync are turned off in the sample-data demo.'
    : HAS_SERVER
      ? 'Sync keeps your login and Kaggle accounts the same on every device. Everything is encrypted on this device with your app password before it reaches your server.'
      : 'Download a backup here and open it on your other device. Automatic sync works once the app runs on your Cloudflare server.';
  $('#sync-state').textContent = ids ? 'Sync is on. On another device, tap "I already have an account" and sign in with your name and password.' : 'Sync is off.';
  $('#sync-on').hidden = !!ids;
  $('#sync-pass-wrap').hidden = !!ids;
  $('#sync-off').hidden = !ids;
  $('#backup-download').disabled = DEMO;
  $('#backup-copy').disabled = DEMO;
}

async function openSettings() {
  renderSync();
  renderAccountList();
  $('#interval').value = String(S.settings.interval);
  $('#local-alerts').checked = !!S.settings.localAlerts;
  $('#sign-out').hidden = DEMO;
  $('#change-pass').hidden = DEMO;
  if (!$('#settings').open) $('#settings').showModal();
  renderAlerts();
}
function openAddAccount() {
  openSettings();
  $('#add-account').open = true;
  setTimeout(() => {
    $('#add-account').scrollIntoView?.({ block: 'start', behavior: 'smooth' });
    $('#add-form [name=username]').focus();
  }, 50);
}

function wire() {
  $('#refresh').onclick = () => refresh();
  $('#open-settings').onclick = () => openSettings();
  $('#try-demo').onclick = () => {
    LS.set('demo', true);
    location.reload();
  };
  $('#exit-demo').onclick = () => {
    LS.del('demo');
    LS.del('demo.seen');
    LS.del('demo.hist');
    location.href = location.pathname;
  };
  $('#forget-all').onclick = () => resetApp('Remove your app login, all Kaggle accounts and settings from this phone?');

  document.addEventListener('click', (e) => {
    const close = e.target.closest('[data-close]');
    if (close) close.closest('dialog')?.close();
    if (e.target.closest('[data-add-account]')) openAddAccount();
    const menu = $('#user-menu');
    if (e.target.closest('#avatar-btn')) menu.hidden = !menu.hidden;
    else if (!e.target.closest('#user-menu')) menu.hidden = true;
    if (e.target.closest('#menu-settings')) {
      menu.hidden = true;
      openSettings();
    }
    if (e.target.closest('#menu-signout')) {
      menu.hidden = true;
      signOut();
    }
    const chip = e.target.closest('[data-acct].acct');
    if (chip) {
      S.settings.accountFilter = chip.dataset.acct;
      saveSettings();
      render();
    }
    const f = e.target.closest('[data-filter]');
    if (f) {
      S.settings.statusFilter = f.dataset.filter;
      saveSettings();
      render();
    }
    const item = e.target.closest('.item');
    if (item) openDetail(item.dataset.acct, item.dataset.ref);
    const rm = e.target.closest('[data-remove]');
    if (rm) {
      const a = acctById(rm.dataset.remove);
      if (a && confirm(`Remove ${a.label || a.username} from this app?`)) {
        S.accounts = S.accounts.filter((x) => x.id !== a.id);
        delete S.data[a.id];
        delete S.seen[a.id];
        saveAccounts();
        saveSeen();
        renderAccountList();
        render();
        syncAlerts();
        if (!S.accounts.length) $('#settings').close();
      }
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.classList?.contains('item')) openDetail(e.target.dataset.acct, e.target.dataset.ref);
  });
  // Close a sheet by tapping the dimmed area.
  for (const d of document.querySelectorAll('dialog')) d.addEventListener('click', (e) => e.target === d && d.close());

  $('#search').addEventListener('input', (e) => {
    S.search = e.target.value;
    render();
  });
  $('#interval').onchange = (e) => {
    S.settings.interval = Number(e.target.value);
    saveSettings();
    schedule();
  };
  $('#local-alerts').onchange = async (e) => {
    S.settings.localAlerts = e.target.checked;
    saveSettings();
    if (e.target.checked && 'Notification' in window && Notification.permission === 'default') await Notification.requestPermission();
  };

  const addForm = $('#add-form');
  addForm.innerHTML = accountFormHtml('a', 'Add account');
  wireAccountForm(addForm, () => {
    $('#add-account').open = false;
    renderAccountList();
  });

  $('#backup-download').onclick = () => {
    const blob = new Blob([JSON.stringify(currentBackup(), null, 1)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `kaggle-monitor-backup-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    toast('Backup downloaded');
  };
  $('#backup-copy').onclick = async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(currentBackup()));
      toast('Backup copied. Paste it on your other device.');
    } catch {
      toast("Couldn't copy. Use Download backup instead.");
    }
  };
  $('#sync-on').onclick = async (e) => {
    const rec = LS.get('lock', null);
    const pass = $('#sync-pass').value;
    e.target.disabled = true;
    try {
      if (!rec || !(await unlock(rec, pass))) throw new Error('That password is wrong.');
      const ids = await syncIds(rec.name || '', pass);
      await syncCall(ids, 'PUT', { blob: currentBackup() });
      LS.set('sync', ids);
      $('#sync-pass').value = '';
      toast('Sync is on');
    } catch (ex) {
      toast(ex.message, 4000);
    } finally {
      e.target.disabled = false;
      renderSync();
    }
  };
  $('#sync-off').onclick = async () => {
    const ids = LS.get('sync', null);
    if (ids) await syncCall(ids, 'DELETE').catch(() => {});
    LS.del('sync');
    renderSync();
    toast('Sync is off. Your data is removed from the server.');
  };

  $('#alerts-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.submitter || e.target.querySelector('[type=submit]');
    btn.disabled = true;
    try {
      await turnOnAlerts();
      toast('Background alerts are on');
    } catch (err) {
      toast(err.message, 4500);
    } finally {
      btn.disabled = false;
      renderAlerts();
    }
  });
  $('#alerts-test').onclick = async () => {
    try {
      await serverApi('watch/test?id=' + S.settings.deviceId, { method: 'POST' });
      toast('Test sent. It should arrive in a few seconds.');
    } catch (e) {
      toast(e.message);
    }
  };
  $('#alerts-off').onclick = async () => {
    try {
      await serverApi('watch?id=' + S.settings.deviceId, { method: 'DELETE' });
      const sub = await getPushSubscription(false).catch(() => null);
      await sub?.unsubscribe();
    } catch (e) {
      toast(e.message);
    }
    S.settings.alertsOn = false;
    saveSettings();
    renderAlerts();
    toast('Background alerts are off');
  };

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && S.accounts.length && (!S.lastLoad || Date.now() - S.lastLoad > 20000)) refresh({ quiet: true });
  });
  setInterval(() => !$('#main').hidden && updateUpdated(), 15000);
}

// ---------- start ----------
if ('serviceWorker' in navigator && !NO_SERVER && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
wire();
wireLock();
if (DEMO) {
  render();
  if (S.accounts.length) refresh({ quiet: true });
} else {
  tryAutoUnlock().then((ok) => ok || render());
}
if (DEMO && S.settings.localAlerts && 'Notification' in window && Notification.permission === 'default') {
  // Ask once in the demo so the "run complete" alert can show.
  setTimeout(() => toast('Tip: allow notifications to see alerts'), 1500);
}
