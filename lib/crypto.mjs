import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  createHash,
  randomBytes,
} from 'node:crypto';

export const E2EE_ALGORITHM = 'x25519-aes256gcm-v1';
const DEFAULT_AAD = 'tingdong-inbox-v1';

// The one place that decides which envelope `alg` values this client opens. All of them name the same construction:
// ephemeral X25519 ECDH, HKDF-SHA256 (salt = epk || recipient, info = AAD), AES-256-GCM with a 12-byte nonce.
// - 'x25519-aes256gcm-v1': what the iPhone (ConnectInboxCrypto.swift) and sealEnvelope() write.
// - 'x25519-aes256gcm':    what the server (server/src/mcp/inbox.ts parseAlg) stores when a sender omits `alg`.
// The server also accepts 'x25519-chacha20poly1305'; no sender produces it and this client cannot open it, so such
// items are reported as undecryptable.
export const ACCEPTED_ENVELOPE_ALGS = Object.freeze(['x25519-aes256gcm-v1', 'x25519-aes256gcm']);
// Envelope format version. The server's GET /mcp/inbox does not return `v`, so a missing `v` means 1; any other
// value is refused.
const ENVELOPE_VERSION = 1;

/** Short fingerprint of a raw X25519 public key: first 16 hex chars of SHA-256(raw 32 bytes), in groups of four. */
export function publicKeyFingerprint(publicKeyB64Url) {
  const raw = Buffer.from(String(publicKeyB64Url || ''), 'base64url');
  if (raw.length !== 32) {
    throw new Error('Public key must decode to 32 bytes');
  }
  const hex = createHash('sha256').update(raw).digest('hex').slice(0, 16);
  return hex.match(/.{4}/g).join(' ');
}

// ASN.1 SPKI prefix for raw 32-byte X25519 public key:
// SEQUENCE { SEQUENCE { OID 1.3.101.110 }, BIT STRING (32 bytes) }
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

export function rawPublicKeyFromSpki(spkiDer) {
  const buf = Buffer.from(spkiDer);
  if (buf.length !== X25519_SPKI_PREFIX.length + 32 || !buf.subarray(0, X25519_SPKI_PREFIX.length).equals(X25519_SPKI_PREFIX)) {
    throw new Error('Invalid X25519 SPKI key');
  }
  return buf.subarray(X25519_SPKI_PREFIX.length);
}

export function spkiPublicKeyFromRaw(raw32) {
  const buf = Buffer.from(raw32);
  if (buf.length !== 32) {
    throw new Error(`Expected 32-byte X25519 raw public key, got ${buf.length}`);
  }
  return createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, buf]),
    format: 'der',
    type: 'spki',
  });
}

export function generateX25519KeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const rawPub = rawPublicKeyFromSpki(spki);
  const privateKeyPkcs8Pem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  return {
    algorithm: E2EE_ALGORITHM,
    publicKeyB64Url: rawPub.toString('base64url'),
    privateKeyPkcs8Pem,
  };
}

function deriveAesKey(sharedSecret, epkRaw, recipientRaw, info) {
  const salt = Buffer.concat([epkRaw, recipientRaw]);
  return Buffer.from(hkdfSync('sha256', sharedSecret, salt, Buffer.from(info, 'utf8'), 32));
}

export function sealEnvelope(recipientPublicKeyB64Url, payload, { aad = DEFAULT_AAD } = {}) {
  const recipientRaw = Buffer.from(recipientPublicKeyB64Url, 'base64url');
  if (recipientRaw.length !== 32) {
    throw new Error('Recipient public key must decode to 32 bytes');
  }
  const recipientKey = spkiPublicKeyFromRaw(recipientRaw);
  const ephemeral = generateKeyPairSync('x25519');
  const epkRaw = rawPublicKeyFromSpki(ephemeral.publicKey.export({ format: 'der', type: 'spki' }));
  const shared = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: recipientKey });
  const aesKey = deriveAesKey(shared, epkRaw, recipientRaw, aad);

  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', aesKey, nonce);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const enc = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    v: 1,
    alg: E2EE_ALGORITHM,
    epk: epkRaw.toString('base64url'),
    nonce: nonce.toString('base64url'),
    ciphertext: Buffer.concat([enc, tag]).toString('base64url'),
  };
}

export function openEnvelope(privateKeyPkcs8Pem, recipientPublicKeyB64Url, envelope, { aad = DEFAULT_AAD } = {}) {
  if (!envelope || typeof envelope !== 'object') {
    throw new Error('Envelope must be an object');
  }
  const { epk, alg, v } = envelope;
  if (alg === undefined || alg === null || alg === '') {
    throw new Error('Malformed E2EE envelope: missing alg');
  }
  if (!ACCEPTED_ENVELOPE_ALGS.includes(alg)) {
    throw new Error(`Unsupported E2EE algorithm: ${String(alg)}`);
  }
  if (v !== undefined && v !== ENVELOPE_VERSION) {
    throw new Error(`Unsupported E2EE envelope version: ${String(v)}`);
  }
  // The iPhone writes `iv` / `ct`; sealEnvelope() writes `nonce` / `ciphertext`; the server returns both spellings.
  if (envelope.iv !== undefined && envelope.nonce !== undefined && envelope.iv !== envelope.nonce) {
    throw new Error('Malformed E2EE envelope: iv and nonce differ');
  }
  if (envelope.ct !== undefined && envelope.ciphertext !== undefined && envelope.ct !== envelope.ciphertext) {
    throw new Error('Malformed E2EE envelope: ct and ciphertext differ');
  }
  const nonce = envelope.iv ?? envelope.nonce;
  const ciphertext = envelope.ct ?? envelope.ciphertext;
  const epkRaw = Buffer.from(String(epk || ''), 'base64url');
  const recipientRaw = Buffer.from(String(recipientPublicKeyB64Url || ''), 'base64url');
  const nonceBuf = Buffer.from(String(nonce || ''), 'base64url');
  const ctWithTag = Buffer.from(String(ciphertext || ''), 'base64url');
  if (epkRaw.length !== 32 || recipientRaw.length !== 32 || nonceBuf.length !== 12 || ctWithTag.length < 16) {
    throw new Error('Malformed E2EE envelope');
  }

  const privateKey = createPrivateKey(privateKeyPkcs8Pem);
  const epkKey = spkiPublicKeyFromRaw(epkRaw);
  const shared = diffieHellman({ privateKey, publicKey: epkKey });
  const aesKey = deriveAesKey(shared, epkRaw, recipientRaw, aad);

  const enc = ctWithTag.subarray(0, ctWithTag.length - 16);
  const tag = ctWithTag.subarray(ctWithTag.length - 16);
  const decipher = createDecipheriv('aes-256-gcm', aesKey, nonceBuf);
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
  return JSON.parse(plaintext);
}
