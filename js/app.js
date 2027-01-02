/**
 * QuickTask — Hauptsteuerung, UI-Events & Keyboard-Shortcuts
 */

import { CONFIG, isSyncConfigured } from "./config.js";
import {
  parseTaskInput,
  computeNextOccurrence,
  shiftDueDate,
  formatDueDate,
} from "./parser.js";
import {
  loadLocalItems,
  saveLocalItems,
  loadTombstones,
  saveTombstones,
  loadThemePreference,
  saveThemePreference,
  loadShowCompleted,
  saveShowCompleted,
  loadReminderSettings,
  saveReminderSettings,
  loadFiredReminderKeys,
  saveFiredReminderKeys,
  loadPushDeviceToken,
  savePushDeviceToken,
  initAuth,
  connectWorkerAccount,
  disconnectWorkerAccount,
  isWorkerConnected,
  scheduleSync,
  syncWithWorker,
} from "./storage.js";

const dom = {
  form: document.getElementById("quick-add-form"),
  input: document.getElementById("quick-input"),
  preview: document.getElementById("parser-preview"),
  activeList: document.getElementById("active-list"),
  completedSection: document.getElementById("completed-section"),
  completedToggle: document.getElementById("completed-toggle"),
  completedCount: document.getElementById("completed-count"),
  completedList: document.getElementById("completed-list"),
  clearCompletedBtn: document.getElementById("clear-completed-btn"),
  emptyState: document.getElementById("empty-state"),
  themeToggle: document.getElementById("theme-toggle"),
  soundToggle: document.getElementById("sound-toggle"),
  settingsToggle: document.getElementById("settings-toggle"),
  settingsDialog: document.getElementById("settings-dialog"),
  closeSettingsBtn: document.getElementById("close-settings-btn"),
  reminderAtDue: document.getElementById("reminder-at-due"),
  reminderOffsetInputs: document.querySelectorAll("[data-reminder-offset]"),
  customReminderEnabled: document.getElementById("custom-reminder-enabled"),
  customReminderAmount: document.getElementById("custom-reminder-amount"),
  customReminderUnit: document.getElementById("custom-reminder-unit"),
  pushRemindersEnabled: document.getElementById("push-reminders-enabled"),
  notificationPermissionStatus: document.getElementById("notification-permission-status"),
  pushStatus: document.getElementById("push-status"),
  enableNotificationsBtn: document.getElementById("enable-notifications-btn"),
  testPushBtn: document.getElementById("test-push-btn"),
  googleBtn: document.getElementById("google-status-btn"),
  googleDot: document.getElementById("google-status-dot"),
  googleLabel: document.getElementById("google-status-label"),
  refreshSyncBtn: document.getElementById("refresh-sync-btn"),
  setupDialog: document.getElementById("setup-dialog"),
  closeDialogBtn: document.getElementById("close-dialog-btn"),
  syncNowBtn: document.getElementById("sync-now-btn"),
  reconnectGoogleBtn: document.getElementById("reconnect-google-btn"),
  disconnectBtn: document.getElementById("disconnect-btn"),
  toast: document.getElementById("toast"),
};

let items = loadLocalItems();
let tombstones = loadTombstones();
let showCompleted = loadShowCompleted();
let reminderSettings = loadReminderSettings();
let firedReminderEntries = loadFiredReminderKeys();
let currentAuthStatus = "local";
let editingId = null;
let waitingEditId = null;
let toastTimer = null;
let reminderTimer = null;
let reminderAudioContext = null;
let pushReady = false;
let pushSetupInFlight = false;
let pushScheduleCount = null;
let pushTestInFlight = false;
let applicationServerKeyPromise = null;

/* ============================================================================
   Theme Management (Light / Dark)
   ========================================================================== */

function getEffectiveTheme(pref) {
  if (pref === "light" || pref === "dark") return pref;
  return window.matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

function applyTheme(pref) {
  const effective = getEffectiveTheme(pref);
  document.documentElement.setAttribute("data-theme", effective);
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute(
      "content",
      effective === "dark" ? "#1c1c1e" : "#f59e0b",
    );
  }
  dom.themeToggle.setAttribute(
    "aria-label",
    effective === "dark"
      ? "Zum hellen Design wechseln"
      : "Zum dunklen Design wechseln",
  );
  dom.themeToggle.title =
    effective === "dark"
      ? "Helles Design aktivieren"
      : "Dunkles Design aktivieren";
}

function toggleTheme() {
  const currentEffective =
    document.documentElement.getAttribute("data-theme") || "light";
  const next = currentEffective === "dark" ? "light" : "dark";
  saveThemePreference(next);
  applyTheme(next);
}

function updateSoundToggle() {
  const enabled = reminderSettings.soundEnabled;
  dom.soundToggle.setAttribute("aria-pressed", String(enabled));
  dom.soundToggle.setAttribute(
    "aria-label",
    enabled ? "Akustische Erinnerung deaktivieren" : "Akustische Erinnerung aktivieren",
  );
  dom.soundToggle.title = enabled
    ? "Akustische Erinnerung deaktivieren"
    : "Akustische Erinnerung aktivieren";
  dom.soundToggle.classList.toggle("is-sound-enabled", enabled);
}

