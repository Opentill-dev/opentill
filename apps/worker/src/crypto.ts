/** AES-256-GCM for wallet configs at rest. Format: "v1:<iv b64>:<ciphertext b64>". */

const b64 = {
  encode: (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes)),
  decode: (s: string): Uint8Array => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)),
};

async function importKey(secretB64: string): Promise<CryptoKey> {
  const raw = b64.decode(secretB64);
  if (raw.length !== 32) throw new Error('WALLET_ENC_KEY must be 32 bytes (base64)');
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

/** `aad` binds the ciphertext to its row (e.g. wallet id) so it cannot be swapped. */
export async function encryptConfig(secretB64: string, plaintext: string, aad: string): Promise<string> {
  const key = await importKey(secretB64);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(aad) },
    key,
    new TextEncoder().encode(plaintext),
  );
  return `v1:${b64.encode(iv)}:${b64.encode(new Uint8Array(ct))}`;
}

export async function decryptConfig(secretB64: string, blob: string, aad: string): Promise<string> {
  const [v, ivB64, ctB64] = blob.split(':');
  if (v !== 'v1' || !ivB64 || !ctB64) throw new Error('unsupported ciphertext format');
  const key = await importKey(secretB64);
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64.decode(ivB64), additionalData: new TextEncoder().encode(aad) },
    key,
    b64.decode(ctB64),
  );
  return new TextDecoder().decode(pt);
}

export async function sha256Hex(s: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
