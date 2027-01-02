# QuickTask — Projektdokumentation

**QuickTask** ist eine schlanke, offline-fähige Progressive Web App (PWA) für schnelle Kurznotizen und Aufgaben im Sticky-Note-Design. Sie kommt ohne Build-Prozess oder externe UI-Frameworks aus und basiert vollständig auf HTML, CSS und nativen JavaScript-ES-Modulen.

Alle Einträge werden standardmäßig lokal im Browser gespeichert. Optional lässt sich eine Synchronisation mit **Google Drive** (im versteckten App-Ordner) und **Google Calendar** aktivieren.

---

## 1. Projektstruktur

```text
quicknote-toDo/
├── index.html          # App-Shell, Eingabeformular, Listenbereiche, Setup-Dialog
├── manifest.json       # PWA-Manifest (Name, Icons, Standalone-Modus, Farben)
├── sw.js               # Service Worker für Offline-Caching der App-Shell
├── css/
│   └── style.css       # Responsives Sticky-Note-Design inkl. Light- & Dark-Theme
├── icons/
│   ├── icon.svg        # Vektor-App-Icon
│   ├── icon-192.png    # PWA-Icon (192×192, any maskable)
│   └── icon-512.png    # PWA-Icon (512×512, any maskable)
└── js/
    ├── app.js          # Hauptsteuerung, DOM-Rendering, Event-Handling & Shortcuts
    ├── parser.js       # Natural-Language-Parser für Datum, Uhrzeit & Wiederholung
    ├── storage.js      # localStorage-Persistenz, Google OAuth 2.0 & Drive-Sync
    ├── calendar.js     # Google Calendar API Integration (Events & RRULE)
    └── config.js       # Konfiguration für Google-APIs und Standardwerte
```

---

## 2. Funktionalität im Überblick

### 2.1 Schnelleingabe & Natural-Language-Parser (`js/parser.js`)

Beim Tippen in das Eingabefeld (`#quick-input`) zerlegt `parseTaskInput()` den Rohtext in Echtzeit in einen bereinigten Titel und optionale Metadaten. Eine Live-Vorschau (`#parser-preview`) zeigt erkannte Bestandteile als Chips unterhalb des Eingabefelds an, sobald mindestens ein Datum, eine Uhrzeit oder eine Wiederholung erkannt wurde.

Das mehrzeilige Eingabefeld wächst beim Tippen automatisch mit; `Enter` fügt einen Zeilenumbruch ein und `Strg+Enter` fügt den Eintrag hinzu.

Enthält ein Text keine zeitlichen Metadaten (z. B. `Milch kaufen`), wird der Eintrag als reine **Kurznotiz** gespeichert.

#### Unterstützte Eingabemuster

1. **Wiederholungen** (werden in RFC-5545-`RRULE` übersetzt):
   - `!täglich` / `!taeglich` → `RRULE:FREQ=DAILY`
   - `!wöchentlich` / `!woechentlich` → `RRULE:FREQ=WEEKLY`
   - `!monatlich` → `RRULE:FREQ=MONTHLY`
   - `!jährlich` / `!jaehrlich` → `RRULE:FREQ=YEARLY`

2. **Uhrzeiten** (optional mit vorangestelltem `um`):
   - `HH:MM` (optional mit `Uhr`, z. B. `10:30`, `um 14:00 Uhr`)
   - `H Uhr` / `HH Uhr` (z. B. `9 Uhr`, `um 14 Uhr`)
   - Geprüft auf gültige Werte (`0–23` Stunden, `0–59` Minuten).

3. **Datumsangaben** (Erkennungspriorität: relativ → Wochentag → konkretes Datum, jeweils optional mit `am`):
   - **Relativ:** `heute`, `morgen`, `übermorgen` / `uebermorgen`
   - **Wochentage:** `montag` (`mo`), `dienstag` (`di`), `mittwoch` (`mi`), `donnerstag` (`do`), `freitag` (`fr`), `samstag` (`sa`), `sonntag` (`so`) — wählt immer den nächsten kommenden Wochentag (fällt der Tag auf heute, wird `+7` Tage gerechnet).
   - **Konkretes Datum:** `TT.MM.JJJJ`, `TT.MM.JJ` (wird als `2000 + JJ` interpretiert) oder `TT.MM.` (ohne Jahreszahl wird bei bereits vergangenem Datum automatisch das Folgejahr gewählt). Kalenderdaten werden auf Gültigkeit geprüft.
   - **Implizites Datum:** Wird eine Uhrzeit oder Wiederholung ohne explizites Datum angegeben, setzt der Parser automatisch das heutige Datum.

