// The password that unlocks real-money trading. Same password as Tell's
// paper-trial skip; only a salted PBKDF2 hash is stored, never the password.
const UNLOCK = { salt: '00cacc478f64b06cd11240f2732efe78', iterations: 20000, hash: 'de8514f6d325c6c00b71f899c0b3addd160d71e5e596978c0a53a6ed6ea4a65c' };
const hexToBytes = (h) => new Uint8Array(h.match(/../g).map((x) => parseInt(x, 16)));

export async function checkUnlock(password) {
  if (typeof password !== 'string' || !password) return false;
  const subtle = globalThis.crypto.subtle;
  const key = await subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: hexToBytes(UNLOCK.salt), iterations: UNLOCK.iterations }, key, 256));
  const want = hexToBytes(UNLOCK.hash);
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= bits[i] ^ want[i];
  return diff === 0;
}