function updateReminderSettingsFromDialog() {
  const wasPushEnabled = reminderSettings.pushEnabled;
  const offsets = Array.from(dom.reminderOffsetInputs)
    .filter((input) => input.checked)
    .map((input) => Number(input.dataset.reminderOffset));
  const amount = Number.parseInt(dom.customReminderAmount.value, 10);
  reminderSettings = {
    ...reminderSettings,
    atDueTime: dom.reminderAtDue.checked,
    offsetsMinutes: offsets,
    customOffsetEnabled: dom.customReminderEnabled.checked,
    customAmount: Number.isInteger(amount)
      ? Math.min(365, Math.max(1, amount))
      : 1,
    customUnit: dom.customReminderUnit.value,
    pushEnabled: dom.pushRemindersEnabled.checked,
  };
  dom.customReminderAmount.value = String(reminderSettings.customAmount);
  dom.customReminderAmount.disabled = !reminderSettings.customOffsetEnabled;
  dom.customReminderUnit.disabled = !reminderSettings.customOffsetEnabled;
  saveReminderSettings(reminderSettings);
  updateNotificationPermissionUI();
  if (reminderSettings.pushEnabled) {
    if (pushReady) {
      syncPushScheduleInBackground();
    } else {
      void getApplicationServerKey().catch((error) => {
        console.warn("Öffentlicher Push-Schlüssel konnte nicht geladen werden:", error);
      });
    }
    if (
      !pushReady &&
      "Notification" in window &&
      Notification.permission === "granted"
    ) {
      void setupPushDevice();
    }
  } else {
    pushReady = false;
    if (wasPushEnabled) {
      syncPushScheduleInBackground();
    }
  }
}

function initializeReminderSettingsDialog() {
  dom.reminderAtDue.checked = reminderSettings.atDueTime;
  for (const input of dom.reminderOffsetInputs) {
    input.checked = reminderSettings.offsetsMinutes.includes(
      Number(input.dataset.reminderOffset),
    );
  }
  dom.customReminderEnabled.checked = reminderSettings.customOffsetEnabled;
  dom.customReminderAmount.value = String(reminderSettings.customAmount);
  dom.customReminderUnit.value = reminderSettings.customUnit;
  dom.pushRemindersEnabled.checked = reminderSettings.pushEnabled;
  dom.customReminderAmount.disabled = !reminderSettings.customOffsetEnabled;
  dom.customReminderUnit.disabled = !reminderSettings.customOffsetEnabled;
  updateSoundToggle();
  updateNotificationPermissionUI();
}

function updateNotificationPermissionUI() {
  if (!("Notification" in window)) {
    dom.notificationPermissionStatus.textContent =
      "Systembenachrichtigungen werden von diesem Browser nicht unterstützt.";
    dom.pushStatus.textContent =
      "Push-Erinnerungen werden von diesem Browser nicht unterstützt.";
    dom.enableNotificationsBtn.hidden = true;
    return;
  }

  if (Notification.permission === "granted") {
    dom.notificationPermissionStatus.textContent =
      "Systembenachrichtigungen sind aktiviert.";
    dom.enableNotificationsBtn.hidden = !reminderSettings.pushEnabled || pushReady;
    dom.enableNotificationsBtn.textContent = "Push-Verbindung einrichten";
  } else if (Notification.permission === "denied") {
    dom.notificationPermissionStatus.textContent =
      "Benachrichtigungen sind im Browser blockiert. Erlaube sie in den Website-Einstellungen.";
    dom.enableNotificationsBtn.textContent = "Benachrichtigungen erlauben / Push einrichten";
    dom.enableNotificationsBtn.hidden = true;
  } else {
    dom.notificationPermissionStatus.textContent =
      "Erlaube Systembenachrichtigungen, damit Erinnerungen als Pop-up erscheinen.";
    dom.enableNotificationsBtn.textContent = "Benachrichtigungen erlauben / Push einrichten";
    dom.enableNotificationsBtn.hidden = false;
  }
  dom.pushStatus.textContent = reminderSettings.pushEnabled
    ? pushReady
      ? pushScheduleCount === null
        ? "Push ist auf diesem Gerät aktiv."
        : `Push aktiv · ${pushScheduleCount} Erinnerung${pushScheduleCount === 1 ? "" : "en"} beim Worker eingeplant.`
      : "Push ist ausgewählt, aber auf diesem Gerät noch nicht eingerichtet."
    : "Push bei geschlossener App ist deaktiviert.";
  dom.testPushBtn.hidden = !pushReady || !reminderSettings.pushEnabled;
}

async function requestNotificationPermission() {
  if (!("Notification" in window)) {
    updateNotificationPermissionUI();
    return;
  }
  try {
    await Notification.requestPermission();
    updateNotificationPermissionUI();
    if (Notification.permission === "granted") {
      if (reminderSettings.pushEnabled) {
        await setupPushDevice();
      } else {
        showToast("Systembenachrichtigungen aktiviert");
      }
    }
  } catch (error) {
    console.warn("Benachrichtigungsberechtigung konnte nicht angefragt werden:", error);
    dom.notificationPermissionStatus.textContent =
      "Die Benachrichtigungsberechtigung konnte nicht angefragt werden.";
  }
}

function decodeApplicationServerKey(value) {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64 + "=".repeat((4 - base64.length % 4) % 4));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function getApplicationServerKey() {
  if (!applicationServerKeyPromise) {
    applicationServerKeyPromise = fetch(`${CONFIG.WORKER_URL}/api/push/public-key`)
      .then(async (response) => {
        if (!response.ok) {
          throw new Error(`VAPID-Schlüssel konnte nicht geladen werden (HTTP ${response.status})`);
        }
        const keyData = await response.json();
        if (typeof keyData.publicKey !== "string" || !keyData.publicKey) {
          throw new Error("Der Worker hat keinen gültigen öffentlichen Push-Schlüssel geliefert");
        }
        return decodeApplicationServerKey(keyData.publicKey);
      })
      .catch((error) => {
        applicationServerKeyPromise = null;
        throw error;
      });
  }
  return applicationServerKeyPromise;
}

function getOrCreatePushToken() {
  let token = loadPushDeviceToken();
  if (token) return token;
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  token = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  savePushDeviceToken(token);
  return token;
}

