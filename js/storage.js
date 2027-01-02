/**
 * QuickTask — Offline-First Storage & Cloudflare Worker Auto-Sync
 *
 * Speichert alle Aufgaben und Kurznotizen sofort lokal in localStorage.
 * Ist ein Gerät einmal über den Cloudflare Worker verbunden, bleibt das
 * Geräte-Token persistent gespeichert und synchronisiert beim Start und bei
 * Änderungen mit Cloudflare KV und Google Calendar. Solange die App geöffnet
 * ist, fragt sie Änderungen anderer Geräte stündlich schreibgeschützt ab.
 */

import { CONFIG, isSyncConfigured } from './config.js';

const STORAGE_KEYS = {
  ITEMS: 'quicktask_items_v1',
  TOMBSTONES: 'quicktask_deleted_v1',
  REMINDER_SETTINGS: 'quicktask_reminder_settings_v1',
  FIRED_REMINDERS: 'quicktask_fired_reminders_v1',
  PUSH_DEVICE_TOKEN: 'quicktask_push_device_token_v1',
  THEME: 'quicktask_theme_v1',
  SHOW_COMPLETED: 'quicktask_show_completed_v1',
  DEVICE_TOKEN: 'quicktask_worker_token_v1',
  ACCOUNT_EMAIL: 'quicktask_worker_email_v1'
};

const TOMBSTONE_RETENTION_MS = 30 * 86400000;

let statusListener = null;
let syncCompleteListener = null;
let syncTimer = null;
let pollTimer = null;
let inFlightSync = null;
let pendingUpload = false;
let lastSyncSuccessAt = 0;
let listenersBound = false;

/* ============================================================================
   Lokale Persistenz (localStorage)
   ========================================================================== */

export function loadLocalItems() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.ITEMS);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveLocalItems(items) {
  localStorage.setItem(STORAGE_KEYS.ITEMS, JSON.stringify(items));
}

export function loadTombstones() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.TOMBSTONES);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function saveTombstones(tombstones) {
  const cutoff = Date.now() - TOMBSTONE_RETENTION_MS;
  const pruned = {};
  for (const [id, ts] of Object.entries(tombstones || {})) {
    if (Date.parse(ts) > cutoff) {
      pruned[id] = ts;
    }
  }
  localStorage.setItem(STORAGE_KEYS.TOMBSTONES, JSON.stringify(pruned));
}

export function loadThemePreference() {
  return localStorage.getItem(STORAGE_KEYS.THEME) || 'system';
}

export function saveThemePreference(theme) {
  localStorage.setItem(STORAGE_KEYS.THEME, theme);
}

export function loadShowCompleted() {
  return localStorage.getItem(STORAGE_KEYS.SHOW_COMPLETED) === 'true';
}

export function saveShowCompleted(show) {
  localStorage.setItem(STORAGE_KEYS.SHOW_COMPLETED, String(Boolean(show)));
}

const DEFAULT_REMINDER_SETTINGS = {
  atDueTime: true,
  offsetsMinutes: [],
  customOffsetEnabled: false,
  customAmount: 1,
  customUnit: 'hours',
  soundEnabled: false,
  pushEnabled: false
};

export function loadReminderSettings() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.REMINDER_SETTINGS);
    const saved = raw ? JSON.parse(raw) : {};
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
      return { ...DEFAULT_REMINDER_SETTINGS };
    }

    return {
      ...DEFAULT_REMINDER_SETTINGS,
      atDueTime: saved.atDueTime !== false,
      offsetsMinutes: Array.isArray(saved.offsetsMinutes)
        ? saved.offsetsMinutes.filter((value) => [60, 360, 1440].includes(value))
        : [],
      customOffsetEnabled: saved.customOffsetEnabled === true,
      customAmount: Number.isInteger(saved.customAmount)
        ? Math.min(365, Math.max(1, saved.customAmount))
        : 1,
      customUnit: ['minutes', 'hours', 'days'].includes(saved.customUnit)
        ? saved.customUnit
        : 'hours',
      soundEnabled: saved.soundEnabled === true,
      pushEnabled: saved.pushEnabled === true
    };
  } catch {
    return { ...DEFAULT_REMINDER_SETTINGS };
  }
}

export function saveReminderSettings(settings) {
  localStorage.setItem(STORAGE_KEYS.REMINDER_SETTINGS, JSON.stringify(settings));
}

export function loadFiredReminderKeys() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.FIRED_REMINDERS);
    const parsed = raw ? JSON.parse(raw) : [];
    const cutoff = Date.now() - 30 * 86400000;
    return Array.isArray(parsed)
      ? parsed.filter((entry) => entry && Number.isFinite(entry.timestamp) && entry.timestamp > cutoff)
      : [];
  } catch {
    return [];
  }
}

export function saveFiredReminderKeys(entries) {
  localStorage.setItem(STORAGE_KEYS.FIRED_REMINDERS, JSON.stringify(entries));
}

