/**
 * QuickTask Sync Worker (Cloudflare Workers + KV + Google OAuth / Calendar)
 *
 * Aufgaben & Kurznotizen werden zentral in Cloudflare KV synchronisiert.
 * Das Google Refresh-Token wird sicher im Worker verwaltet, sodass alle
 * verbundenen Geräte dauerhaft ohne erneutes Login mit KV und Google Calendar
 * synchronisieren können.
 */

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_USERINFO_URL = 'https://www.googleapis.com/oauth2/v2/userinfo';
const GOOGLE_CALENDAR_BASE = 'https://www.googleapis.com/calendar/v3';

const KV_KEYS = {
  GOOGLE_AUTH: 'google_auth_v1',
  TASKS_DATA: 'tasks_data_v1',
  CALENDAR_STATE: 'calendar_state_v1'
};

const TOMBSTONE_RETENTION_MS = 30 * 86400000;

/* ============================================================================
   Hilfsfunktionen (Crypto, CORS, Logging)
   ========================================================================== */

function logEvent(level, event, details = {}) {
  const entry = {
    level,
    event,
    ts: new Date().toISOString(),
    ...details
  };
  if (level === 'error') {
    console.error(JSON.stringify(entry));
  } else {
    console.log(JSON.stringify(entry));
  }
}

function isAllowedOrigin(origin, env) {
  if (!origin) return false;
  try {
    const u = new URL(origin);
    if (
      (u.protocol === 'http:' || u.protocol === 'https:') &&
      (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]')
    ) {
      return true;
    }
    if (u.protocol === 'https:' && u.hostname.endsWith('.github.io')) {
      return true;
    }
    if (env.ALLOWED_ORIGINS) {
      const allowed = env.ALLOWED_ORIGINS.split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (allowed.includes(origin)) return true;
    }
  } catch {
    return false;
  }
  return false;
}

function buildCorsHeaders(request, env) {
  const origin = request.headers.get('Origin');
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin'
  };
  if (origin && isAllowedOrigin(origin, env)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

function jsonResponse(data, status, request, env) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...buildCorsHeaders(request, env)
    }
  });
}

function generateSecureToken(byteLength = 32) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(value) {
  const data = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function extractBearerToken(request) {
  const auth = request.headers.get('Authorization') || '';
  if (!auth.startsWith('Bearer ')) return null;
  const token = auth.slice(7).trim();
  return token.length > 0 ? token : null;
}

async function verifyDeviceToken(request, env) {
  const token = extractBearerToken(request);
  if (!token) return null;
  const hash = await sha256Hex(token);
  const record = await env.QUICKTASK_KV.get(`device:${hash}`, { type: 'json' });
  if (!record) return null;
  return { hash, record };
}

function encodeBase64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function decodeBase64Url(value) {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64 + '='.repeat((4 - base64.length % 4) % 4));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function concatBytes(...arrays) {
  const result = new Uint8Array(arrays.reduce((length, array) => length + array.length, 0));
  let offset = 0;
  for (const array of arrays) {
    result.set(array, offset);
    offset += array.length;
  }
  return result;
}

async function deriveHkdf(inputKey, salt, info, length) {
  const key = await crypto.subtle.importKey('raw', inputKey, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt, info },
      key,
      length * 8
    )
  );
}

