// Minimal Kaggle API client (same endpoints the official `kaggle` CLI 2.x uses).
// Every call is POST https://api.kaggle.com/v1/kernels.KernelsApiService/<Method> with a JSON body.

export const KAGGLE_BASE = 'https://api.kaggle.com/v1/kernels.KernelsApiService/';

// Only read-only methods are proxied.
export const ALLOWED_METHODS = new Set([
  'ListKernels',
  'GetKernelSessionStatus',
  'ListKernelSessionOutput',
  'GetAcceleratorQuotaStatistics',
]);

// Legacy API keys (32 hex chars from kaggle.json) use Basic auth.
// New API tokens ("KGAT_...") use Bearer auth.
export function authHeader(username, key) {
  const k = String(key || '').trim();
  if (/^KGAT_/i.test(k)) return 'Bearer ' + k;
  const raw = `${String(username || '').trim()}:${k}`;
  const bytes = new TextEncoder().encode(raw);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return 'Basic ' + btoa(bin);
}

export class KaggleError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export async function kaggleCall(method, body, account, fetchImpl = fetch) {
  if (!ALLOWED_METHODS.has(method)) throw new KaggleError('Method not allowed', 400);
  const res = await fetchImpl(KAGGLE_BASE + method, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: authHeader(account.username, account.key),
      'User-Agent': 'kaggle-monitor/1.0',
    },
    body: JSON.stringify(body || {}),
  });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { message: text.slice(0, 300) };
  }
  const code = typeof data?.code === 'number' ? data.code : 0;
  if (!res.ok || code >= 400) {
    let msg = data?.message || data?.error?.message || `Kaggle returned ${res.status}`;
    if (res.status === 401 || code === 401) msg = 'Kaggle rejected the username or API key.';
    throw new KaggleError(msg, res.status >= 400 ? res.status : code);
  }
  return data;
}

// "Your notebooks", newest run first.
export function listMineBody(pageSize = 50, pageToken = '') {
  return {
    group: 'PROFILE',
    sortBy: 'DATE_RUN',
    pageSize,
    pageToken,
    user: '',
    language: 'all',
    kernelType: 'all',
    outputType: 'all',
    search: '',
    dataset: '',
    competition: '',
    parentKernel: '',
  };
}

export function splitRef(k) {
  const ref = k.ref || `${k.author}/${k.slug}`;
  const [owner, slug] = ref.split('/');
  return { ref, owner: owner || k.author, slug: slug || k.slug };
}

// "123.500s" -> 123.5
export function durationSeconds(v) {
  if (v == null) return null;
  if (typeof v === 'number') return v;
  const m = String(v).match(/^(-?\d+(?:\.\d+)?)s$/);
  return m ? parseFloat(m[1]) : null;
}
