/**
 * QuickTask — Google Cloud & App-Konfiguration
 *
 * ANLEITUNG ZUR EINRICHTUNG DER GOOGLE-SYNCHRONISATION (Drive + Calendar):
 * 1. Öffne die Google Cloud Console: https://console.cloud.google.com/
 * 2. Erstelle ein neues Projekt (z. B. "QuickTask") oder wähle ein bestehendes.
 * 3. Aktiviere unter "APIs & Dienste -> Bibliothek" folgende zwei APIs:
 *    - Google Drive API
 *    - Google Calendar API
 * 4. Konfiguriere den "OAuth-Zustimmungsbildschirm" (Typ: Extern, im Testmodus
 *    deine eigene Google-E-Mail-Adresse als Testnutzer hinzufügen).
 * 5. Erstelle unter "Anmeldedaten -> Anmeldedaten erstellen -> OAuth-Client-ID":
 *    - Anwendungstyp: "Webanwendung"
 *    - Autorisierte JavaScript-Ursprünge: Deine App-URL(s) eintragen, z. B.:
 *      http://localhost:8080
 *      http://127.0.0.1:8080
 *      https://dein-username.github.io
 * 6. Kopiere die erhaltene Client-ID unten in `CLIENT_ID` ein.
 *    (Optional: Einen eingeschränkten Browser-API-Key bei `API_KEY` eintragen.)
 *
 * Hinweis: Solange hier der Platzhalter steht, arbeitet QuickTask vollständig
 * lokal und offline über localStorage — ohne Fehler oder Einschränkungen.
 */

export const CONFIG = {
  // OAuth 2.0 Client-ID aus der Google Cloud Console
  CLIENT_ID: '46297135810-bou1qocvbgnp23e1g2b0anfbpt8b4asn.apps.googleusercontent.com',

  // Optionaler API-Key (für den reinen OAuth-Token-Flow nicht zwingend erforderlich)
  API_KEY: 'DEIN_GOOGLE_API_KEY',

  // Benötigte OAuth-Scopes: versteckter App-Ordner in Drive + Kalendertermine
  SCOPES: [
    'https://www.googleapis.com/auth/drive.appdata',
    'https://www.googleapis.com/auth/calendar.events'
  ].join(' '),

  // Dateiname im Google Drive AppData-Ordner (unsichtbar für normale Drive-Ansicht)
  DRIVE_FILE_NAME: 'quicktask_data.json',

  // Zielkalender in Google Calendar
  CALENDAR_ID: 'primary',

  // Standarddauer eines Termins mit Uhrzeit in Minuten
  DEFAULT_EVENT_DURATION_MINUTES: 30
};

/**
 * Prüft, ob eine echte Google Client-ID hinterlegt wurde.
 * @returns {boolean}
 */
export function isGoogleConfigured() {
  const id = (CONFIG.CLIENT_ID || '').trim();
  return (
    id.length > 0 &&
    !id.startsWith('DEINE_') &&
    !id.startsWith('YOUR_') &&
    id.includes('.apps.googleusercontent.com')
  );
}
