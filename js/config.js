/**
 * QuickTask — Konfiguration für Cloudflare Worker Sync & App-Verhalten
 */

export const CONFIG = {
  // URL des eigenen Cloudflare Workers (übernimmt Sync in KV & Google Calendar)
  WORKER_URL: 'https://quicktask-sync.quicktask-sync-worker.workers.dev',

  // Read-only-Aktualisierung (ms), während die App sichtbar und online ist
  SYNC_INTERVAL_MS: 60 * 60 * 1000
};

/**
 * Prüft, ob eine Worker-URL konfiguriert wurde.
 * @returns {boolean}
 */
export function isSyncConfigured() {
  const url = (CONFIG.WORKER_URL || '').trim();
  return url.startsWith('https://') || url.startsWith('http://');
}