#### Datumsformatierung in der Liste
`formatDueDate()` stellt Fälligkeiten kompakt auf Deutsch dar und vergibt Statusklassen (`overdue`, `today`, `soon`, `future`), z. B. `Gestern`, `Heute`, `Morgen`, `Übermorgen`, `Fr, 04.12.` (innerhalb der nächsten 6 Tage) oder `15.12.` / `15.12.2026`.

---

### 2.2 Aufgaben- & Notizverwaltung (`js/app.js`)

#### Datenmodell eines Eintrags
Jeder Eintrag wird als JSON-Objekt mit folgenden Feldern verwaltet:

| Feld | Typ | Beschreibung |
| :--- | :--- | :--- |
| `id` | `string` | Eindeutige ID (`crypto.randomUUID()` bzw. Fallback-ID) |
| `title` | `string` | Bereinigter Aufgabentitel / Notiztext |
| `completed` | `boolean` | Erledigt-Status |
| `completedAt` | `string \| null` | ISO-Zeitstempel des Erledigens |
| `dueDate` | `string \| null` | Fälligkeitsdatum im Format `YYYY-MM-DD` |
| `dueTime` | `string \| null` | Fälligkeitszeit im Format `HH:MM` |
| `recurrence` | `string \| null` | RFC-5545-Regel (z. B. `RRULE:FREQ=WEEKLY`) |
| `recurrenceLabel` | `string \| null` | Lesbares Label (z. B. `Wöchentlich`) |
| `calendarEventId` | `string \| null` | Verknüpfte Google-Calendar-Event-ID |
| `createdAt` | `string` | ISO-Erstellungszeitstempel |
| `updatedAt` | `string` | ISO-Änderungszeitstempel (für Sync-Merging) |

#### Sortierung & Darstellung
- **Aktive Einträge (`#active-list`):** Einträge mit Fälligkeitsdatum werden vor reinen Kurznotizen angezeigt. Innerhalb der terminierten Aufgaben wird chronologisch nach `dueDate` und `dueTime` (ohne Uhrzeit gilt `23:59`) sortiert; bei Gleichstand bzw. bei Kurznotizen wird absteigend nach `createdAt` sortiert.
- **Badges:** Einträge mit Metadaten zeigen Badges für Datum/Uhrzeit, Wiederholung (`↻ ...`) und ggf. bestehende Kalenderverknüpfung (`Kalender`).
- **Erledigte Einträge (`#completed-section`):** Werden absteigend nach `completedAt` in einem ein- und ausklappbaren Bereich gesammelt. Der Zustand (auf-/zugeklappt) bleibt gespeichert. Über „Leeren“ lassen sich alle erledigten Einträge auf einmal entfernen.

#### Abhaken & Wiederkehrende Aufgaben
- **Normale Aufgaben & Kurznotizen:** Ein Klick auf die Checkbox schaltet `completed` um und setzt bzw. leert `completedAt`.
- **Wiederkehrende Aufgaben:** Beim Abhaken bleibt die Aufgabe aktiv; `computeNextOccurrence()` berechnet stattdessen direkt das nächste Fälligkeitsdatum (ausgehend vom aktuellen `dueDate` bzw. ab heute, falls der Termin bereits in der Vergangenheit liegt). Monats- und Jahreswechsel berücksichtigen unterschiedliche Monatslängen (z. B. `31.` → `30.`/`28.`). Ein Toast informiert über den neuen Termin.

#### Inline-Bearbeitung & Löschen
- **Bearbeiten:** Ein Klick auf den Titel (oder `Enter` / `F2` bei fokussiertem Titel) öffnet ein mitwachsendes mehrzeiliges Inline-Textfeld. Der vorhandene Eintrag wird dazu wieder als editierbarer Rohtext zusammengesetzt (`Titel TT.MM.JJJJ HH:MM !wiederholung`). `Enter` fügt einen Zeilenumbruch ein; Bestätigen mit `Strg+Enter` oder Fokusverlust (`blur`) parst die Eingabe neu und aktualisiert alle Metadaten; `Escape` verwirft die Änderung.
- **Löschen:** Der Löschen-Button entfernt den Eintrag aus der Liste, legt einen Tombstone-Zeitstempel an und löscht ggf. das verknüpfte Google-Calendar-Ereignis.

---