async function sendWebPush(subscription, payload, env) {
  const endpoint = new URL(subscription.endpoint);
  if (endpoint.protocol !== 'https:') {
    throw new Error('Push-Endpunkt verwendet kein HTTPS');
  }

  const publicKey = decodeBase64Url(env.VAPID_PUBLIC_KEY);
  const uaPublicKey = decodeBase64Url(subscription.keys.p256dh);
  const authSecret = decodeBase64Url(subscription.keys.auth);
  if (publicKey.length !== 65 || uaPublicKey.length !== 65 || authSecret.length !== 16) {
    throw new Error('Ungültige Web-Push-Schlüssel');
  }

  const privateJwk = JSON.parse(env.VAPID_PRIVATE_JWK);
  const signingKey = await crypto.subtle.importKey(
    'jwk',
    privateJwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );
  const jwtHeader = encodeBase64Url(
    new TextEncoder().encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' }))
  );
  const jwtPayload = encodeBase64Url(
    new TextEncoder().encode(
      JSON.stringify({
        aud: endpoint.origin,
        exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60,
        sub: env.VAPID_SUBJECT
      })
    )
  );
  const unsignedJwt = `${jwtHeader}.${jwtPayload}`;
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      signingKey,
      new TextEncoder().encode(unsignedJwt)
    )
  );
  const vapidToken = `${unsignedJwt}.${encodeBase64Url(signature)}`;

  const ephemeralKeys = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  );
  const ephemeralPublicKey = new Uint8Array(
    await crypto.subtle.exportKey('raw', ephemeralKeys.publicKey)
  );
  const receiverPublicKey = await crypto.subtle.importKey(
    'raw',
    uaPublicKey,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );
  const sharedSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'ECDH', public: receiverPublicKey },
      ephemeralKeys.privateKey,
      256
    )
  );

  const keyInfo = concatBytes(
    new TextEncoder().encode('WebPush: info\0'),
    uaPublicKey,
    ephemeralPublicKey
  );
  const inputKeyMaterial = await deriveHkdf(sharedSecret, authSecret, keyInfo, 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const contentKey = await deriveHkdf(
    inputKeyMaterial,
    salt,
    new TextEncoder().encode('Content-Encoding: aes128gcm\0'),
    16
  );
  const nonce = await deriveHkdf(
    inputKeyMaterial,
    salt,
    new TextEncoder().encode('Content-Encoding: nonce\0'),
    12
  );
  const plaintext = concatBytes(
    new TextEncoder().encode(JSON.stringify(payload)),
    new Uint8Array([2])
  );
  if (plaintext.length > 3993) {
    throw new Error('Push-Nachricht ist zu groß');
  }
  const aesKey = await crypto.subtle.importKey('raw', contentKey, 'AES-GCM', false, ['encrypt']);
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce, tagLength: 128 },
      aesKey,
      plaintext
    )
  );
  const recordSize = new Uint8Array([0, 0, 16, 0]);
  const body = concatBytes(
    salt,
    recordSize,
    new Uint8Array([ephemeralPublicKey.length]),
    ephemeralPublicKey,
    encrypted
  );

  return fetch(subscription.endpoint, {
    method: 'POST',
    headers: {
      Authorization: `vapid t=${vapidToken}, k=${env.VAPID_PUBLIC_KEY}`,
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: '86400',
      Urgency: 'normal'
    },
    body
  });
}

async function verifyPushDeviceToken(request, env) {
  const token = extractBearerToken(request);
  if (!token || !/^[a-f0-9]{64}$/i.test(token)) return null;
  const hash = await sha256Hex(token);
  const record = await env.QUICKTASK_KV.get(`push_device:${hash}`, { type: 'json' });
  return record ? { hash, record } : null;
}

/* ============================================================================
   Merge & Tombstones
   ========================================================================== */

function pruneTombstones(tombstones) {
  const cutoff = Date.now() - TOMBSTONE_RETENTION_MS;
  const pruned = {};
  for (const [id, ts] of Object.entries(tombstones || {})) {
    if (Date.parse(ts) > cutoff) {
      pruned[id] = ts;
    }
  }
  return pruned;
}

function mergeCollections(remoteItems, clientItems, remoteTombs, clientTombs) {
  const mergedTombs = { ...(remoteTombs || {}) };
  for (const [id, ts] of Object.entries(clientTombs || {})) {
    if (!mergedTombs[id] || Date.parse(ts) > Date.parse(mergedTombs[id])) {
      mergedTombs[id] = ts;
    }
  }

  const byId = new Map();
  for (const item of [...(remoteItems || []), ...(clientItems || [])]) {
    if (!item || !item.id) continue;
    const deletedAt = mergedTombs[item.id];
    if (deletedAt && Date.parse(deletedAt) >= Date.parse(item.updatedAt || 0)) {
      continue;
    }
    const existing = byId.get(item.id);
    if (!existing || Date.parse(item.updatedAt || 0) >= Date.parse(existing.updatedAt || 0)) {
      // Bestehende calendarEventId erhalten, falls ein zweites Gerät sie noch nicht hatte
      const preservedEventId = item.calendarEventId || existing?.calendarEventId || null;
      byId.set(item.id, {
        ...item,
        calendarSyncEnabled:
          item.calendarSyncEnabled === undefined
            ? existing?.calendarSyncEnabled
            : item.calendarSyncEnabled,
        calendarEventId: preservedEventId
      });
    } else if (!existing.calendarEventId && item.calendarEventId) {
      byId.set(item.id, {
        ...existing,
        calendarSyncEnabled:
          existing.calendarSyncEnabled === undefined
            ? item.calendarSyncEnabled
            : existing.calendarSyncEnabled,
        calendarEventId: item.calendarEventId
      });
    } else if (
      existing.calendarSyncEnabled === undefined &&
      item.calendarSyncEnabled !== undefined
    ) {
      byId.set(item.id, {
        ...existing,
        calendarSyncEnabled: item.calendarSyncEnabled
      });
    }
  }

  return {
    items: Array.from(byId.values()),
    tombstones: pruneTombstones(mergedTombs)
  };
}

/* ============================================================================
   Google OAuth & Access-Token-Verwaltung
   ========================================================================== */

