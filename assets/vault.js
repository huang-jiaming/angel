// Everything in data/ is AES-256-GCM ciphertext: 12-byte IV, then ciphertext + tag.
// The key comes from the passphrase via PBKDF2-SHA256 (salt and rounds in data/lock.json).
// Must match tools/build.py.

export class VaultError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code; // 'wrong' | 'network' | 'empty'
  }
}

const bytes = (b64) => Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
const base64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));

export async function readLock() {
  let res;
  try {
    res = await fetch('data/lock.json', { cache: 'no-cache' });
  } catch {
    throw new VaultError('network');
  }
  if (res.status === 404) throw new VaultError('empty');
  if (!res.ok) throw new VaultError('network');
  return res.json();
}

export async function keyFromPassphrase(passphrase, lock) {
  const material = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(passphrase.trim().normalize('NFC')), 'PBKDF2', false, ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: bytes(lock.salt), iterations: lock.iter },
    material, { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt'],
  );
}

export const exportKey = async (key) => base64(await crypto.subtle.exportKey('raw', key));
export const importKey = (b64) => crypto.subtle.importKey('raw', bytes(b64), 'AES-GCM', true, ['encrypt', 'decrypt']);

async function openFile(key, path, init) {
  let res;
  try {
    res = await fetch(path, init);
  } catch {
    throw new VaultError('network');
  }
  if (!res.ok) throw new VaultError('network', `${res.status} ${path}`);
  const buf = new Uint8Array(await res.arrayBuffer());
  try {
    return await crypto.subtle.decrypt({ name: 'AES-GCM', iv: buf.subarray(0, 12) }, key, buf.subarray(12));
  } catch {
    throw new VaultError('wrong');
  }
}

export async function readManifest(key) {
  const plain = await openFile(key, 'data/manifest.bin', { cache: 'no-cache' });
  return JSON.parse(new TextDecoder().decode(plain));
}

export async function imageURL(key, path, type = 'image/webp') {
  const plain = await openFile(key, path);
  return URL.createObjectURL(new Blob([plain], { type }));
}

export async function readFile(key, path, init) {
  return new Uint8Array(await openFile(key, path, init));
}

export async function seal(key, plain) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return out;
}

export async function unseal(key, sealed) {
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: sealed.subarray(0, 12) }, key, sealed.subarray(12)));
  } catch {
    throw new VaultError('wrong');
  }
}