function buildPushReminderSchedule() {
  const now = Date.now();
  const maxLatenessMs = 30 * 60 * 1000;
  const schedule = [];

  for (const item of items) {
    if (item.completed || !item.dueDate || !item.dueTime) continue;
    const dueAt = new Date(`${item.dueDate}T${item.dueTime}:00`);
    if (Number.isNaN(dueAt.getTime())) continue;

    const [year, month, day] = item.dueDate.split("-");
    for (const offsetMinutes of getReminderOffsets()) {
      const triggerAt = dueAt.getTime() - offsetMinutes * 60 * 1000;
      const key = `${item.id}|${item.dueDate}|${item.dueTime}|${offsetMinutes}`;
      if (
        triggerAt < now - maxLatenessMs ||
        firedReminderEntries.some((entry) => entry.key === key)
      ) continue;
      const lead = offsetMinutes
        ? `Termin in ${formatReminderLeadTime(offsetMinutes)} · `
        : "Jetzt fällig · ";
      schedule.push({
        key,
        title: `Erinnerung: ${item.title}`.slice(0, 256),
        body: `${lead}${day}.${month}.${year} um ${item.dueTime} Uhr`,
        triggerAt,
        silent: !reminderSettings.soundEnabled,
      });
    }
  }

  return schedule;
}

async function syncPushReminderSchedule() {
  const token = loadPushDeviceToken();
  if (!token || !isSyncConfigured()) return null;
  const response = await fetch(`${CONFIG.WORKER_URL}/api/push/schedule`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      schedule: reminderSettings.pushEnabled ? buildPushReminderSchedule() : [],
    }),
  });
  if (!response.ok) {
    throw new Error(`Push-Zeitplan konnte nicht gespeichert werden (HTTP ${response.status})`);
  }
  const result = await response.json();
  pushScheduleCount = Number.isInteger(result.scheduled) ? result.scheduled : null;
  updateNotificationPermissionUI();
  return pushScheduleCount;
}

function syncPushScheduleInBackground() {
  void syncPushReminderSchedule().catch((error) => {
    console.warn("Push-Zeitplan konnte nicht synchronisiert werden:", error);
    if (reminderSettings.pushEnabled) {
      pushReady = false;
      pushScheduleCount = null;
      updateNotificationPermissionUI();
      dom.pushStatus.textContent = "Push-Synchronisierung fehlgeschlagen. Verbindung bitte erneut einrichten.";
    }
  });
}

async function setupPushDevice() {
  if (!reminderSettings.pushEnabled || pushSetupInFlight) return;
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
    pushReady = false;
    dom.enableNotificationsBtn.hidden = true;
    dom.pushStatus.textContent = "Push wird von diesem Browser nicht unterstützt.";
    return;
  }
  if (!("Notification" in window) || Notification.permission !== "granted") {
    pushReady = false;
    updateNotificationPermissionUI();
    return;
  }

  pushSetupInFlight = true;
  try {
    const registration = await navigator.serviceWorker.ready;
    let subscription = await registration.pushManager.getSubscription();
    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: await getApplicationServerKey(),
      });
    }

    const token = getOrCreatePushToken();
    const response = await fetch(`${CONFIG.WORKER_URL}/api/push/device`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token, subscription: subscription.toJSON() }),
    });
    if (!response.ok) {
      throw new Error(`Push-Gerät konnte nicht registriert werden (HTTP ${response.status})`);
    }

    pushReady = true;
    await syncPushReminderSchedule();
    updateNotificationPermissionUI();
    showToast("Push-Erinnerungen auf diesem Gerät aktiviert");
  } catch (error) {
    pushReady = false;
    pushScheduleCount = null;
    updateNotificationPermissionUI();
    dom.pushStatus.textContent = `Push konnte nicht eingerichtet werden: ${error.message}`;
    console.error("Push-Einrichtung fehlgeschlagen:", error);
  } finally {
    pushSetupInFlight = false;
  }
}

async function sendPushTest() {
  if (!pushReady || pushTestInFlight) return;
  const token = loadPushDeviceToken();
  if (!token) {
    dom.pushStatus.textContent = "Kein Push-Gerätetoken gefunden. Push bitte erneut einrichten.";
    return;
  }

  pushTestInFlight = true;
  dom.testPushBtn.disabled = true;
  dom.testPushBtn.textContent = "Test-Push wird gesendet …";
  try {
    const response = await fetch(`${CONFIG.WORKER_URL}/api/push/test`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
    });
    if (!response.ok) {
      throw new Error(`Worker-Antwort HTTP ${response.status}`);
    }
    dom.pushStatus.textContent =
      "Test-Push vom Push-Dienst angenommen. Prüfe jetzt die Benachrichtigungsleiste bzw. das Windows-Info-Center.";
  } catch (error) {
    dom.pushStatus.textContent = `Test-Push fehlgeschlagen: ${error.message}`;
    console.error("Test-Push fehlgeschlagen:", error);
  } finally {
    pushTestInFlight = false;
    dom.testPushBtn.disabled = false;
    dom.testPushBtn.textContent = "Test-Push jetzt senden";
  }
}

function unlockReminderAudio() {
  const AudioContextConstructor = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextConstructor) return;
  try {
    reminderAudioContext ||= new AudioContextConstructor();
    reminderAudioContext.resume().catch((error) => {
      console.warn("Akustische Erinnerung konnte nicht aktiviert werden:", error);
    });
  } catch (error) {
    console.warn("Akustische Erinnerung wird von diesem Browser nicht unterstützt:", error);
  }
}

function playReminderPing() {
  if (!reminderSettings.soundEnabled || !reminderAudioContext ||
      reminderAudioContext.state !== "running") return;
  const oscillator = reminderAudioContext.createOscillator();
  const gain = reminderAudioContext.createGain();
  const now = reminderAudioContext.currentTime;
  oscillator.frequency.value = 880;
  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(0.12, now + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.22);
  oscillator.connect(gain);
  gain.connect(reminderAudioContext.destination);
  oscillator.start(now);
  oscillator.stop(now + 0.23);
}