### 2.3 Design, Themes & Tastaturbedienung (`css/style.css`, `js/app.js`)

- **Layout:** Zentrierte Sticky-Note-Ansicht (`max-width: 500px`) mit gelber Akzentleiste, responsiv ab `320px` bis Desktop.
- **Themes:** Unterstützt `light`, `dark` und `system` (folgt `prefers-color-scheme`). Der Theme-Button im Header wechselt zwischen hellem und dunklem Design und passt auch das `<meta name="theme-color">`-Tag dynamisch an.
- **Erinnerungen:** Über das Zahnrad im Header lassen sich Pop-up-Erinnerungen zum Termin sowie 1 Stunde, 6 Stunden, 1 Tag oder eine eigene Zeitspanne vorher auswählen. Sie gelten für offene Einträge mit Datum und Uhrzeit. Der Glocken-Button steuert den akustischen Ping.
- **Push bei geschlossener App:** Die Option „Auch bei geschlossener App (Push)“ plant Erinnerungen über den Cloudflare Worker. Dazu müssen Systembenachrichtigungen erlaubt und Push auf jedem Gerät einmal eingerichtet werden. Der Worker prüft den Erinnerungsplan im Minutenintervall; das Betriebssystem kann Pop-ups trotzdem durch seine Benachrichtigungs- oder Energiespareinstellungen unterdrücken.
- **Push-Test:** Im Erinnerungsdialog lässt sich mit „Test-Push jetzt senden“ eine sofortige Web-Push-Nachricht an genau dieses Gerät senden. Der Status meldet, ob der Push-Dienst die Nachricht angenommen hat; die Annahme bestätigt noch nicht, dass Betriebssystem oder Browser das Pop-up sichtbar darstellen.
- **Tastaturkürzel:**
  - **Beim App-Start:** Das Eingabefeld erhält automatisch den Fokus.
  - `/` oder `Alt + N` (außerhalb aktiver Eingabefelder): Fokussiert das Schnelleingabe-Feld.
  - `Strg + Shift + D`: Schaltet zwischen hellem und dunklem Design um.
  - `Strg + Enter` im Schnelleingabe-Feld: Fügt den Eintrag hinzu.
  - `Escape` im Eingabefeld: Leert die aktuelle Eingabe und schließt die Parser-Vorschau.
  - `Enter` / `F2` auf einem fokussierten Aufgabentitel: Startet die Inline-Bearbeitung.

---

### 2.4 Lokale Speicherung & Offline-Betrieb (`js/storage.js`, `sw.js`, `manifest.json`)

#### `localStorage`-Schlüssel
- `quicktask_items_v1`: Array aller Aufgaben und Notizen
- `quicktask_deleted_v1`: Tombstones gelöschter Einträge (`id -> ISO-Zeitstempel`), automatisch bereinigt nach **30 Tagen**
- `quicktask_theme_v1`: Gewähltes Theme (`light`, `dark` oder `system`)
- `quicktask_show_completed_v1`: Sichtbarkeitsstatus des Bereichs „Erledigt“
- `quicktask_reminder_settings_v1`: lokale Auswahl der Erinnerungszeitpunkte und des akustischen Pings
- `quicktask_fired_reminders_v1`: verhindert doppelte Erinnerungen; Einträge werden nach 30 Tagen verworfen
- `quicktask_push_device_token_v1`: zufälliges Geräte-Token für Push, unabhängig von Google Sync

#### PWA & Service Worker (`sw.js`)
- Registriert den Cache `quicktask-shell-v1` für alle lokalen App-Assets (`index.html`, `manifest.json`, `css/style.css`, alle JS-Module unter `js/` sowie die Icons).
- Verwendet eine **Stale-While-Revalidate**-Strategie für Same-Origin-GET-Anfragen, sodass die App offline sofort startet und Updates im Hintergrund lädt.
- Externe Anfragen (z. B. Google-APIs und Auth-Endpunkte) werden nicht gecacht.
- Push-Ereignisse wecken den Service Worker, der die Systembenachrichtigung anzeigt; der Push-Klick öffnet bzw. fokussiert QuickTask.
- Über `manifest.json` (`display: "standalone"`) lässt sich QuickTask unter Windows (Chrome/Edge) und Android wie eine native App installieren.

#### QuickTask als Web-App installieren

Die Installation muss über die veröffentlichte Website mit einer **HTTPS-Adresse** erfolgen. `file://`-Adressen und lokale Entwicklungsserver eignen sich nicht für die Installation auf anderen Geräten.

