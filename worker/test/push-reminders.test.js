import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { test } from 'node:test';
import worker from '../src/index.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function base64Url(bytes) {
  return Buffer.from(bytes).toString('base64url');
}

function makeKv(initialValues) {
  const values = new Map(initialValues);
  let putCount = 0;
  return {
    values,
    get putCount() {
      return putCount;
    },
    async get(key) {
      return values.get(key) || null;
    },
    async put(key, value) {
      putCount += 1;
      values.set(key, JSON.parse(value));
    },
    async delete(key) {
      values.delete(key);
    },
    async list({ prefix }) {
      return {
        keys: Array.from(values.keys())
          .filter((key) => key.startsWith(prefix))
          .map((name) => ({ name })),
        list_complete: true
      };
    }
  };
}

async function deriveHkdf(inputKey, salt, info, length) {
  const key = await webcrypto.subtle.importKey('raw', inputKey, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(
    await webcrypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt, info },
      key,
      length * 8
    )
  );
}

test('scheduled push encrypts a due reminder and marks it as sent', async () => {
  const receiverKeys = await webcrypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  );
  const receiverPublic = new Uint8Array(
    await webcrypto.subtle.exportKey('raw', receiverKeys.publicKey)
  );
  const authSecret = webcrypto.getRandomValues(new Uint8Array(16));
  const vapidKeys = await webcrypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  );
  const vapidPublic = new Uint8Array(await webcrypto.subtle.exportKey('raw', vapidKeys.publicKey));
  const vapidPrivateJwk = await webcrypto.subtle.exportKey('jwk', vapidKeys.privateKey);
  const schedule = {
    key: 'task-1|2026-12-31|12:00|0',
    title: 'Erinnerung: Testtermin',
    body: 'Jetzt fällig · 31.12.2026 um 12:00 Uhr',
    triggerAt: Date.now() - 1000,
    silent: false
  };
  const kv = makeKv([
    [
      'push_device:test-device',
      {
        subscription: {
          endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
          keys: {
            p256dh: base64Url(receiverPublic),
            auth: base64Url(authSecret)
          }
        },
        schedule: [schedule],
        sentReminders: {}
      }
    ],
    [
      'push_device:expired-device',
      {
        subscription: {
          endpoint: 'https://fcm.googleapis.com/fcm/send/expired',
          keys: {
            p256dh: base64Url(receiverPublic),
            auth: base64Url(authSecret)
          }
        },
        schedule: [{ ...schedule, key: 'expired-reminder' }],
        sentReminders: {}
      }
    ]
  ]);
  const env = {
    QUICKTASK_KV: kv,
    VAPID_PUBLIC_KEY: base64Url(vapidPublic),
    VAPID_PRIVATE_JWK: JSON.stringify(vapidPrivateJwk),
    VAPID_SUBJECT: 'mailto:push@example.test'
  };
  const originalFetch = globalThis.fetch;
  let pushRequest;
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith('/expired')) return new Response(null, { status: 410 });
    pushRequest = { url: String(url), options };
    return new Response(null, { status: 201 });
  };

  try {
    await worker.scheduled({}, env);
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(pushRequest.url, 'https://fcm.googleapis.com/fcm/send/abc');
  assert.equal(pushRequest.options.headers['Content-Encoding'], 'aes128gcm');
  assert.match(pushRequest.options.headers.Authorization, /^vapid t=/);

  const vapidToken = pushRequest.options.headers.Authorization
    .slice('vapid t='.length)
    .split(', k=')[0];
  const [jwtHeader, jwtPayload, jwtSignature] = vapidToken.split('.');
  assert.equal(
    JSON.parse(Buffer.from(jwtPayload, 'base64url').toString()).aud,
    'https://fcm.googleapis.com'
  );
  const signingKey = await webcrypto.subtle.importKey(
    'raw',
    vapidPublic,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify']
  );
  assert.equal(
    await webcrypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      signingKey,
      Buffer.from(jwtSignature, 'base64url'),
      encoder.encode(`${jwtHeader}.${jwtPayload}`)
    ),
    true
  );

  const encrypted = new Uint8Array(pushRequest.options.body);
  const salt = encrypted.slice(0, 16);
  const serverKeyLength = encrypted[20];
  const serverPublic = encrypted.slice(21, 21 + serverKeyLength);
  const serverPublicKey = await webcrypto.subtle.importKey(
    'raw',
    serverPublic,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );
  const sharedSecret = new Uint8Array(
    await webcrypto.subtle.deriveBits(
      { name: 'ECDH', public: serverPublicKey },
      receiverKeys.privateKey,
      256
    )
  );
  const inputKeyMaterial = await deriveHkdf(
    sharedSecret,
    authSecret,
    new Uint8Array([
      ...encoder.encode('WebPush: info\0'),
      ...receiverPublic,
      ...serverPublic
    ]),
    32
  );
  const contentKey = await deriveHkdf(
    inputKeyMaterial,
    salt,
    encoder.encode('Content-Encoding: aes128gcm\0'),
    16
  );
  const nonce = await deriveHkdf(
    inputKeyMaterial,
    salt,
    encoder.encode('Content-Encoding: nonce\0'),
    12
  );
  const aesKey = await webcrypto.subtle.importKey('raw', contentKey, 'AES-GCM', false, ['decrypt']);
  const decrypted = new Uint8Array(
    await webcrypto.subtle.decrypt(
      { name: 'AES-GCM', iv: nonce, tagLength: 128 },
      aesKey,
      encrypted.slice(21 + serverKeyLength)
    )
  );
  const payload = JSON.parse(decoder.decode(decrypted.slice(0, -1)));
  assert.equal(payload.title, schedule.title);
  assert.equal(payload.silent, false);

  const sentDevice = kv.values.get('push_device:test-device');
  assert.equal(sentDevice.schedule.length, 0);
  assert.equal(typeof sentDevice.sentReminders[schedule.key], 'number');
  assert.equal(kv.values.has('push_device:expired-device'), false);
  assert.equal(kv.putCount, 2);
});