function getReminderOffsets() {
  const offsets = reminderSettings.atDueTime ? [0] : [];
  offsets.push(...reminderSettings.offsetsMinutes);
  if (reminderSettings.customOffsetEnabled) {
    const unitMinutes = {
      minutes: 1,
      hours: 60,
      days: 1440,
    };
    offsets.push(reminderSettings.customAmount * unitMinutes[reminderSettings.customUnit]);
  }
  return [...new Set(offsets)];
}

function formatReminderLeadTime(minutes) {
  if (minutes % 1440 === 0) {
    const days = minutes / 1440;
    return `${days} ${days === 1 ? "Tag" : "Tage"}`;
  }
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return `${hours} ${hours === 1 ? "Stunde" : "Stunden"}`;
  }
  return `${minutes} ${minutes === 1 ? "Minute" : "Minuten"}`;
}

async function showReminderNotification(item, offsetMinutes) {
  const [year, month, day] = item.dueDate.split("-");
  const title = `Erinnerung: ${item.title}`;
  const body = offsetMinutes
    ? `Termin in ${formatReminderLeadTime(offsetMinutes)} · ${day}.${month}.${year} um ${item.dueTime} Uhr`
    : `Jetzt fällig · ${day}.${month}.${year} um ${item.dueTime} Uhr`;
  const options = {
    body,
    icon: "./icons/icon-192.png",
    tag: `quicktask-${item.id}-${item.dueDate}-${item.dueTime}-${offsetMinutes}`,
    data: { url: "./" },
    silent: true,
  };

  try {
    const registration = await navigator.serviceWorker?.getRegistration();
    if (registration?.showNotification) {
      await registration.showNotification(title, options);
    } else {
      new Notification(title, options);
    }
  } catch (error) {
    console.warn("Systembenachrichtigung konnte nicht angezeigt werden:", error);
    showToast(`Erinnerung: ${item.title}`);
  }
}

function checkDueReminders() {
  if (pushReady) return;
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  const now = Date.now();
  const maxLatenessMs = 5 * 60 * 1000;
  let changed = false;

  for (const item of items) {
    if (item.completed || !item.dueDate || !item.dueTime) continue;
    const dueAt = new Date(`${item.dueDate}T${item.dueTime}:00`);
    if (Number.isNaN(dueAt.getTime())) continue;

    for (const offsetMinutes of getReminderOffsets()) {
      const triggerAt = dueAt.getTime() - offsetMinutes * 60 * 1000;
      if (now < triggerAt || now - triggerAt > maxLatenessMs) continue;

      const key = `${item.id}|${item.dueDate}|${item.dueTime}|${offsetMinutes}`;
      if (firedReminderEntries.some((entry) => entry.key === key)) continue;
      firedReminderEntries.push({ key, timestamp: now });
      changed = true;
      void showReminderNotification(item, offsetMinutes);
      playReminderPing();
    }
  }

  if (changed) {
    firedReminderEntries = firedReminderEntries.filter(
      (entry) => now - entry.timestamp <= 30 * 86400000,
    );
    saveFiredReminderKeys(firedReminderEntries);
  }
}

/* ============================================================================
   Toast / Feedback Helper
   ========================================================================== */

function showToast(message) {
  if (!dom.toast) return;
  dom.toast.textContent = message;
  dom.toast.hidden = false;
  dom.toast.classList.add("is-visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    dom.toast.classList.remove("is-visible");
    toastTimer = setTimeout(() => {
      dom.toast.hidden = true;
    }, 200);
  }, 2600);
}

/* ============================================================================
   Live-Vorschau des Natural Language Parsers
   ========================================================================== */

function renderParserPreview(rawValue) {
  const trimmed = rawValue.trim();
  if (!trimmed) {
    dom.preview.hidden = true;
    dom.preview.innerHTML = "";
    return;
  }

  const parsed = parseTaskInput(trimmed);
  const hasMetadata = Boolean(
    parsed.dueDate || parsed.dueTime || parsed.recurrence || parsed.waitingFor,
  );

  if (!hasMetadata) {
    dom.preview.hidden = true;
    dom.preview.innerHTML = "";
    return;
  }

  const chips = [];

  if (parsed.title) {
    chips.push(
      `<span class="preview-chip preview-chip--title" title="Erkannter Titel">📝 ${escapeHtml(parsed.title)}</span>`,
    );
  }

  if (parsed.dueDate) {
    const formatted = formatDueDate(parsed.dueDate);
    chips.push(
      `<span class="preview-chip preview-chip--date">📅 ${escapeHtml(formatted.text)}</span>`,
    );
  }

  if (parsed.dueTime) {
    chips.push(
      `<span class="preview-chip preview-chip--time">🕒 ${escapeHtml(parsed.dueTime)} Uhr</span>`,
    );
  }

  if (parsed.recurrenceLabel) {
    chips.push(
      `<span class="preview-chip preview-chip--recurrence">🔁 ${escapeHtml(parsed.recurrenceLabel)}</span>`,
    );
  }

  if (parsed.waitingFor) {
    chips.push(
      `<span class="preview-chip preview-chip--waiting">⏳ ${escapeHtml(parsed.waitingFor)}</span>`,
    );
  }

  dom.preview.innerHTML = `${chips.join("")}<span class="preview-hint">Strg+Enter ↵</span>`;
  dom.preview.hidden = false;
}

function resizeQuickInput() {
  resizeTextarea(dom.input);
}

function resizeTextarea(textarea) {
  textarea.style.height = "auto";
  textarea.style.height = `${textarea.scrollHeight}px`;
}

/* ============================================================================
   CRUD & Synchronisation
   ========================================================================== */

function persistAndSync() {
  saveLocalItems(items);
  saveTombstones(tombstones);
  scheduleSync();
  if (reminderSettings.pushEnabled) {
    syncPushScheduleInBackground();
  }
}