**Desktop (Chrome oder Edge)**

1. QuickTask in einem normalen Browserfenster über die HTTPS-Adresse öffnen.
2. In **Chrome** das Installationssymbol rechts in der Adressleiste anklicken oder im Menü **⋮ → Übertragen, speichern und teilen → Seite als App installieren** auswählen.
3. In **Microsoft Edge** das Installationssymbol in der Adressleiste anklicken oder **… → Apps → Diese Website als App installieren** wählen.
4. Die Installation bestätigen. QuickTask lässt sich anschließend über das Startmenü bzw. den App-Launcher öffnen.

**Android (Chrome)**

1. Die **Chrome-App** auf dem Smartphone öffnen und die HTTPS-Adresse von QuickTask aufrufen.
2. Im Chrome-Menü **⋮** die Option **„App installieren“** oder **„Zum Startbildschirm hinzufügen“** auswählen. Die Bezeichnung hängt von der Chrome-Version ab.
3. Bestätigen. Das QuickTask-Symbol erscheint auf dem Startbildschirm oder in der App-Übersicht.

Wenn auf Android keine Browserleiste und kein Chrome-Menü sichtbar ist, wurde QuickTask möglicherweise bereits als installierte App geöffnet. Prüfe die App-Übersicht oder starte Chrome direkt und gib dort die Website-Adresse ein. Für die Gerätesynchronisierung muss QuickTask online geöffnet und der Sync-Status auf dem jeweiligen Gerät verbunden sein; bei einem anderen Browser muss die Verbindung dort gegebenenfalls separat eingerichtet werden.

---

### 2.5 Optionale Google-Synchronisation (`js/storage.js`, `js/calendar.js`, `js/config.js`)

QuickTask funktioniert vollständig ohne Google-Konto. Ist in `js/config.js` eine gültige OAuth-2.0-Client-ID hinterlegt, kann über den Status-Button oben rechts eine Verbindung hergestellt werden.

#### Authentifizierung
- Verwendet **Google Identity Services (GIS)** (`https://accounts.google.com/gsi/client`, nicht-blockierend geladen).
- Angeforderte OAuth-Scopes:
  - `https://www.googleapis.com/auth/drive.appdata`
  - `https://www.googleapis.com/auth/calendar.events`
- Die Status-Anzeige im Header zeigt jederzeit den aktuellen Zustand (`Lokal`, `Lokal · Verbinden`, `Verbinde…`, `Google aktiv`, `Sync…`, `Offline · Lokal`, `Lokal (Sync-Fehler)`). Ein erneuter Klick im verbundenen Zustand trennt die Sitzung und widerruft das Access-Token.

#### Cloudflare-Worker-Sync

Beim Start und nach lokalen Änderungen verwendet die App `POST /api/sync`. Solange sie sichtbar und online ist, fragt sie stündlich sowie bei manueller Aktualisierung mit einem schreibgeschützten `GET /api/sync` nach Änderungen anderer Geräte. Ein bloßer Abruf schreibt keine möglicherweise veraltete KV-Kopie zurück; identische Sync-Daten und unveränderte Push-Zeitpläne werden ebenfalls nicht erneut in KV geschrieben.

#### Web Push für geschlossene Apps

Der Worker verwaltet Push-Abonnements und Erinnerungspläne getrennt von Google OAuth. Eine Cron-Ausführung prüft sie alle fünf Minuten und sendet verschlüsselte Web-Push-Nachrichten; Erinnerungen können dadurch bis zu fünf Minuten verzögert eintreffen. KV wird nur bei Änderungen am Erinnerungszustand beschrieben. Die Geräte-Tokens werden gehasht in KV gespeichert; der private VAPID-Schlüssel bleibt ein Cloudflare Worker Secret. Der Worker verarbeitet Push-Endpunkte der Browseranbieter Google, Mozilla, Apple und Microsoft. Für Push werden Titel und Termintext bis zur Erinnerung in der privaten Cloudflare-KV gespeichert.

Einmalige Einrichtung nach dem Checkout:

