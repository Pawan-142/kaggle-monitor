// Shared by the app (browser) and the server (Cloudflare Worker).

export const ACTIVE = new Set(['QUEUED', 'RUNNING', 'CANCEL_REQUESTED']);
export const TERMINAL = new Set(['COMPLETE', 'ERROR', 'CANCEL_ACKNOWLEDGED']);

export const STATUS_META = {
  QUEUED: { label: 'Queued', tone: 'wait' },
  RUNNING: { label: 'Running', tone: 'run' },
  COMPLETE: { label: 'Complete', tone: 'ok' },
  ERROR: { label: 'Failed', tone: 'bad' },
  CANCEL_REQUESTED: { label: 'Stopping', tone: 'wait' },
  CANCEL_ACKNOWLEDGED: { label: 'Stopped', tone: 'bad' },
  NEW_SCRIPT: { label: 'Draft', tone: 'idle' },
  UNKNOWN: { label: 'Not checked', tone: 'idle' },
};

export function statusMeta(s) {
  return STATUS_META[s] || { label: s || 'Unknown', tone: 'idle' };
}

// Only the important events: a run finished (complete) or ended badly (failed / stopped).
// prev: last known {status, lastRunTime} or undefined (first look: stay quiet).
export function eventKind(prev, cur) {
  if (!prev || !cur || !TERMINAL.has(cur.status)) return null;
  const wasActive = ACTIVE.has(prev.status);
  const newRun = !!cur.lastRunTime && cur.lastRunTime !== prev.lastRunTime;
  if (!wasActive && !newRun) return null;
  if (cur.status === 'COMPLETE') return 'complete';
  if (cur.status === 'ERROR') return 'failed';
  return 'stopped';
}

export const KIND_TEXT = {
  complete: { title: 'Run complete', emoji: '✅', tag: 'white_check_mark' },
  failed: { title: 'Run failed', emoji: '❌', tag: 'x' },
  stopped: { title: 'Run stopped', emoji: '⏹️', tag: 'stop_button' },
};

export function runDurationSec(lastRunTime, endMs) {
  const start = Date.parse(lastRunTime || '');
  if (!Number.isFinite(start) || !Number.isFinite(endMs) || endMs < start) return null;
  return Math.round((endMs - start) / 1000);
}

export function fmtDuration(sec) {
  if (sec == null || !Number.isFinite(sec)) return '';
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m${s ? ` ${s}s` : ''}`;
  return `${s}s`;
}

export function fmtAgo(iso, nowMs = Date.now()) {
  const t = typeof iso === 'number' ? iso : Date.parse(iso || '');
  if (!Number.isFinite(t)) return 'never';
  let d = Math.round((nowMs - t) / 1000);
  const future = d < 0;
  d = Math.abs(d);
  let out;
  if (d < 45) out = 'just now';
  else if (d < 3600) out = `${Math.round(d / 60)}m`;
  else if (d < 86400) out = `${Math.round(d / 3600)}h`;
  else if (d < 86400 * 30) out = `${Math.round(d / 86400)}d`;
  else return new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  if (out === 'just now') return out;
  return future ? `in ${out}` : `${out} ago`;
}

export function notifText(kind, k) {
  const t = KIND_TEXT[kind];
  const dur = k.durationSec ? ` after ${fmtDuration(k.durationSec)}` : '';
  let body = `${k.title || k.slug} (${k.owner})${dur}`;
  if (kind === 'failed' && k.failureMessage) body += `\n${String(k.failureMessage).slice(0, 140)}`;
  return { title: `${t.emoji} ${t.title}`, body, tag: t.tag };
}

// Which notebooks to ask Kaggle about this round: recent runs, plus anything last seen active.
export function pickForStatus(kernels, prevState, nowMs, { days = 7, max = 12 } = {}) {
  const cutoff = nowMs - days * 86400 * 1000;
  const picked = [];
  for (const k of kernels) {
    const prev = prevState?.[k.ref];
    const t = Date.parse(k.lastRunTime || '');
    const recent = Number.isFinite(t) && t >= cutoff;
    const changed = prev && prev.lastRunTime !== k.lastRunTime;
    if (recent || changed || (prev && ACTIVE.has(prev.status))) picked.push(k);
  }
  picked.sort((a, b) => {
    const pa = ACTIVE.has(prevState?.[a.ref]?.status) ? 0 : 1;
    const pb = ACTIVE.has(prevState?.[b.ref]?.status) ? 0 : 1;
    if (pa !== pb) return pa - pb;
    return (Date.parse(b.lastRunTime || '') || 0) - (Date.parse(a.lastRunTime || '') || 0);
  });
  return picked.slice(0, max);
}

// Kaggle logs come as a JSON list of {stream_name, time, data}; show the last lines as text.
export function parseLog(log, maxLines = 120) {
  if (!log) return '';
  let text = String(log);
  try {
    const arr = JSON.parse(text);
    if (Array.isArray(arr)) text = arr.map((x) => (x && typeof x === 'object' ? x.data || '' : String(x))).join('');
  } catch {
    /* plain text */
  }
  return text.replace(/\r/g, '').split('\n').slice(-maxLines).join('\n').trim();
}