async function getValidGoogleAccessToken(env, forceRefresh = false) {
  const auth = await env.QUICKTASK_KV.get(KV_KEYS.GOOGLE_AUTH, { type: 'json' });
  if (!auth?.refreshToken) {
    return { token: null, needsReconnect: true, email: auth?.email || null };
  }

  if (!forceRefresh && auth.accessToken && auth.expiresAt && Date.now() < auth.expiresAt - 60000) {
    return { token: auth.accessToken, needsReconnect: false, email: auth.email || null };
  }

  if (!env.GOOGLE_CLIENT_SECRET) {
    return { token: null, needsReconnect: false, email: auth.email || null, missingSecret: true };
  }

  const body = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    client_secret: env.GOOGLE_CLIENT_SECRET,
    refresh_token: auth.refreshToken,
    grant_type: 'refresh_token'
  });

  const res = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString()
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    logEvent('error', 'google_token_refresh_failed', { status: res.status, errText });
    const invalidGrant = errText.includes('invalid_grant');
    if (invalidGrant) {
      await env.QUICKTASK_KV.put(
        KV_KEYS.GOOGLE_AUTH,
        JSON.stringify({ ...auth, accessToken: null, expiresAt: 0, refreshToken: null })
      );
    }
    return { token: null, needsReconnect: invalidGrant, email: auth.email || null };
  }

  const tokenData = await res.json();
  const expiresIn = Number(tokenData.expires_in || 3600);
  const updatedAuth = {
    ...auth,
    accessToken: tokenData.access_token,
    expiresAt: Date.now() + expiresIn * 1000,
    refreshToken: tokenData.refresh_token || auth.refreshToken
  };

  await env.QUICKTASK_KV.put(KV_KEYS.GOOGLE_AUTH, JSON.stringify(updatedAuth));
  return { token: updatedAuth.accessToken, needsReconnect: false, email: updatedAuth.email || null };
}

/* ============================================================================
   Google Calendar Sync
   ========================================================================== */

function parseISODate(isoDate) {
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(y, m - 1, d);
}

function toISODate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function buildCalendarEventBody(task, env, timeZone = 'Europe/Berlin') {
  const baseDate = parseISODate(task.dueDate);
  const durationMinutes = Number(env.DEFAULT_EVENT_DURATION_MINUTES || 30);

  const descriptionParts = ['Erstellt mit QuickTask'];
  if (task.waitingFor) {
    descriptionParts.push(`Wartet auf: ${task.waitingFor}`);
  }

  const event = {
    summary: task.waitingFor ? `⏳ ${task.title}` : task.title,
    description: descriptionParts.join('\n'),
    reminders: { useDefault: true }
  };

  if (task.dueTime) {
    const [hh, mm] = task.dueTime.split(':').map(Number);
    const startLocal =
      `${task.dueDate}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00`;
    const endTotalMin = hh * 60 + mm + durationMinutes;
    const endMinutesDay = endTotalMin % 1440;
    const addDays = Math.floor(endTotalMin / 1440);
    const endDateObj = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate() + addDays);
    const endLocal =
      `${toISODate(endDateObj)}T${String(Math.floor(endMinutesDay / 60)).padStart(2, '0')}:${String(endMinutesDay % 60).padStart(2, '0')}:00`;
    event.start = { dateTime: startLocal, timeZone };
    event.end = { dateTime: endLocal, timeZone };
  } else {
    const endDate = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate() + 1);
    event.start = { date: task.dueDate };
    event.end = { date: toISODate(endDate) };
  }

  event.recurrence = task.recurrence ? [task.recurrence] : null;
  return event;
}

async function calendarFetch(path, accessToken, env, options = {}) {
  const calendarId = encodeURIComponent(env.CALENDAR_ID || 'primary');
  const url = `${GOOGLE_CALENDAR_BASE}/calendars/${calendarId}${path}`;
  const response = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });

  if (response.status === 204 || response.status === 404 || response.status === 410) {
    return { status: response.status, data: null };
  }

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    const err = new Error(`Calendar API (${response.status}): ${errText}`);
    err.status = response.status;
    throw err;
  }

  const data = await response.json();
  return { status: response.status, data };
}

function taskCalendarSignature(task) {
  return JSON.stringify([
    task.title || '',
    task.dueDate || null,
    task.dueTime || null,
    task.recurrence || null,
    Boolean(task.completed),
    task.waitingFor || null,
    task.calendarSyncEnabled !== false
  ]);
}

function shouldHaveCalendarEvent(task) {
  return (
    task.calendarSyncEnabled !== false &&
    Boolean(task.dueDate) &&
    (!task.completed || Boolean(task.recurrence))
  );
}

