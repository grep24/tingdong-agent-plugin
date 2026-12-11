import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from 'node:crypto';

export const E2EE_ALGORITHM = 'x25519-aes256gcm-v1';
const DEFAULT_AAD = 'tingdong-inbox-v1';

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
  const { epk, nonce, ciphertext, alg } = envelope;
  if (alg && alg !== E2EE_ALGORITHM) {
    throw new Error(`Unsupported E2EE algorithm: ${alg}`);
  }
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
