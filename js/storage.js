/**
 * QuickTask — Offline-First Storage & Google Drive AppData Sync
 *
 * Speichert alle Aufgaben und Kurznotizen sofort lokal in localStorage.
 * Ist eine Google Client-ID hinterlegt und der Nutzer verbunden, erfolgt zusätzlich
 * die Authentifizierung über Google Identity Services (GIS) sowie ein automatischer
 * Abgleich der Datei `quicktask_data.json` im geschützten `appDataFolder` von Google Drive.
 */

import { CONFIG, isGoogleConfigured } from './config.js';

const STORAGE_KEYS = {
  ITEMS: 'quicktask_items_v1',
  TOMBSTONES: 'quicktask_deleted_v1',
  THEME: 'quicktask_theme_v1',
  SHOW_COMPLETED: 'quicktask_show_completed_v1'
};

const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';

let tokenClient = null;
let accessToken = null;
let tokenExpiresAt = 0;
let driveFileId = null;
let syncTimer = null;
let statusListener = null;
let syncCompleteListener = null;

/**
 * Lädt gespeicherte Einträge sicher aus localStorage.
 * @returns {Array<object>}
 */
export function loadLocalItems() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.ITEMS);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Speichert Einträge lokal in localStorage.
 * @param {Array<object>} items
 */
export function saveLocalItems(items) {
  localStorage.setItem(STORAGE_KEYS.ITEMS, JSON.stringify(items));
}

/**
 * Lädt IDs gelöschter Einträge (für sauberen Abgleich beim Drive-Sync).
 * @returns {Record<string, string>} Map von id -> ISO-Löschzeitpunkt
 */
export function loadTombstones() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.TOMBSTONES);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Speichert Löschmarkierungen lokal und bereinigt Einträge älter als 30 Tage.
 * @param {Record<string, string>} tombstones
 */
export function saveTombstones(tombstones) {
  const cutoff = Date.now() - 30 * 86400000;
  const pruned = {};
  for (const [id, ts] of Object.entries(tombstones)) {
    if (Date.parse(ts) > cutoff) {
      pruned[id] = ts;
    }
  }
  localStorage.setItem(STORAGE_KEYS.TOMBSTONES, JSON.stringify(pruned));
}

/**
 * Theme-Einstellung lesen/schreiben ('light' | 'dark' | 'system').
 */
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

/**
 * Meldet den aktuellen Verbindungsstatus an die UI.
 * @param {'local'|'unconfigured'|'offline'|'connecting'|'connected'|'syncing'|'error'} status
 * @param {string} [message]
 */
function notifyStatus(status, message = '') {
  if (typeof statusListener === 'function') {
    statusListener({ status, message });
  }
}

/**
 * Gibt ein gültiges Access-Token zurück, falls der Nutzer angemeldet ist.
 * @returns {string|null}
 */
export function getAccessToken() {
  if (!accessToken || Date.now() >= tokenExpiresAt - 30000) {
    return null;
  }
  return accessToken;
}

/**
 * Initialisiert Google Identity Services (falls Client-ID konfiguriert und Script geladen).
 * @param {{ onStatusChange?: Function, onSyncComplete?: Function }} handlers
 */
export function initGoogleAuth(handlers = {}) {
  statusListener = handlers.onStatusChange || null;
  syncCompleteListener = handlers.onSyncComplete || null;

  if (!navigator.onLine) {
    notifyStatus('offline', 'Offline — Änderungen werden lokal gespeichert');
    return;
  }

  if (!isGoogleConfigured()) {
    notifyStatus('unconfigured', 'Lokal gespeichert (Google Client-ID in js/config.js optional)');
    return;
  }

  notifyStatus('local', 'Lokal gespeichert');

  // Falls GIS-Script bereits geladen ist, Token-Client sofort vorbereiten
  ensureTokenClient();
}

/**
 * Erstellt bei Bedarf den GIS OAuth 2.0 Token-Client.
 * @returns {boolean}
 */
function ensureTokenClient() {
  if (tokenClient) return true;
  const gsi = window.google?.accounts?.oauth2;
  if (!gsi || !isGoogleConfigured()) return false;

  tokenClient = gsi.initTokenClient({
    client_id: CONFIG.CLIENT_ID,
    scope: CONFIG.SCOPES,
    callback: async (tokenResponse) => {
      if (tokenResponse.error) {
        notifyStatus('error', `Google-Anmeldung fehlgeschlagen: ${tokenResponse.error}`);
        return;
      }
      accessToken = tokenResponse.access_token;
      const expiresIn = Number(tokenResponse.expires_in || 3600);
      tokenExpiresAt = Date.now() + expiresIn * 1000;
      notifyStatus('connected', 'Mit Google verbunden');

      try {
        await syncWithDrive();
      } catch (err) {
        console.error('Drive-Sync nach Login fehlgeschlagen:', err);
        notifyStatus('error', 'Sync mit Google Drive fehlgeschlagen');
      }
    }
  });

  return true;
}

/**
 * Startet den Google OAuth 2.0 Login-Flow über GIS.
 * @returns {{ started: boolean, reason?: string }}
 */