function addItemFromInput(rawText) {
  const parsed = parseTaskInput(rawText);
  if (!parsed.title) {
    showToast("Bitte einen Titel eingeben");
    return;
  }

  const nowIso = new Date().toISOString();
  const newItem = {
    id: crypto.randomUUID
      ? crypto.randomUUID()
      : `qt-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    title: parsed.title,
    completed: false,
    completedAt: null,
    dueDate: parsed.dueDate,
    dueTime: parsed.dueTime,
    recurrence: parsed.recurrence,
    recurrenceLabel: parsed.recurrenceLabel,
    waitingFor: parsed.waitingFor || null,
    calendarSyncEnabled: true,
    calendarEventId: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  items.unshift(newItem);
  dom.input.value = "";
  resizeQuickInput();
  renderParserPreview("");
  renderList();
  persistAndSync();
}

function toggleItemCompletion(id) {
  const item = items.find((i) => i.id === id);
  if (!item) return;

  const now = new Date();
  const nowIso = now.toISOString();

  // Wiederkehrende Aufgabe -> direkt auf nächstes Fälligkeitsdatum verschieben
  if (!item.completed && item.recurrence) {
    const nextDate = computeNextOccurrence(item.dueDate, item.recurrence, now);
    item.dueDate = nextDate;
    item.updatedAt = nowIso;
    renderList();
    persistAndSync();
    const formatted = formatDueDate(nextDate, now);
    showToast(`Nächster Termin: ${formatted.text}`);
    return;
  }

  item.completed = !item.completed;
  item.completedAt = item.completed ? nowIso : null;
  item.updatedAt = nowIso;

  renderList();
  persistAndSync();
}

function rescheduleItem(id, days) {
  const item = items.find((i) => i.id === id);
  if (!item || item.completed) return;

  const now = new Date();
  const nextDate = shiftDueDate(item.dueDate, days, now);
  item.dueDate = nextDate;
  item.updatedAt = now.toISOString();

  renderList();
  persistAndSync();

  const formatted = formatDueDate(nextDate, now);
  const timePart = item.dueTime ? ` · ${item.dueTime}` : "";
  showToast(`Verschoben auf: ${formatted.text}${timePart}`);
}

function toggleWaitingStatus(id) {
  const item = items.find((i) => i.id === id);
  if (!item || item.completed) return;

  if (item.waitingFor) {
    item.waitingFor = null;
    if (waitingEditId === id) waitingEditId = null;
    showToast("„Wartet auf“-Status entfernt");
  } else {
    item.waitingFor = "Rückmeldung";
    showToast("Als „Wartet auf“ markiert (Badge klicken zum Ergänzen)");
  }
  item.updatedAt = new Date().toISOString();

  renderList();
  persistAndSync();
}

function toggleCalendarSync(id) {
  const item = items.find((i) => i.id === id);
  if (!item || (!item.dueDate && !item.dueTime)) return;

  item.calendarSyncEnabled = item.calendarSyncEnabled === false;
  item.updatedAt = new Date().toISOString();

  renderList();
  persistAndSync();

  if (item.calendarSyncEnabled) {
    showToast(
      isWorkerConnected()
        ? "Google Calendar-Sync aktiviert"
        : "Kalender-Sync aktiviert — wird bei der nächsten Verbindung übernommen",
    );
  } else {
    showToast(
      isWorkerConnected()
        ? "Google Calendar-Sync deaktiviert"
        : "Wird beim nächsten Sync aus Google Calendar entfernt",
    );
  }
}

function saveWaitingNote(id, rawValue) {
  const item = items.find((i) => i.id === id);
  waitingEditId = null;
  if (!item) {
    renderList();
    return;
  }

  const trimmed = rawValue.trim();
  item.waitingFor = trimmed || null;
  item.updatedAt = new Date().toISOString();

  renderList();
  persistAndSync();
}

function deleteItem(id) {
  const idx = items.findIndex((i) => i.id === id);
  if (idx === -1) return;

  items.splice(idx, 1);
  tombstones[id] = new Date().toISOString();

  if (editingId === id) editingId = null;
  if (waitingEditId === id) waitingEditId = null;

  renderList();
  persistAndSync();
}

function clearCompletedItems() {
  const completed = items.filter((i) => i.completed);
  if (completed.length === 0) return;

  const nowIso = new Date().toISOString();
  for (const item of completed) {
    tombstones[item.id] = nowIso;
  }

  items = items.filter((i) => !i.completed);
  renderList();
  persistAndSync();
  showToast("Erledigte Einträge entfernt");
}

function formatWaitingToken(waitingFor) {
  if (!waitingFor) return "";
  if (waitingFor === "Rückmeldung") return "#wartet";
  if (/\s/.test(waitingFor)) return `#wartet(${waitingFor})`;
  return `#wartet:${waitingFor}`;
}

function reconstructRawText(item) {
  const parts = [item.title];
  if (item.dueDate) {
    const [y, m, d] = item.dueDate.split("-");
    parts.push(`${d}.${m}.${y}`);
  }
  if (item.dueTime) {
    parts.push(item.dueTime);
  }
  if (item.recurrenceLabel) {
    parts.push(`!${item.recurrenceLabel.toLowerCase()}`);
  }
  if (item.waitingFor) {
    parts.push(formatWaitingToken(item.waitingFor));
  }
  return parts.join(" ");
}

function saveInlineEdit(id, newRawText) {
  const item = items.find((i) => i.id === id);
  editingId = null;
  if (!item) {
    renderList();
    return;
  }

  const trimmed = newRawText.trim();
  if (!trimmed) {
    renderList();
    return;
  }

  const parsed = parseTaskInput(trimmed);
  if (!parsed.title) {
    renderList();
    return;
  }

  item.title = parsed.title;
  item.dueDate = parsed.dueDate;
  item.dueTime = parsed.dueTime;
  item.recurrence = parsed.recurrence;
  item.recurrenceLabel = parsed.recurrenceLabel;
  item.waitingFor = parsed.waitingFor || null;
  item.updatedAt = new Date().toISOString();

  renderList();
  persistAndSync();
}

/* ============================================================================
   Sortierung & Rendering
   ========================================================================== */

function sortActiveItems(list) {
  return [...list].sort((a, b) => {
    const aHasDate = Boolean(a.dueDate);
    const bHasDate = Boolean(b.dueDate);
    if (aHasDate && !bHasDate) return -1;
    if (!aHasDate && bHasDate) return 1;
    if (aHasDate && bHasDate) {
      const aKey = `${a.dueDate}T${a.dueTime || "23:59"}`;
      const bKey = `${b.dueDate}T${b.dueTime || "23:59"}`;
      if (aKey !== bKey) return aKey.localeCompare(bKey);
    }
    return Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0);
  });
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function createQuickShiftButton(label, title, onClick) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "quick-shift-btn";
  btn.textContent = label;
  btn.title = title;
  btn.setAttribute("aria-label", title);
  btn.addEventListener("click", onClick);
  return btn;
}

