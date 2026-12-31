/**
 * QuickTask — Hauptsteuerung, UI-Events & Keyboard-Shortcuts
 */

import { isSyncConfigured } from "./config.js";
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
  googleBtn: document.getElementById("google-status-btn"),
  googleDot: document.getElementById("google-status-dot"),
  googleLabel: document.getElementById("google-status-label"),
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
let currentAuthStatus = "local";
let editingId = null;
let waitingEditId = null;
let toastTimer = null;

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
  renderList();
  bindEvents();
  resizeQuickInput();
  registerServiceWorker();

  initAuth({
    onStatusChange: updateAuthUI,
    onSyncComplete: (mergedItems, meta = {}) => {
      items = mergedItems;
      renderList();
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