export function loadPushDeviceToken() {
  return localStorage.getItem(STORAGE_KEYS.PUSH_DEVICE_TOKEN) || null;
}

export function savePushDeviceToken(token) {
  if (token) {
    localStorage.setItem(STORAGE_KEYS.PUSH_DEVICE_TOKEN, token);
  } else {
    localStorage.removeItem(STORAGE_KEYS.PUSH_DEVICE_TOKEN);
  }
}

function loadDeviceToken() {
  return localStorage.getItem(STORAGE_KEYS.DEVICE_TOKEN) || null;
}

function saveDeviceToken(token) {
  if (token) {
    localStorage.setItem(STORAGE_KEYS.DEVICE_TOKEN, token);
  } else {
    localStorage.removeItem(STORAGE_KEYS.DEVICE_TOKEN);
  }
}

export function getConnectedEmail() {
  return localStorage.getItem(STORAGE_KEYS.ACCOUNT_EMAIL) || null;
}

function saveConnectedEmail(email) {
  if (email) {
    localStorage.setItem(STORAGE_KEYS.ACCOUNT_EMAIL, email);
  } else {
    localStorage.removeItem(STORAGE_KEYS.ACCOUNT_EMAIL);
  }
}

export function isWorkerConnected() {
  return Boolean(isSyncConfigured() && loadDeviceToken());
}

/* ============================================================================
   Status & Merge
   ========================================================================== */

function notifyStatus(status, message = '') {
  if (typeof statusListener === 'function') {
    statusListener({ status, message });
  }
}

function mergeCollections(remoteItems, localItems, remoteTombs, localTombs) {
  const mergedTombs = { ...(localTombs || {}) };
  for (const [id, ts] of Object.entries(remoteTombs || {})) {
    if (!mergedTombs[id] || Date.parse(ts) > Date.parse(mergedTombs[id])) {
      mergedTombs[id] = ts;
    }
  }

  const byId = new Map();
  for (const item of [...(remoteItems || []), ...(localItems || [])]) {
    if (!item || !item.id) continue;
    const deletedAt = mergedTombs[item.id];
    if (deletedAt && Date.parse(deletedAt) >= Date.parse(item.updatedAt || 0)) {
      continue;
    }
    const existing = byId.get(item.id);
    if (!existing || Date.parse(item.updatedAt || 0) >= Date.parse(existing.updatedAt || 0)) {
      const calendarSyncDisabled =
        item.calendarSyncEnabled === false && existing?.calendarSyncEnabled === false;
      byId.set(item.id, {
        ...item,
        calendarSyncEnabled:
          item.calendarSyncEnabled === undefined
            ? existing?.calendarSyncEnabled
            : item.calendarSyncEnabled,
        calendarEventId: calendarSyncDisabled
          ? null
          : item.calendarEventId || existing?.calendarEventId || null
      });
    } else if (
      !existing.calendarEventId &&
      item.calendarEventId &&
      !(item.calendarSyncEnabled === false && existing.calendarSyncEnabled === false)
    ) {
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
    tombstones: mergedTombs
  };
}

function consumeRedirectTokenFromHash() {
  const hash = window.location.hash || '';
  if (!hash.includes('qt_token=')) return null;

  const params = new URLSearchParams(hash.slice(1));
  const token = params.get('qt_token');
  if (!token) return null;

  saveDeviceToken(token);
  params.delete('qt_token');
  const nextHash = params.toString();
  const cleanUrl = `${window.location.pathname}${window.location.search}${nextHash ? `#${nextHash}` : ''}`;
  window.history.replaceState(null, '', cleanUrl);
  return token;
}

/* ============================================================================
   Worker Auth & Synchronisation
   ========================================================================== */

export function connectWorkerAccount() {
  if (!navigator.onLine) {
    notifyStatus('offline', 'Keine Internetverbindung');
    return { started: false, reason: 'offline' };
  }

  if (!isSyncConfigured()) {
    return { started: false, reason: 'unconfigured' };
  }

  notifyStatus('connecting', 'Weiterleitung zu Google…');
  const redirectTarget = `${window.location.origin}${window.location.pathname}`;
  const loginUrl = `${CONFIG.WORKER_URL}/auth/login?redirect=${encodeURIComponent(redirectTarget)}`;
  window.location.assign(loginUrl);
  return { started: true };
}

export async function disconnectWorkerAccount() {
  const token = loadDeviceToken();
  saveDeviceToken(null);
  saveConnectedEmail(null);
  clearTimeout(syncTimer);

  if (token && isSyncConfigured() && navigator.onLine) {
    fetch(`${CONFIG.WORKER_URL}/auth/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` }
    }).catch(() => {});
  }

  notifyStatus(isSyncConfigured() ? 'local' : 'unconfigured', 'Gerät getrennt — Lokal aktiv');
}