function createItemElement(item) {
  const li = document.createElement("li");
  const hasMeta = Boolean(
    item.dueDate ||
    item.dueTime ||
    item.recurrence ||
    item.waitingFor ||
    item.calendarEventId,
  );
  li.className = `task-item${item.completed ? " is-completed" : ""}${hasMeta ? " is-task" : " is-note"}${item.waitingFor ? " is-waiting" : ""}`;
  li.dataset.id = item.id;

  // Checkbox
  const checkbox = document.createElement("button");
  checkbox.type = "button";
  checkbox.className = "task-checkbox";
  checkbox.setAttribute("role", "checkbox");
  checkbox.setAttribute("aria-checked", String(item.completed));
  checkbox.setAttribute(
    "aria-label",
    item.completed
      ? `${item.title} als offen markieren`
      : `${item.title} abhaken`,
  );
  checkbox.innerHTML = item.completed
    ? '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-6.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>'
    : "";
  checkbox.addEventListener("click", () => toggleItemCompletion(item.id));

  // Inhalt (Titel + Badges + Schnellaktionen oder Inline-Editor)
  const body = document.createElement("div");
  body.className = "task-body";

  if (editingId === item.id) {
    const editInput = document.createElement("textarea");
    editInput.rows = 1;
    editInput.className = "task-inline-input";
    editInput.value = reconstructRawText(item);
    editInput.setAttribute("aria-label", "Eintrag bearbeiten");

    let handled = false;
    editInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        handled = true;
        saveInlineEdit(item.id, editInput.value);
      } else if (e.key === "Escape") {
        e.preventDefault();
        handled = true;
        editingId = null;
        renderList();
      }
    });
    editInput.addEventListener("input", () => resizeTextarea(editInput));
    editInput.addEventListener("blur", () => {
      if (!handled) {
        saveInlineEdit(item.id, editInput.value);
      }
    });

    body.appendChild(editInput);
    requestAnimationFrame(() => {
      editInput.focus();
      resizeTextarea(editInput);
      editInput.setSelectionRange(
        editInput.value.length,
        editInput.value.length,
      );
    });
  } else {
    const titleEl = document.createElement("div");
    titleEl.className = "task-title";
    titleEl.textContent = item.title;
    titleEl.title = "Klicken zum Bearbeiten";
    titleEl.tabIndex = 0;
    titleEl.addEventListener("click", () => {
      editingId = item.id;
      waitingEditId = null;
      renderList();
    });
    titleEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === "F2") {
        e.preventDefault();
        editingId = item.id;
        waitingEditId = null;
        renderList();
      }
    });
    body.appendChild(titleEl);

    if (hasMeta || waitingEditId === item.id) {
      const meta = document.createElement("div");
      meta.className = "task-meta";

      if (item.dueDate) {
        const due = formatDueDate(item.dueDate);
        const dateBadge = document.createElement("span");
        dateBadge.className = `meta-badge meta-badge--${item.completed ? "done" : due.state}`;
        const timePart = item.dueTime ? ` · ${item.dueTime}` : "";
        dateBadge.textContent = `${due.text}${timePart}`;
        meta.appendChild(dateBadge);
      }

      if (item.recurrenceLabel) {
        const recBadge = document.createElement("span");
        recBadge.className = "meta-badge meta-badge--recurrence";
        recBadge.textContent = `↻ ${item.recurrenceLabel}`;
        meta.appendChild(recBadge);
      }

      if (waitingEditId === item.id) {
        const waitInput = document.createElement("input");
        waitInput.type = "text";
        waitInput.className = "waiting-inline-input";
        waitInput.placeholder = "Wartet auf… (z. B. Max)";
        waitInput.value =
          item.waitingFor && item.waitingFor !== "Rückmeldung"
            ? item.waitingFor
            : "";
        waitInput.setAttribute("aria-label", "Wartet auf Notiz");

        let waitHandled = false;
        waitInput.addEventListener("keydown", (e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            waitHandled = true;
            saveWaitingNote(item.id, waitInput.value || "Rückmeldung");
          } else if (e.key === "Escape") {
            e.preventDefault();
            waitHandled = true;
            waitingEditId = null;
            renderList();
          }
        });
        waitInput.addEventListener("blur", () => {
          if (!waitHandled) {
            saveWaitingNote(item.id, waitInput.value || "Rückmeldung");
          }
        });

        meta.appendChild(waitInput);
        requestAnimationFrame(() => {
          waitInput.focus();
          waitInput.select();
        });
      } else if (item.waitingFor) {
        const waitBadge = document.createElement("button");
        waitBadge.type = "button";
        waitBadge.className = "meta-badge meta-badge--waiting";
        waitBadge.title = "Klicken, um „Wartet auf“-Grund einzugeben";
        waitBadge.textContent =
          item.waitingFor === "Rückmeldung"
            ? "⏳ Wartet"
            : `⏳ Wartet: ${item.waitingFor}`;
        waitBadge.addEventListener("click", () => {
          if (item.completed) return;
          waitingEditId = item.id;
          editingId = null;
          renderList();
        });
        meta.appendChild(waitBadge);
      }

      if (item.dueDate || item.dueTime) {
        const calendarSyncEnabled = item.calendarSyncEnabled !== false;
        const isCalendarEventPresent =
          Boolean(item.calendarEventId) && calendarSyncEnabled;
        const calBadge = document.createElement("button");
        calBadge.type = "button";
        calBadge.className = `meta-badge meta-badge--calendar-toggle meta-badge--${
          isCalendarEventPresent ? "synced" : "future"
        }`;
        calBadge.setAttribute("aria-pressed", String(calendarSyncEnabled));
        calBadge.setAttribute(
          "aria-label",
          isCalendarEventPresent
            ? "In Google Calendar eingetragen. Anklicken, um den Termin zu entfernen"
            : calendarSyncEnabled
              ? "Für Google Calendar aktiviert, aber noch nicht eingetragen. Anklicken, um die Synchronisierung auszuschalten"
              : "Nicht in Google Calendar eingetragen. Anklicken, um die Synchronisierung einzuschalten",
        );
        calBadge.title = calendarSyncEnabled
          ? isCalendarEventPresent
            ? "In Google Calendar eingetragen — anklicken zum Entfernen"
            : "Google Calendar-Sync aktiviert — anklicken zum Deaktivieren"
          : "Nicht in Google Calendar — anklicken zum Synchronisieren";
        calBadge.textContent = "cal";
        calBadge.addEventListener("click", () => toggleCalendarSync(item.id));
        meta.appendChild(calBadge);
      }

      body.appendChild(meta);
    }

    if (!item.completed) {
      const actions = document.createElement("div");
      actions.className = "task-quick-actions";

      actions.append(
        createQuickShiftButton("+1T", "Auf morgen / +1 Tag verschieben", () =>
          rescheduleItem(item.id, 1),
        ),
        createQuickShiftButton("+3T", "Um 3 Tage verschieben", () =>
          rescheduleItem(item.id, 3),
        ),
        createQuickShiftButton("+1W", "Um 1 Woche verschieben", () =>
          rescheduleItem(item.id, 7),
        ),
      );

      const waitBtn = document.createElement("button");
      waitBtn.type = "button";
      waitBtn.className = `quick-shift-btn quick-shift-btn--wait${item.waitingFor ? " is-active" : ""}`;
      waitBtn.textContent = "⏳";
      waitBtn.title = item.waitingFor
        ? "„Wartet auf“-Markierung entfernen"
        : "Als „Wartet auf“ markieren";
      waitBtn.setAttribute("aria-pressed", String(Boolean(item.waitingFor)));
      waitBtn.addEventListener("click", () => toggleWaitingStatus(item.id));
      actions.appendChild(waitBtn);

      body.appendChild(actions);
    }
  }

  // Löschen-Button
  const deleteBtn = document.createElement("button");
  deleteBtn.type = "button";
  deleteBtn.className = "task-delete";
  deleteBtn.setAttribute("aria-label", `${item.title} löschen`);
  deleteBtn.title = "Löschen";
  deleteBtn.innerHTML =
    '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
  deleteBtn.addEventListener("click", () => deleteItem(item.id));

  li.append(checkbox, body, deleteBtn);
  return li;
}