async function syncChangedTasksWithCalendar(items, tombstones, existingItems, env, timeZone) {
  const calendarState = (await env.QUICKTASK_KV.get(KV_KEYS.CALENDAR_STATE, { type: 'json' })) || {};
  const existingById = new Map((existingItems || []).map((i) => [i.id, i]));

  const tasksToUpdate = [];
  const eventIdsToDelete = [];

  for (const item of items) {
    const sig = taskCalendarSignature(item);
    const prev = calendarState[item.id];
    const shouldHaveEvent = shouldHaveCalendarEvent(item);

    if (!prev) {
      if (shouldHaveEvent || item.calendarEventId) {
        tasksToUpdate.push({ item, sig });
      }
    } else if (prev.sig !== sig) {
      tasksToUpdate.push({ item, sig });
    } else if (prev.eventId && !item.calendarEventId && shouldHaveEvent) {
      item.calendarEventId = prev.eventId;
    }
  }

  for (const [id] of Object.entries(tombstones || {})) {
    const knownEventId = calendarState[id]?.eventId || existingById.get(id)?.calendarEventId;
    if (knownEventId) {
      eventIdsToDelete.push({ id, eventId: knownEventId });
    }
  }

  if (tasksToUpdate.length === 0 && eventIdsToDelete.length === 0) {
    return { items, googleNeedsReconnect: false };
  }

  let tokenResult = await getValidGoogleAccessToken(env);
  if (!tokenResult.token) {
    return {
      items,
      googleNeedsReconnect: Boolean(tokenResult.needsReconnect),
      calendarError: tokenResult.missingSecret ? 'missing_client_secret' : 'no_google_token'
    };
  }

  let accessToken = tokenResult.token;
  let stateChanged = false;

  const runWithRetry = async (fn) => {
    try {
      return await fn(accessToken);
    } catch (err) {
      if (err.status === 401) {
        const refreshed = await getValidGoogleAccessToken(env, true);
        if (refreshed.token) {
          accessToken = refreshed.token;
          return await fn(accessToken);
        }
      }
      throw err;
    }
  };

  for (const { item, sig } of tasksToUpdate) {
    const shouldHaveEvent = shouldHaveCalendarEvent(item);
    const currentEventId = item.calendarEventId || calendarState[item.id]?.eventId || null;

    try {
      if (!shouldHaveEvent) {
        if (currentEventId) {
          await runWithRetry((tok) =>
            calendarFetch(`/events/${encodeURIComponent(currentEventId)}`, tok, env, { method: 'DELETE' })
          );
        }
        item.calendarEventId = null;
        calendarState[item.id] = { eventId: null, sig };
        stateChanged = true;
        continue;
      }

      const body = buildCalendarEventBody(item, env, timeZone);
      let nextEventId = null;

      if (currentEventId) {
        const res = await runWithRetry((tok) =>
          calendarFetch(`/events/${encodeURIComponent(currentEventId)}`, tok, env, {
            method: 'PATCH',
            body: JSON.stringify(body)
          })
        );
        if (res.status !== 404 && res.status !== 410 && res.data?.id) {
          nextEventId = res.data.id;
        }
      }

      if (!nextEventId) {
        const created = await runWithRetry((tok) =>
          calendarFetch('/events', tok, env, {
            method: 'POST',
            body: JSON.stringify(body)
          })
        );
        nextEventId = created.data?.id || null;
      }

      item.calendarEventId = nextEventId;
      calendarState[item.id] = { eventId: nextEventId, sig };
      stateChanged = true;
    } catch (err) {
      logEvent('error', 'calendar_sync_item_failed', { taskId: item.id, message: err.message });
    }
  }

  for (const { id, eventId } of eventIdsToDelete) {
    try {
      await runWithRetry((tok) =>
        calendarFetch(`/events/${encodeURIComponent(eventId)}`, tok, env, { method: 'DELETE' })
      );
      delete calendarState[id];
      stateChanged = true;
    } catch (err) {
      logEvent('error', 'calendar_delete_failed', { taskId: id, eventId, message: err.message });
    }
  }

  if (stateChanged) {
    await env.QUICKTASK_KV.put(KV_KEYS.CALENDAR_STATE, JSON.stringify(calendarState));
  }

  return { items, googleNeedsReconnect: false };
}

/* ============================================================================
   Route Handlers
   ========================================================================== */

async function handleAuthLogin(request, env, url) {
  const redirectTarget = url.searchParams.get('redirect') || '';
  let redirectOrigin = '';
  try {
    redirectOrigin = new URL(redirectTarget).origin;
  } catch {
    return jsonResponse({ error: 'Ungültige Redirect-URL' }, 400, request, env);
  }

  if (!isAllowedOrigin(redirectOrigin, env)) {
    return jsonResponse(
      {
        error: 'Redirect-Origin nicht erlaubt',
        origin: redirectOrigin || null
      },
      403,
      request,
      env
    );
  }

  const state = generateSecureToken(24);
  await env.QUICKTASK_KV.put(
    `oauth_state:${state}`,
    JSON.stringify({ redirectTarget, createdAt: Date.now() }),
    { expirationTtl: 600 }
  );

  const authUrl = new URL(GOOGLE_AUTH_URL);
  authUrl.searchParams.set('client_id', env.GOOGLE_CLIENT_ID);
  authUrl.searchParams.set('redirect_uri', `${url.origin}/auth/callback`);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set(
    'scope',
    'https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/userinfo.email'
  );
  authUrl.searchParams.set('access_type', 'offline');
  authUrl.searchParams.set('prompt', 'consent');
  authUrl.searchParams.set('state', state);

  return Response.redirect(authUrl.toString(), 302);
}

