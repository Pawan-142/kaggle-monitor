// App login: a password only this phone knows. It never leaves the phone.
// The password unlocks an AES-GCM key (PBKDF2-SHA256) that encrypts the saved Kaggle accounts.

const ITER = 310000;
const enc = { encode: (x) => new TextEncoder().encode(x) };
const dec = { decode: (x) => new TextDecoder().decode(x) };

const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export async function deriveKey(password, saltB64, iter = ITER) {
  const base = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: unb64(saltB64), iterations: iter },
    base,
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt'],
  );
}

export async function seal(key, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(obj)));
  return { iv: b64(iv), ct: b64(ct) };
}

export async function open(key, box) {
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(box.iv) }, key, unb64(box.ct));
  return JSON.parse(dec.decode(pt));
}

// New login: returns { record, key }. record is safe to store (no password, no key).
export async function createLogin(name, password) {
  const salt = b64(crypto.getRandomValues(new Uint8Array(16)));
  const key = await deriveKey(password, salt);
  const check = await seal(key, { ok: true });
  return { record: { v: 1, name, salt, iter: ITER, check }, key };
}

// Returns the key if the password is right, else null.
export async function unlock(record, password) {
  const key = await deriveKey(password, record.salt, record.iter || ITER);
  try {
    const r = await open(key, record.check);
    return r && r.ok ? key : null;
  } catch {
    return null;
  }
}

export async function exportKey(key) {
  return b64(await crypto.subtle.exportKey('raw', key));
}

export async function importKey(raw) {
  return crypto.subtle.importKey('raw', unb64(raw), { name: 'AES-GCM' }, true, ['encrypt', 'decrypt']);
}

// Sync id and secret, from the name and password alone, so a new device can find its data.
// The server stores only ciphertext under the id and a hash of the secret.
export async function syncIds(name, password) {
  const base = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode('kaggle-monitor-sync:' + String(name).trim().toLowerCase()), iterations: ITER },
      base,
      256,
    ),
  );
  const hex = (a) => Array.from(a, (x) => x.toString(16).padStart(2, '0')).join('');
  return { id: hex(bits.slice(0, 16)), secret: hex(bits.slice(16)) };
}

// A backup holds only the login record (salt and a check value) and the encrypted accounts.
export function makeBackup(record, vault) {
  return { app: 'kaggle-monitor', v: 1, exportedAt: new Date().toISOString(), lock: record, vault };
}

export function readBackup(text) {
  let b;
  try {
    b = JSON.parse(text);
  } catch {
    throw new Error("That isn't a Kaggle Monitor backup.");
  }
  if (!b || b.app !== 'kaggle-monitor' || !b.lock || !b.lock.salt || !b.lock.check) throw new Error("That isn't a Kaggle Monitor backup.");
  return b;
}