function renderList() {
  const active = sortActiveItems(items.filter((i) => !i.completed));
  const completed = items
    .filter((i) => i.completed)
    .sort(
      (a, b) => Date.parse(b.completedAt || 0) - Date.parse(a.completedAt || 0),
    );

  dom.activeList.innerHTML = "";
  for (const item of active) {
    dom.activeList.appendChild(createItemElement(item));
  }

  dom.emptyState.hidden = active.length > 0 || completed.length > 0;

  if (completed.length > 0) {
    dom.completedSection.hidden = false;
    dom.completedCount.textContent = String(completed.length);
    dom.completedToggle.setAttribute("aria-expanded", String(showCompleted));
    dom.completedList.hidden = !showCompleted;
    dom.completedList.innerHTML = "";
    if (showCompleted) {
      for (const item of completed) {
        dom.completedList.appendChild(createItemElement(item));
      }
    }
  } else {
    dom.completedSection.hidden = true;
    dom.completedList.innerHTML = "";
  }
}

/* ============================================================================
   Sync & Verbindungsstatus UI
   ========================================================================== */

function updateAuthUI({ status, message }) {
  currentAuthStatus = status;
  dom.googleDot.dataset.status = status;
  dom.googleBtn.title = message || "Status der Synchronisation";

  switch (status) {
    case "connected":
      dom.googleLabel.textContent = "Sync aktiv";
      break;
    case "syncing":
      dom.googleLabel.textContent = "Sync…";
      break;
    case "connecting":
      dom.googleLabel.textContent = "Verbinde…";
      break;
    case "google_expired":
      dom.googleLabel.textContent = "Kalender erneuern";
      break;
    case "offline":
      dom.googleLabel.textContent = "Offline · Lokal";
      break;
    case "error":
      dom.googleLabel.textContent = "Sync-Fehler";
      break;
    case "unconfigured":
    case "local":
    default:
      dom.googleLabel.textContent = isSyncConfigured() ? "Verbinden" : "Lokal";
      break;
  }
}

function handleStatusButtonClick() {
  if (currentAuthStatus === "google_expired") {
    connectWorkerAccount();
    return;
  }

  if (isWorkerConnected()) {
    if (typeof dom.setupDialog?.showModal === "function") {
      dom.setupDialog.showModal();
    } else {
      syncWithWorker({ silent: false });
    }
    return;
  }

  if (!isSyncConfigured()) {
    showToast("Worker-URL in js/config.js hinterlegen");
    return;
  }

  const res = connectWorkerAccount();
  if (!res.started && res.reason === "offline") {
    showToast("Offline — Verbindung nicht möglich");
  }
}

/* ============================================================================
   Event Listeners & Shortcuts
   ========================================================================== */