async function handleAuthCallback(request, env, url) {
  const errorParam = url.searchParams.get('error');
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');

  if (errorParam) {
    return new Response(`Google-Anmeldung abgebrochen: ${errorParam}`, { status: 400 });
  }

  if (!code || !state) {
    return new Response('Fehlender OAuth-Code oder State.', { status: 400 });
  }

  const stateData = await env.QUICKTASK_KV.get(`oauth_state:${state}`, { type: 'json' });
  await env.QUICKTASK_KV.delete(`oauth_state:${state}`);
  if (!stateData?.redirectTarget) {
    return new Response('Ungültiger oder abgelaufener Login-State.', { status: 400 });
  }

  if (!env.GOOGLE_CLIENT_SECRET) {
    return new Response('Server-Konfiguration unvollständig (GOOGLE_CLIENT_SECRET fehlt).', { status: 500 });
  }

  const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: `${url.origin}/auth/callback`,
      grant_type: 'authorization_code'
    }).toString()
  });

  if (!tokenRes.ok) {
    const errText = await tokenRes.text().catch(() => '');
    logEvent('error', 'oauth_code_exchange_failed', { status: tokenRes.status, errText });
    return new Response('Token-Austausch mit Google fehlgeschlagen.', { status: 502 });
  }

  const tokenJson = await tokenRes.json();

  const userRes = await fetch(GOOGLE_USERINFO_URL, {
    headers: { Authorization: `Bearer ${tokenJson.access_token}` }
  });
  if (!userRes.ok) {
    return new Response('Benutzerprofil konnte nicht abgerufen werden.', { status: 502 });
  }
  const userInfo = await userRes.json();
  const email = (userInfo.email || '').toLowerCase();

  if (env.ALLOWED_EMAIL) {
    const allowed = env.ALLOWED_EMAIL.trim().toLowerCase();
    if (email !== allowed) {
      logEvent('warn', 'unauthorized_email_blocked', { email });
      return new Response('Dieses Google-Konto ist für diesen Worker nicht freigeschaltet.', { status: 403 });
    }
  }

  const existingAuth = (await env.QUICKTASK_KV.get(KV_KEYS.GOOGLE_AUTH, { type: 'json' })) || {};
  const expiresIn = Number(tokenJson.expires_in || 3600);
  await env.QUICKTASK_KV.put(
    KV_KEYS.GOOGLE_AUTH,
    JSON.stringify({
      email,
      refreshToken: tokenJson.refresh_token || existingAuth.refreshToken || null,
      accessToken: tokenJson.access_token,
      expiresAt: Date.now() + expiresIn * 1000,
      updatedAt: new Date().toISOString()
    })
  );

  const deviceToken = generateSecureToken(32);
  const deviceHash = await sha256Hex(deviceToken);
  await env.QUICKTASK_KV.put(
    `device:${deviceHash}`,
    JSON.stringify({
      email,
      createdAt: new Date().toISOString(),
      userAgent: (request.headers.get('User-Agent') || '').slice(0, 120)
    })
  );

  const redirectUrl = new URL(stateData.redirectTarget);
  redirectUrl.hash = `qt_token=${encodeURIComponent(deviceToken)}`;
  return Response.redirect(redirectUrl.toString(), 302);
}

async function handleAuthLogout(request, env) {
  const auth = await verifyDeviceToken(request, env);
  if (auth) {
    await env.QUICKTASK_KV.delete(`device:${auth.hash}`);
  }
  return jsonResponse({ ok: true }, 200, request, env);
}

async function handleStatus(request, env) {
  const auth = await verifyDeviceToken(request, env);
  if (!auth) {
    return jsonResponse({ authenticated: false }, 401, request, env);
  }
  const googleAuth = await env.QUICKTASK_KV.get(KV_KEYS.GOOGLE_AUTH, { type: 'json' });
  return jsonResponse(
    {
      authenticated: true,
      email: auth.record.email || googleAuth?.email || null,
      googleConnected: Boolean(googleAuth?.refreshToken)
    },
    200,
    request,
    env
  );
}