export function connectGoogle() {
  if (!navigator.onLine) {
    notifyStatus('offline', 'Keine Internetverbindung');
    return { started: false, reason: 'offline' };
  }

  if (!isGoogleConfigured()) {
    return { started: false, reason: 'unconfigured' };
  }

  if (!ensureTokenClient()) {
    notifyStatus('error', 'Google Identity Services konnte nicht geladen werden.');
    return { started: false, reason: 'gis_unavailable' };
  }

  notifyStatus('connecting', 'Verbinde mit Google…');
  tokenClient.requestAccessToken({ prompt: accessToken ? '' : 'consent' });
  return { started: true };
}

/**
 * Trennt die Google-Verbindung und widerruft das aktuelle Token.
 */
export function disconnectGoogle() {
  const token = accessToken;
  accessToken = null;
  tokenExpiresAt = 0;
  driveFileId = null;

  if (token && window.google?.accounts?.oauth2) {
    window.google.accounts.oauth2.revoke(token, () => {});
  }

  notifyStatus(isGoogleConfigured() ? 'local' : 'unconfigured', 'Google getrennt — Lokal aktiv');
}

/**
 * Führt zwei Aufgabenlisten deterministisch anhand von `updatedAt` und Tombstones zusammen.
 */
function mergeCollections(localItems, remoteItems, localTombs, remoteTombs) {
  const mergedTombs = { ...localTombs };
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
      byId.set(item.id, item);
    }
  }

  return {
    items: Array.from(byId.values()),
    tombstones: mergedTombs
  };
}

/**
 * Sucht `quicktask_data.json` im Google Drive appDataFolder.
 * @param {string} token
 * @returns {Promise<string|null>}
 */
async function findDriveFileId(token) {
  if (driveFileId) return driveFileId;

  const query = encodeURIComponent(`name='${CONFIG.DRIVE_FILE_NAME}' and trashed=false`);
  const url = `${DRIVE_API_BASE}/files?spaces=appDataFolder&q=${query}&fields=files(id,name,modifiedTime)&pageSize=1`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` }
  });

  if (!res.ok) {
    throw new Error(`Drive-Suche fehlgeschlagen (${res.status})`);
  }

  const data = await res.json();
  driveFileId = data.files?.[0]?.id || null;
  return driveFileId;
}

/**
 * Lädt den JSON-Inhalt der AppData-Datei von Google Drive.
 * @param {string} fileId
 * @param {string} token
 */
async function downloadDriveFile(fileId, token) {
  const res = await fetch(`${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?alt=media`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!res.ok) {
    throw new Error(`Drive-Download fehlgeschlagen (${res.status})`);
  }
  return res.json();
}

/**
 * Erstellt oder aktualisiert `quicktask_data.json` im Google Drive appDataFolder.
 * @param {object} payload
 * @param {string} token
 * @param {string|null} existingId
 */
async function uploadDriveFile(payload, token, existingId) {
  const jsonBody = JSON.stringify(payload);

  if (existingId) {
    const res = await fetch(
      `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(existingId)}?uploadType=media`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: jsonBody
      }
    );
    if (!res.ok) {
      throw new Error(`Drive-Update fehlgeschlagen (${res.status})`);
    }
    return existingId;
  }

  const boundary = 'quicktask_multipart_boundary';
  const metadata = JSON.stringify({
    name: CONFIG.DRIVE_FILE_NAME,
    parents: ['appDataFolder']
  });

  const multipartBody =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${jsonBody}\r\n` +
    `--${boundary}--`;

  const res = await fetch(`${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': `multipart/related; boundary=${boundary}`
    },
    body: multipartBody
  });

  if (!res.ok) {
    throw new Error(`Drive-Upload fehlgeschlagen (${res.status})`);
  }

  const created = await res.json();
  driveFileId = created.id;
  return driveFileId;
}

/**
 * Synchronisiert lokale Einträge bidirektional mit Google Drive (`quicktask_data.json`).
 */
export async function syncWithDrive() {
  const token = getAccessToken();
  if (!token || !navigator.onLine) return null;

  notifyStatus('syncing', 'Synchronisiere…');

  const localItems = loadLocalItems();
  const localTombs = loadTombstones();

  const existingId = await findDriveFileId(token);
  let remoteData = { items: [], tombstones: {} };

  if (existingId) {
    try {
      remoteData = (await downloadDriveFile(existingId, token)) || remoteData;
    } catch {
      remoteData = { items: [], tombstones: {} };
    }
  }

  const merged = mergeCollections(
    localItems,
    remoteData.items || [],
    localTombs,
    remoteData.tombstones || {}
  );

  saveLocalItems(merged.items);
  saveTombstones(merged.tombstones);

  await uploadDriveFile(
    {
      version: 1,
      updatedAt: new Date().toISOString(),
      items: merged.items,
      tombstones: merged.tombstones
    },
    token,
    existingId
  );

  notifyStatus('connected', 'Synchronisiert mit Google');
  if (typeof syncCompleteListener === 'function') {
    syncCompleteListener(merged.items);
  }
  return merged.items;
}

/**
 * Plant einen verzögerten Drive-Sync nach lokalen Änderungen (Debouncing).
 */
export function scheduleDriveSync() {
  if (!getAccessToken() || !navigator.onLine) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    syncWithDrive().catch((err) => {
      console.error('Automatischer Drive-Sync fehlgeschlagen:', err);
      notifyStatus('error', 'Sync fehlgeschlagen — lokal gesichert');
    });
  }, 600);
}