export async function syncWithWorker({ silent = false, upload = true } = {}) {
  const token = loadDeviceToken();
  if (!token || !isSyncConfigured()) return null;

  if (!navigator.onLine) {
    notifyStatus('offline', 'Offline — Änderungen lokal gespeichert');
    return null;
  }

  if (inFlightSync) {
    if (upload) pendingUpload = true;
    return inFlightSync;
  }

  if (!silent) {
    notifyStatus('syncing', 'Synchronisiere…');
  }

  const run = async () => {
    try {
      const localItems = loadLocalItems();
      const localTombs = loadTombstones();
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Berlin';

      const requestOptions = {
        method: upload ? 'POST' : 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          ...(upload ? { 'Content-Type': 'application/json' } : {})
        }
      };
      if (upload) {
        requestOptions.body = JSON.stringify({
          items: localItems,
          tombstones: localTombs,
          timeZone
        });
      }

      const res = await fetch(`${CONFIG.WORKER_URL}/api/sync`, requestOptions);

      if (res.status === 401) {
        saveDeviceToken(null);
        saveConnectedEmail(null);
        notifyStatus('local', 'Sitzung abgelaufen — bitte neu verbinden');
        return null;
      }

      if (!res.ok) {
        throw new Error(`Sync HTTP ${res.status}`);
      }

      const data = await res.json();
      const latestLocalItems = loadLocalItems();
      const latestLocalTombs = loadTombstones();
      const merged = mergeCollections(
        data.items || [],
        latestLocalItems,
        data.tombstones || {},
        latestLocalTombs
      );

      saveLocalItems(merged.items);
      saveTombstones(merged.tombstones);
      lastSyncSuccessAt = Date.now();

      if (data.googleNeedsReconnect) {
        notifyStatus(
          'google_expired',
          'Cloudflare-Sync aktiv, aber Google-Kalender-Token abgelaufen — bitte neu verbinden'
        );
      } else if (upload) {
        notifyStatus('connected', 'Automatisch synchronisiert (Cloudflare & Kalender)');
      }

      if (typeof syncCompleteListener === 'function') {
        syncCompleteListener(merged.items, {
          itemsChanged: JSON.stringify(latestLocalItems) !== JSON.stringify(merged.items),
          googleNeedsReconnect: Boolean(data.googleNeedsReconnect)
        });
      }

      return merged.items;
    } catch (err) {
      console.error('Worker-Sync fehlgeschlagen:', err);
      notifyStatus('error', 'Sync fehlgeschlagen — lokal gesichert');
      return null;
    } finally {
      inFlightSync = null;
      if (pendingUpload) {
        pendingUpload = false;
        scheduleSync();
      }
    }
  };

  inFlightSync = run();
  return inFlightSync;
}

export function scheduleSync() {
  if (!isWorkerConnected() || !navigator.onLine) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    syncWithWorker({ silent: false });
  }, 500);
}

function bindSyncLifecycleEvents() {
  if (listenersBound) return;
  listenersBound = true;

  const maybeForegroundRefresh = () => {
    if (!isWorkerConnected() || !navigator.onLine) return;
    if (Date.now() - lastSyncSuccessAt >= CONFIG.SYNC_INTERVAL_MS) {
      syncWithWorker({ silent: true, upload: false });
    }
  };

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      maybeForegroundRefresh();
    }
  });

  window.addEventListener('focus', maybeForegroundRefresh);

  window.addEventListener('online', () => {
    if (isWorkerConnected()) {
      syncWithWorker({ silent: false });
    } else {
      notifyStatus(isSyncConfigured() ? 'local' : 'unconfigured', 'Online — Lokal gespeichert');
    }
  });

  window.addEventListener('offline', () => {
    notifyStatus('offline', 'Offline — Änderungen lokal gespeichert');
  });

  clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    if (
      document.visibilityState === 'visible' &&
      navigator.onLine &&
      isWorkerConnected() &&
      Date.now() - lastSyncSuccessAt >= CONFIG.SYNC_INTERVAL_MS
    ) {
      syncWithWorker({ silent: true, upload: false });
    }
  }, CONFIG.SYNC_INTERVAL_MS);
}

export function initAuth(handlers = {}) {
  statusListener = handlers.onStatusChange || null;
  syncCompleteListener = handlers.onSyncComplete || null;

  consumeRedirectTokenFromHash();
  bindSyncLifecycleEvents();

  if (!isSyncConfigured()) {
    notifyStatus('unconfigured', 'Lokal gespeichert (Worker-URL in js/config.js fehlt)');
    return;
  }

  if (!navigator.onLine) {
    notifyStatus('offline', 'Offline — Änderungen werden lokal gespeichert');
    return;
  }

  if (!loadDeviceToken()) {
    notifyStatus('local', 'Lokal — einmalig verbinden für Geräte- & Kalender-Sync');
    return;
  }

  // Bereits verbundenes Gerät: direkt beim Start automatisch synchronisieren
  notifyStatus('connected', 'Cloudflare-Sync aktiv');
  syncWithWorker({ silent: false });
}