function bindEvents() {
  dom.form.addEventListener("submit", (e) => {
    e.preventDefault();
    addItemFromInput(dom.input.value);
  });

  dom.input.addEventListener("input", () => {
    resizeQuickInput();
    renderParserPreview(dom.input.value);
  });

  dom.input.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && dom.input.value) {
      dom.input.value = "";
      resizeQuickInput();
      renderParserPreview("");
    } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      dom.form.requestSubmit();
    }
  });

  dom.completedToggle.addEventListener("click", () => {
    showCompleted = !showCompleted;
    saveShowCompleted(showCompleted);
    renderList();
  });

  dom.clearCompletedBtn.addEventListener("click", clearCompletedItems);
  dom.themeToggle.addEventListener("click", toggleTheme);
  dom.googleBtn.addEventListener("click", handleStatusButtonClick);
  dom.refreshSyncBtn.addEventListener("click", () => {
    if (!isWorkerConnected()) {
      showToast("Gerät ist nicht mit der Synchronisierung verbunden");
      return;
    }
    syncWithWorker({ silent: false, upload: false });
  });
  dom.soundToggle.addEventListener("click", () => {
    reminderSettings.soundEnabled = !reminderSettings.soundEnabled;
    saveReminderSettings(reminderSettings);
    updateSoundToggle();
    if (reminderSettings.soundEnabled) {
      unlockReminderAudio();
      showToast("Akustische Erinnerung aktiviert");
    } else {
      showToast("Akustische Erinnerung deaktiviert");
    }
    if (reminderSettings.pushEnabled) {
      syncPushScheduleInBackground();
    }
  });

  dom.settingsToggle.addEventListener("click", () => {
    initializeReminderSettingsDialog();
    if (typeof dom.settingsDialog.showModal === "function") {
      dom.settingsDialog.showModal();
    } else {
      dom.settingsDialog.setAttribute("open", "");
    }
  });

  dom.closeSettingsBtn.addEventListener("click", () => dom.settingsDialog.close());
  dom.settingsDialog.addEventListener("click", (e) => {
    if (e.target === dom.settingsDialog) dom.settingsDialog.close();
  });

  dom.settingsDialog.addEventListener("change", (e) => {
    if (
      e.target === dom.reminderAtDue ||
      e.target === dom.customReminderEnabled ||
      e.target === dom.customReminderAmount ||
      e.target === dom.customReminderUnit ||
      e.target === dom.pushRemindersEnabled ||
      Array.from(dom.reminderOffsetInputs).includes(e.target)
    ) {
      updateReminderSettingsFromDialog();
    }
  });
  dom.enableNotificationsBtn.addEventListener("click", requestNotificationPermission);
  dom.testPushBtn.addEventListener("click", sendPushTest);
  document.addEventListener("pointerdown", () => {
    if (reminderSettings.soundEnabled) unlockReminderAudio();
  }, { once: true });

  if (dom.closeDialogBtn && dom.setupDialog) {
    dom.closeDialogBtn.addEventListener("click", () => dom.setupDialog.close());
    dom.setupDialog.addEventListener("click", (e) => {
      if (e.target === dom.setupDialog) dom.setupDialog.close();
    });
  }

  if (dom.syncNowBtn) {
    dom.syncNowBtn.addEventListener("click", () => {
      dom.setupDialog?.close();
      syncWithWorker({ silent: false });
    });
  }

  if (dom.reconnectGoogleBtn) {
    dom.reconnectGoogleBtn.addEventListener("click", () => {
      dom.setupDialog?.close();
      connectWorkerAccount();
    });
  }

  if (dom.disconnectBtn) {
    dom.disconnectBtn.addEventListener("click", () => {
      dom.setupDialog?.close();
      disconnectWorkerAccount();
      showToast("Dieses Gerät wurde getrennt");
    });
  }

  // Globale Keyboard-Shortcuts (Zero-Friction)
  document.addEventListener("keydown", (e) => {
    const target = e.target;
    const isInputActive =
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement;

    if (
      !isInputActive &&
      (e.key === "/" || (e.altKey && e.key.toLowerCase() === "n"))
    ) {
      e.preventDefault();
      dom.input.focus();
    } else if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "d") {
      e.preventDefault();
      toggleTheme();
    }
  });

  // System-Theme beobachten
  window
    .matchMedia("(prefers-color-scheme: dark)")
    .addEventListener("change", () => {
      if (loadThemePreference() === "system") {
        applyTheme("system");
      }
    });

  document.addEventListener("visibilitychange", checkDueReminders);
  window.addEventListener("focus", checkDueReminders);
}

/* ============================================================================
   Service Worker & Bootstrap
   ========================================================================== */

function registerServiceWorker() {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch((err) => {
      console.warn("Service Worker Registrierung übersprungen:", err);
    });
  }
}

function init() {
  applyTheme(loadThemePreference());
  initializeReminderSettingsDialog();
  renderList();
  bindEvents();
  resizeQuickInput();
  registerServiceWorker();
  checkDueReminders();
  clearInterval(reminderTimer);
  reminderTimer = setInterval(checkDueReminders, 15000);
  if (
    reminderSettings.pushEnabled &&
    "Notification" in window &&
    Notification.permission === "granted"
  ) {
    void setupPushDevice();
  }

  initAuth({
    onStatusChange: updateAuthUI,
    onSyncComplete: (mergedItems, meta = {}) => {
      items = mergedItems;
      renderList();
      if (meta.itemsChanged && reminderSettings.pushEnabled) {
        syncPushScheduleInBackground();
      }
      if (meta.googleNeedsReconnect) {
        showToast(
          "Google-Kalender-Token abgelaufen — oben „Kalender erneuern“ klicken",
        );
      }
    },
  });

  // Auto-Fokus direkt beim Start (wie Windows Kurznotizen)
  requestAnimationFrame(() => dom.input.focus());
}

init();