async function handleSync(request, env) {
  const auth = await verifyDeviceToken(request, env);
  if (!auth) {
    return jsonResponse({ error: 'Nicht angemeldet' }, 401, request, env);
  }

  const remoteData = (await env.QUICKTASK_KV.get(KV_KEYS.TASKS_DATA, { type: 'json' })) || {
    items: [],
    tombstones: {}
  };

  if (request.method === 'GET') {
    return jsonResponse(
      {
        updatedAt: remoteData.updatedAt || null,
        items: remoteData.items || [],
        tombstones: remoteData.tombstones || {}
      },
      200,
      request,
      env
    );
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: 'Ungültiges JSON' }, 400, request, env);
  }

  const clientItems = Array.isArray(body?.items) ? body.items : [];
  const clientTombs = body?.tombstones && typeof body.tombstones === 'object' ? body.tombstones : {};
  const timeZone = typeof body?.timeZone === 'string' && body.timeZone ? body.timeZone : 'Europe/Berlin';

  const merged = mergeCollections(
    remoteData.items || [],
    clientItems,
    remoteData.tombstones || {},
    clientTombs
  );

  const calResult = await syncChangedTasksWithCalendar(
    merged.items,
    merged.tombstones,
    remoteData.items || [],
    env,
    timeZone
  );

  const remoteItems = remoteData.items || [];
  const remoteTombstones = remoteData.tombstones || {};
  const hasChanges =
    JSON.stringify(calResult.items) !== JSON.stringify(remoteItems) ||
    JSON.stringify(merged.tombstones) !== JSON.stringify(remoteTombstones);
  const updatedAt = hasChanges ? new Date().toISOString() : remoteData.updatedAt || null;

  if (hasChanges) {
    await env.QUICKTASK_KV.put(
      KV_KEYS.TASKS_DATA,
      JSON.stringify({
        version: 2,
        updatedAt,
        items: calResult.items,
        tombstones: merged.tombstones
      })
    );
  }

  return jsonResponse(
    {
      updatedAt,
      items: calResult.items,
      tombstones: merged.tombstones,
      googleNeedsReconnect: Boolean(calResult.googleNeedsReconnect)
    },
    200,
    request,
    env
  );
}

function getVapidConfiguration(env) {
  return Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_JWK && env.VAPID_SUBJECT);
}

async function handlePushPublicKey(request, env) {
  if (!getVapidConfiguration(env)) {
    return jsonResponse({ error: 'Web Push ist auf dem Worker nicht konfiguriert' }, 503, request, env);
  }
  return jsonResponse({ publicKey: env.VAPID_PUBLIC_KEY }, 200, request, env);
}

async function handlePushDeviceRegistration(request, env) {
  if (!getVapidConfiguration(env)) {
    return jsonResponse({ error: 'Web Push ist auf dem Worker nicht konfiguriert' }, 503, request, env);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: 'Ungültiges JSON' }, 400, request, env);
  }

  const token = typeof body?.token === 'string' ? body.token : '';
  const subscription = body?.subscription;
  if (!/^[a-f0-9]{64}$/i.test(token) || !subscription || typeof subscription !== 'object') {
    return jsonResponse({ error: 'Ungültige Geräte- oder Push-Daten' }, 400, request, env);
  }

  let endpoint;
  let p256dh;
  let auth;
  try {
    endpoint = new URL(subscription.endpoint);
    p256dh = decodeBase64Url(subscription.keys?.p256dh || '');
    auth = decodeBase64Url(subscription.keys?.auth || '');
  } catch {
    return jsonResponse({ error: 'Ungültiges Push-Abonnement' }, 400, request, env);
  }
  const allowedPushDomains = [
    'fcm.googleapis.com',
    'push.services.mozilla.com',
    'push.apple.com',
    'notify.windows.com',
    'wns.windows.com'
  ];
  if (
    endpoint.protocol !== 'https:' ||
    endpoint.href.length > 2048 ||
    endpoint.username ||
    endpoint.password ||
    (endpoint.port && endpoint.port !== '443') ||
    !allowedPushDomains.some(
      (domain) => endpoint.hostname === domain || endpoint.hostname.endsWith(`.${domain}`)
    ) ||
    p256dh.length !== 65 ||
    auth.length !== 16
  ) {
    return jsonResponse({ error: 'Ungültiges Push-Abonnement' }, 400, request, env);
  }

  const hash = await sha256Hex(token);
  const key = `push_device:${hash}`;
  const existing = (await env.QUICKTASK_KV.get(key, { type: 'json' })) || {};
  const nextSubscription = {
    endpoint: endpoint.href,
    keys: {
      p256dh: subscription.keys.p256dh,
      auth: subscription.keys.auth
    }
  };
  const existingKeys = existing.subscription?.keys || {};
  const sameSubscription =
    existing.subscription?.endpoint === nextSubscription.endpoint &&
    existingKeys.p256dh === nextSubscription.keys.p256dh &&
    existingKeys.auth === nextSubscription.keys.auth;
  const hasPushState =
    Array.isArray(existing.schedule) &&
    existing.sentReminders &&
    typeof existing.sentReminders === 'object' &&
    !Array.isArray(existing.sentReminders);

  if (!sameSubscription || !hasPushState) {
    await env.QUICKTASK_KV.put(
      key,
      JSON.stringify({
        ...existing,
        subscription: nextSubscription,
        schedule: Array.isArray(existing.schedule) ? existing.schedule : [],
        sentReminders: hasPushState ? existing.sentReminders : {},
        updatedAt: new Date().toISOString()
      })
    );
  }
  return jsonResponse({ registered: true }, 200, request, env);
}