1. Im Ordner `worker` `node scripts/generate-vapid-keys.js` ausführen. Das Skript gibt einen öffentlichen Schlüssel und einen privaten JWK aus. Den privaten JWK nicht committen oder weitergeben.
2. Den Wert `VAPID_PUBLIC_KEY` aus der Ausgabe in `worker/wrangler.jsonc` bei `vars` eintragen. Der öffentliche Schlüssel darf dort stehen.
3. Im Ordner `worker` `npx wrangler secret put VAPID_PRIVATE_JWK` ausführen und den vollständigen privaten JWK als Secret einfügen. Danach `npx wrangler secret put VAPID_SUBJECT` ausführen und eine erreichbare Kontaktadresse im Format `mailto:adresse@example.de` eintragen.
4. Mit `npm run deploy` den Worker samt Cron-Trigger veröffentlichen.
5. In QuickTask auf jedem Gerät in den Einstellungen „Auch bei geschlossener App (Push)“ aktivieren und bei Bedarf auf „Push-Verbindung einrichten“ klicken. „Test-Push jetzt senden“ prüft den sofortigen Zustellweg. Die Berechtigung und das Push-Abonnement sind je Browser/Gerät separat.

Für neue Termine oder Änderungen muss das Gerät online sein, damit sein Zeitplan zum Worker übertragen wird. Push-Zustellung und genauer Zeitpunkt hängen außerdem vom Push-Dienst und den Einstellungen des Betriebssystems ab. Der Cron-Trigger arbeitet im Minutenintervall; eine sekundengenaue Zustellung ist nicht zugesichert. Der Worker kann eine Änderung, die nur offline lokal gespeichert wurde, erst nach der nächsten Online-Synchronisierung berücksichtigen.

#### Google Drive Sync (`js/storage.js`)
- Speichert und lädt die Datei `quicktask_data.json` im geschützten `appDataFolder` von Google Drive (nicht im regulären Drive-Verzeichnis sichtbar).
- Änderungen werden mit `600 ms` Debouncing automatisch hochgeladen (`scheduleDriveSync`).
- **Konfliktlösung / Merge:** `mergeCollections()` führt lokale und entfernte Einträge deterministisch anhand von `updatedAt` zusammen. Tombstones verhindern, dass auf einem Gerät gelöschte Aufgaben durch einen Sync wieder erscheinen.

#### Google Calendar Sync (`js/calendar.js`)
- Aufgaben mit `dueDate` werden standardmäßig in den primären Kalender (`CALENDAR_ID: 'primary'`) synchronisiert (`POST`, `PATCH`, `DELETE`). Das `cal`-Badge an terminierten Einträgen zeigt den Status und schaltet die Synchronisierung per Klick ein oder aus; beim Ausschalten wird ein vorhandenes Kalender-Event entfernt.
- Die Auswahl wird im Eintrag gespeichert und mit den anderen Geräten synchronisiert. Einträge ohne Datum oder Uhrzeit zeigen kein `cal`-Badge.
- **Mit Uhrzeit (`dueTime`):** Termin mit lokalem RFC-3339-Zeitstempel und Standarddauer von `30` Minuten (`CONFIG.DEFAULT_EVENT_DURATION_MINUTES`).
- **Ohne Uhrzeit:** Ganztagestermin (`start.date` bis Folgetag `end.date`).
- **Wiederkehrende Aufgaben:** Überträgt die `RRULE` an Google Calendar; beim Weiterschalten auf das nächste Datum wird der Termin aktualisiert.
- **Erledigte / gelöschte Aufgaben:** Wird eine nicht-wiederkehrende Aufgabe erledigt, ihr Datum entfernt oder die Aufgabe gelöscht, wird das verknüpfte Kalender-Event entfernt. Wurde ein Termin extern im Google Kalender gelöscht (`404` / `410`), legt QuickTask ihn beim nächsten Sync bei Bedarf neu an.

---

## 3. Konfiguration & Betrieb

### Lokaler Start
Da die App ES-Module (`<script type="module">`) und einen Service Worker nutzt, muss sie über einen HTTP/HTTPS-Server (z. B. `localhost`) statt direkt über `file://` geöffnet werden.

### Google-Sync konfigurieren (`js/config.js`)
1. In der [Google Cloud Console](https://console.cloud.google.com/) ein Projekt anlegen und **Google Drive API** sowie **Google Calendar API** aktivieren.
2. OAuth-Zustimmungsbildschirm einrichten und eine OAuth-2.0-Client-ID vom Typ **Webanwendung** mit den erlaubten JavaScript-Ursprüngen (z. B. `http://localhost:8080`) erstellen.
3. Die Client-ID in `js/config.js` unter `CONFIG.CLIENT_ID` eintragen. Ist keine gültige Client-ID hinterlegt, öffnet ein Klick auf den Status-Button einen integrierten Hinweis-Dialog (`#setup-dialog`) mit diesen Schritten.
