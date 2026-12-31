import { webcrypto } from 'node:crypto';

const keys = await webcrypto.subtle.generateKey(
  { name: 'ECDSA', namedCurve: 'P-256' },
  true,
  ['sign', 'verify']
);
const publicKey = new Uint8Array(await webcrypto.subtle.exportKey('raw', keys.publicKey));
const privateJwk = await webcrypto.subtle.exportKey('jwk', keys.privateKey);

console.log(JSON.stringify({
  VAPID_PUBLIC_KEY: Buffer.from(publicKey).toString('base64url'),
  VAPID_PRIVATE_JWK: JSON.stringify(privateJwk)
}, null, 2));
