import { kaggleCall, listMineBody, splitRef } from './kaggle.js';
import { eventKind, pickForStatus, runDurationSec, ACTIVE } from '../public/shared/monitor.js';

// Look at one Kaggle account once. Returns new per-notebook state and the important events.
// budget: { left: number } shared across accounts so one cron run stays under Cloudflare's subrequest cap.
export async function checkAccount(account, prevState, { nowMs = Date.now(), fetchImpl = fetch, budget = { left: 40 }, maxStatus = 12 } = {}) {
  const state = { ...(prevState || {}) };
  const events = [];
  if (budget.left <= 0) return { state, events, error: 'skipped (limit)' };
  budget.left--;
  let list;
  try {
    list = await kaggleCall('ListKernels', listMineBody(50), account, fetchImpl);
  } catch (e) {
    return { state, events, error: e.message };
  }
  const kernels = (list.kernels || []).map((k) => ({ ...k, ...splitRef(k) }));
  const toCheck = pickForStatus(kernels, prevState, nowMs, { max: Math.min(maxStatus, budget.left) });
  for (const k of toCheck) {
    if (budget.left <= 0) break;
    budget.left--;
    let st;
    try {
      st = await kaggleCall('GetKernelSessionStatus', { userName: k.owner, kernelSlug: k.slug }, account, fetchImpl);
    } catch {
      continue;
    }
    const prev = prevState?.[k.ref];
    const cur = { status: st.status || 'UNKNOWN', lastRunTime: k.lastRunTime || '' };
    const kind = eventKind(prev, cur);
    const entry = { ...cur, title: k.title, checkedAt: new Date(nowMs).toISOString() };
    if (ACTIVE.has(cur.status) && !prev?.activeSince) entry.activeSince = new Date(nowMs).toISOString();
    else if (ACTIVE.has(cur.status)) entry.activeSince = prev.activeSince;
    if (kind) {
      events.push({
        kind,
        ref: k.ref,
        owner: k.owner,
        slug: k.slug,
        title: k.title,
        account: account.username,
        status: cur.status,
        failureMessage: st.failureMessage || '',
        lastRunTime: cur.lastRunTime,
        durationSec: runDurationSec(cur.lastRunTime, nowMs),
        at: new Date(nowMs).toISOString(),
        url: `https://www.kaggle.com/code/${k.owner}/${k.slug}`,
      });
    }
    state[k.ref] = entry;
  }
  return { state, events, error: null };
}