test('scheduled push does not rewrite an unchanged future schedule', async () => {
  const schedule = {
    key: 'task-1|2026-12-31|12:00|0',
    title: 'Erinnerung: Testtermin',
    body: 'Jetzt fällig',
    triggerAt: Date.now() + 60000,
    silent: true
  };
  const kv = makeKv([
    [
      'push_device:test-device',
      {
        subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/abc' },
        schedule: [schedule],
        sentReminders: {}
      }
    ]
  ]);
  const env = {
    QUICKTASK_KV: kv,
    VAPID_PUBLIC_KEY: 'public-key',
    VAPID_PRIVATE_JWK: '{"d":"private-key"}',
    VAPID_SUBJECT: 'mailto:push@example.test'
  };

  await worker.scheduled({}, env);

  assert.equal(kv.putCount, 0);
  assert.deepEqual(kv.values.get('push_device:test-device').schedule, [schedule]);
});

test('push public-key endpoint reports missing VAPID setup', async () => {
  const request = new Request('https://worker.test/api/push/public-key');
  const response = await worker.fetch(request, { QUICKTASK_KV: makeKv([]) });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, 'Web Push ist auf dem Worker nicht konfiguriert');
});

test('push devices can register, update a schedule and unregister without Google OAuth', async () => {
  const token = 'a'.repeat(64);
  const tokenHash = Buffer.from(
    await webcrypto.subtle.digest('SHA-256', encoder.encode(token))
  ).toString('hex');
  const kv = makeKv([]);
  const env = {
    QUICKTASK_KV: kv,
    VAPID_PUBLIC_KEY: 'public-key',
    VAPID_PRIVATE_JWK: '{"d":"private-key"}',
    VAPID_SUBJECT: 'mailto:push@example.test'
  };
  const subscription = {
    endpoint: 'https://fcm.googleapis.com/fcm/send/subscription-id',
    keys: {
      p256dh: base64Url(new Uint8Array(65)),
      auth: base64Url(new Uint8Array(16))
    }
  };
  const registration = await worker.fetch(
    new Request('https://worker.test/api/push/device', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, subscription })
    }),
    env
  );
  assert.equal(registration.status, 200);
  assert.ok(kv.values.has(`push_device:${tokenHash}`));
  assert.equal(kv.putCount, 1);

  const repeatedRegistration = await worker.fetch(
    new Request('https://worker.test/api/push/device', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, subscription })
    }),
    env
  );
  assert.equal(repeatedRegistration.status, 200);
  assert.equal(kv.putCount, 1);

  const scheduledReminders = [{
    key: 'task-1|2026-12-31|12:00|0',
    title: 'Erinnerung: Testtermin',
    body: 'Jetzt fällig',
    triggerAt: Date.now() + 60000,
    silent: true
  }];
  const schedule = await worker.fetch(
    new Request('https://worker.test/api/push/schedule', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        schedule: scheduledReminders
      })
    }),
    env
  );
  assert.equal(schedule.status, 200);
  assert.equal(kv.values.get(`push_device:${tokenHash}`).schedule.length, 1);
  assert.equal(kv.putCount, 2);

  const repeatedSchedule = await worker.fetch(
    new Request('https://worker.test/api/push/schedule', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ schedule: scheduledReminders })
    }),
    env
  );
  assert.equal(repeatedSchedule.status, 200);
  assert.equal(kv.putCount, 2);

  const removal = await worker.fetch(
    new Request('https://worker.test/api/push/device', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` }
    }),
    env
  );
  assert.equal(removal.status, 200);
  assert.equal(kv.values.has(`push_device:${tokenHash}`), false);
});

test('push test endpoint requires a registered device token', async () => {
  const response = await worker.fetch(
    new Request('https://worker.test/api/push/test', {
      method: 'POST',
      headers: { Authorization: `Bearer ${'a'.repeat(64)}` }
    }),
    {
      QUICKTASK_KV: makeKv([]),
      VAPID_PUBLIC_KEY: 'public-key',
      VAPID_PRIVATE_JWK: '{"d":"private-key"}',
      VAPID_SUBJECT: 'mailto:push@example.test'
    }
  );
  assert.equal(response.status, 401);
});