async function handlePushScheduleUpdate(request, env) {
  const auth = await verifyPushDeviceToken(request, env);
  if (!auth) {
    return jsonResponse({ error: 'Push-Gerät nicht registriert' }, 401, request, env);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: 'Ungültiges JSON' }, 400, request, env);
  }
  if (!Array.isArray(body?.schedule) || body.schedule.length > 2000) {
    return jsonResponse({ error: 'Ungültiger Erinnerungsplan' }, 400, request, env);
  }

  const scheduleByKey = new Map();
  for (const reminder of body.schedule) {
    if (
      !reminder ||
      typeof reminder.key !== 'string' ||
      reminder.key.length < 1 ||
      reminder.key.length > 256 ||
      typeof reminder.title !== 'string' ||
      reminder.title.length < 1 ||
      reminder.title.length > 256 ||
      typeof reminder.body !== 'string' ||
      reminder.body.length > 512 ||
      !Number.isSafeInteger(reminder.triggerAt) ||
      reminder.triggerAt < Date.now() - 30 * 60 * 1000
    ) {
      return jsonResponse({ error: 'Ungültiger Eintrag im Erinnerungsplan' }, 400, request, env);
    }
    scheduleByKey.set(reminder.key, {
      key: reminder.key,
      title: reminder.title,
      body: reminder.body,
      triggerAt: reminder.triggerAt,
      silent: reminder.silent !== false
    });
  }

  const cutoff = Date.now() - 30 * 86400000;
  const sentReminders = Object.fromEntries(
    Object.entries(auth.record.sentReminders || {}).filter(([, timestamp]) => timestamp > cutoff)
  );
  const schedule = Array.from(scheduleByKey.values()).sort((a, b) => a.key.localeCompare(b.key));
  const existingSchedule = Array.isArray(auth.record.schedule) ? auth.record.schedule : [];
  const existingSentReminders = auth.record.sentReminders || {};
  const scheduleChanged = JSON.stringify(existingSchedule) !== JSON.stringify(schedule);
  const sentRemindersChanged =
    JSON.stringify(existingSentReminders) !== JSON.stringify(sentReminders);

  if (scheduleChanged || sentRemindersChanged) {
    await env.QUICKTASK_KV.put(
      `push_device:${auth.hash}`,
      JSON.stringify({
        ...auth.record,
        schedule,
        sentReminders,
        updatedAt: new Date().toISOString()
      })
    );
  }
  logEvent('info', 'push_schedule_updated', { scheduledCount: scheduleByKey.size });
  return jsonResponse({ scheduled: scheduleByKey.size }, 200, request, env);
}

async function handlePushTest(request, env) {
  const auth = await verifyPushDeviceToken(request, env);
  if (!auth) {
    return jsonResponse({ error: 'Push-Gerät nicht registriert' }, 401, request, env);
  }
  if (!getVapidConfiguration(env)) {
    return jsonResponse({ error: 'Web Push ist auf dem Worker nicht konfiguriert' }, 503, request, env);
  }

  const response = await sendWebPush(
    auth.record.subscription,
    {
      title: 'QuickTask-Test',
      body: 'Push-Zustellung für dieses Gerät funktioniert.',
      tag: `quicktask-push-test-${auth.hash.slice(0, 12)}`,
      silent: false
    },
    env
  );
  if (response.status === 404 || response.status === 410) {
    await env.QUICKTASK_KV.delete(`push_device:${auth.hash}`);
    return jsonResponse({ error: 'Push-Abonnement ist abgelaufen. Bitte Push erneut einrichten.' }, 410, request, env);
  }
  if (!response.ok) {
    throw new Error(`Push-Dienst antwortete mit HTTP ${response.status}`);
  }

  logEvent('info', 'push_test_accepted', { status: response.status });
  return jsonResponse({ accepted: true }, 200, request, env);
}

async function handlePushDeviceRemoval(request, env) {
  const auth = await verifyPushDeviceToken(request, env);
  if (!auth) {
    return jsonResponse({ error: 'Push-Gerät nicht registriert' }, 401, request, env);
  }
  await env.QUICKTASK_KV.delete(`push_device:${auth.hash}`);
  return jsonResponse({ removed: true }, 200, request, env);
}

async function dispatchDueReminders(env) {
  if (!getVapidConfiguration(env)) return;

  const now = Date.now();
  const maxLatenessMs = 30 * 60 * 1000;
  let cursor;
  do {
    const page = await env.QUICKTASK_KV.list({
      prefix: 'push_device:',
      ...(cursor ? { cursor } : {})
    });

    for (const listedKey of page.keys) {
      const key = listedKey.name;
      let record = await env.QUICKTASK_KV.get(key, { type: 'json' });
      if (!record?.subscription || !Array.isArray(record.schedule)) continue;

      let persistedRecord = JSON.stringify(record);
      const retainedSent = Object.fromEntries(
        Object.entries(record.sentReminders || {}).filter(
          ([, timestamp]) => timestamp > now - 30 * 86400000
        )
      );
      record = { ...record, sentReminders: retainedSent };
      let removeDevice = false;
      let recordChanged = JSON.stringify(record) !== persistedRecord;

      for (const reminder of [...record.schedule]) {
        if (reminder.triggerAt > now) continue;
        if (
          now - reminder.triggerAt > maxLatenessMs ||
          record.sentReminders[reminder.key]
        ) {
          record.schedule = record.schedule.filter((entry) => entry.key !== reminder.key);
          recordChanged = true;
          continue;
        }

        record.schedule = record.schedule.filter((entry) => entry.key !== reminder.key);
        record.sentReminders[reminder.key] = now;
        record.updatedAt = new Date().toISOString();
        await env.QUICKTASK_KV.put(key, JSON.stringify(record));
        persistedRecord = JSON.stringify(record);
        recordChanged = false;

        try {
          const response = await sendWebPush(
            record.subscription,
            {
              title: reminder.title,
              body: reminder.body,
              tag: `quicktask-${reminder.key}`,
              silent: reminder.silent
            },
            env
          );
          if (response.status === 404 || response.status === 410) {
            await env.QUICKTASK_KV.delete(key);
            removeDevice = true;
            break;
          }
          if (!response.ok) {
            throw new Error(`Push-Dienst antwortete mit HTTP ${response.status}`);
          }
          logEvent('info', 'push_delivery_accepted', {
            status: response.status,
            scheduledCount: record.schedule.length
          });
        } catch (error) {
          delete record.sentReminders[reminder.key];
          record.schedule.push(reminder);
          record.updatedAt = new Date().toISOString();
          await env.QUICKTASK_KV.put(key, JSON.stringify(record));
          persistedRecord = JSON.stringify(record);
          recordChanged = false;
          logEvent('error', 'push_delivery_failed', {
            status: error?.status || null,
            message: error?.message || String(error)
          });
          break;
        }
      }

      if (!removeDevice && recordChanged) {
        record.updatedAt = new Date().toISOString();
        await env.QUICKTASK_KV.put(key, JSON.stringify(record));
      }
    }

    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: buildCorsHeaders(request, env) });
    }

    const url = new URL(request.url);

    try {
      if (url.pathname === '/health' && request.method === 'GET') {
        return jsonResponse(
          {
            ok: true,
            googleClientConfigured: Boolean(env.GOOGLE_CLIENT_ID),
            googleSecretConfigured: Boolean(env.GOOGLE_CLIENT_SECRET)
          },
          200,
          request,
          env
        );
      }

      if (url.pathname === '/auth/login' && request.method === 'GET') {
        return await handleAuthLogin(request, env, url);
      }

      if (url.pathname === '/auth/callback' && request.method === 'GET') {
        return await handleAuthCallback(request, env, url);
      }

      if (url.pathname === '/auth/logout' && request.method === 'POST') {
        return await handleAuthLogout(request, env);
      }

      if (url.pathname === '/api/status' && request.method === 'GET') {
        return await handleStatus(request, env);
      }

      if (url.pathname === '/api/sync' && (request.method === 'GET' || request.method === 'POST')) {
        return await handleSync(request, env);
      }

      if (url.pathname === '/api/push/public-key' && request.method === 'GET') {
        return await handlePushPublicKey(request, env);
      }

      if (url.pathname === '/api/push/device' && request.method === 'POST') {
        return await handlePushDeviceRegistration(request, env);
      }

      if (url.pathname === '/api/push/schedule' && request.method === 'POST') {
        return await handlePushScheduleUpdate(request, env);
      }

      if (url.pathname === '/api/push/test' && request.method === 'POST') {
        return await handlePushTest(request, env);
      }

      if (url.pathname === '/api/push/device' && request.method === 'DELETE') {
        return await handlePushDeviceRemoval(request, env);
      }

      return jsonResponse({ error: 'Not found' }, 404, request, env);
    } catch (err) {
      logEvent('error', 'unhandled_worker_error', {
        path: url.pathname,
        message: err?.message || String(err)
      });
      return jsonResponse({ error: 'Interner Serverfehler' }, 500, request, env);
    }
  },

  async scheduled(_event, env) {
    await dispatchDueReminders(env);
  }
};
