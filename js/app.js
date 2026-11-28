/**
 * QuickTask — Hauptsteuerung, UI-Events & Keyboard-Shortcuts
 */

import { isGoogleConfigured } from './config.js';
import {
  parseTaskInput,
  computeNextOccurrence,
  formatDueDate
} from './parser.js';
import {
  loadLocalItems,
  saveLocalItems,
  loadTombstones,
  saveTombstones,
  loadThemePreference,
  saveThemePreference,
  loadShowCompleted,
  saveShowCompleted,
  initGoogleAuth,
  connectGoogle,
  disconnectGoogle,
  getAccessToken,
  scheduleDriveSync
} from './storage.js';
import { syncTaskToCalendar, deleteCalendarEvent } from './calendar.js';

const dom = {
  form: document.getElementById('quick-add-form'),
  input: document.getElementById('quick-input'),
  preview: document.getElementById('parser-preview'),
  activeList: document.getElementById('active-list'),
  completedSection: document.getElementById('completed-section'),
  completedToggle: document.getElementById('completed-toggle'),
  completedCount: document.getElementById('completed-count'),
  completedList: document.getElementById('completed-list'),
  clearCompletedBtn: document.getElementById('clear-completed-btn'),
  emptyState: document.getElementById('empty-state'),
  themeToggle: document.getElementById('theme-toggle'),
  googleBtn: document.getElementById('google-status-btn'),
  googleDot: document.getElementById('google-status-dot'),
  googleLabel: document.getElementById('google-status-label'),
  setupDialog: document.getElementById('setup-dialog'),
  closeDialogBtn: document.getElementById('close-dialog-btn'),
  toast: document.getElementById('toast')
};

let items = loadLocalItems();
let tombstones = loadTombstones();
let showCompleted = loadShowCompleted();
let currentAuthStatus = 'local';
let editingId = null;
let toastTimer = null;

/* ============================================================================
   Theme Management (Light / Dark)
   ========================================================================== */

function getEffectiveTheme(pref) {
  if (pref === 'light' || pref === 'dark') return pref;
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function applyTheme(pref) {
  const effective = getEffectiveTheme(pref);
  document.documentElement.setAttribute('data-theme', effective);
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute('content', effective === 'dark' ? '#1c1c1e' : '#f59e0b');
  }
  dom.themeToggle.setAttribute(
    'aria-label',
    effective === 'dark' ? 'Zum hellen Design wechseln' : 'Zum dunklen Design wechseln'
  );
  dom.themeToggle.title =
    effective === 'dark' ? 'Helles Design aktivieren' : 'Dunkles Design aktivieren';
}

function toggleTheme() {
  const currentEffective = document.documentElement.getAttribute('data-theme') || 'light';
  const next = currentEffective === 'dark' ? 'light' : 'dark';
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
  dom.toast.classList.add('is-visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    dom.toast.classList.remove('is-visible');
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
    dom.preview.innerHTML = '';
    return;
  }

  const parsed = parseTaskInput(trimmed);
  const hasMetadata = Boolean(parsed.dueDate || parsed.dueTime || parsed.recurrence);

  if (!hasMetadata) {
    dom.preview.hidden = true;
    dom.preview.innerHTML = '';
    return;
  }

  const chips = [];

  if (parsed.title) {
    chips.push(`<span class="preview-chip preview-chip--title" title="Erkannter Titel">📝 ${escapeHtml(parsed.title)}</span>`);
  }

  if (parsed.dueDate) {
    const formatted = formatDueDate(parsed.dueDate);
    chips.push(`<span class="preview-chip preview-chip--date">📅 ${escapeHtml(formatted.text)}</span>`);
  }

  if (parsed.dueTime) {
    chips.push(`<span class="preview-chip preview-chip--time">🕒 ${escapeHtml(parsed.dueTime)} Uhr</span>`);
  }

  if (parsed.recurrenceLabel) {
    chips.push(`<span class="preview-chip preview-chip--recurrence">🔁 ${escapeHtml(parsed.recurrenceLabel)}</span>`);
  }

  dom.preview.innerHTML = `${chips.join('')}<span class="preview-hint">Enter ↵</span>`;
  dom.preview.hidden = false;
}

/* ============================================================================
   CRUD & Synchronisation
   ========================================================================== */

function persistAndSync(taskToCalendar = null) {
  saveLocalItems(items);
  saveTombstones(tombstones);
  scheduleDriveSync();

  const token = getAccessToken();
  if (taskToCalendar && token && navigator.onLine) {
    syncTaskToCalendar(taskToCalendar, token)
      .then(({ calendarEventId }) => {
        const target = items.find((i) => i.id === taskToCalendar.id);
        if (target && target.calendarEventId !== calendarEventId) {
          target.calendarEventId = calendarEventId;
          saveLocalItems(items);
          scheduleDriveSync();
          renderList();
        }
      })
      .catch((err) => {
        console.error('Google Calendar Sync fehlgeschlagen:', err);
        showToast('Lokal gespeichert — Kalender-Sync fehlgeschlagen');
      });
  }
}

function addItemFromInput(rawText) {
  const parsed = parseTaskInput(rawText);
  if (!parsed.title) {
    showToast('Bitte einen Titel eingeben');
    return;
  }

  const nowIso = new Date().toISOString();
  const newItem = {
    id: crypto.randomUUID ? crypto.randomUUID() : `qt-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    title: parsed.title,
    completed: false,
    completedAt: null,
    dueDate: parsed.dueDate,
    dueTime: parsed.dueTime,
    recurrence: parsed.recurrence,
    recurrenceLabel: parsed.recurrenceLabel,
    calendarEventId: null,
    createdAt: nowIso,
    updatedAt: nowIso
  };

  items.unshift(newItem);
  dom.input.value = '';
  renderParserPreview('');
  renderList();
  persistAndSync(newItem.dueDate ? newItem : null);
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
    persistAndSync(item);
    const formatted = formatDueDate(nextDate, now);
    showToast(`Nächster Termin: ${formatted.text}`);
    return;
  }

  item.completed = !item.completed;
  item.completedAt = item.completed ? nowIso : null;
  item.updatedAt = nowIso;

  renderList();
  persistAndSync(item.dueDate || item.calendarEventId ? item : null);
}

function deleteItem(id) {
  const idx = items.findIndex((i) => i.id === id);
  if (idx === -1) return;

  const [removed] = items.splice(idx, 1);
  tombstones[id] = new Date().toISOString();

  if (editingId === id) editingId = null;

  renderList();
  persistAndSync(null);

  const token = getAccessToken();
  if (removed.calendarEventId && token && navigator.onLine) {
    deleteCalendarEvent(removed.calendarEventId, token).catch((err) => {
      console.error('Kalendereintrag konnte nicht gelöscht werden:', err);
    });
  }
}

function clearCompletedItems() {
  const completed = items.filter((i) => i.completed);
  if (completed.length === 0) return;

  const nowIso = new Date().toISOString();
  const token = getAccessToken();
  for (const item of completed) {
    tombstones[item.id] = nowIso;
    if (item.calendarEventId && token && navigator.onLine) {
      deleteCalendarEvent(item.calendarEventId, token).catch(() => {});
    }
  }

  items = items.filter((i) => !i.completed);
  renderList();
  persistAndSync(null);
  showToast('Erledigte Einträge entfernt');
}

function reconstructRawText(item) {
  const parts = [item.title];
  if (item.dueDate) {
    const [y, m, d] = item.dueDate.split('-');
    parts.push(`${d}.${m}.${y}`);
  }
  if (item.dueTime) {
    parts.push(item.dueTime);
  }
  if (item.recurrenceLabel) {
    parts.push(`!${item.recurrenceLabel.toLowerCase()}`);
  }
  return parts.join(' ');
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

  const hadDateOrEvent = Boolean(item.dueDate || item.calendarEventId);
  item.title = parsed.title;
  item.dueDate = parsed.dueDate;
  item.dueTime = parsed.dueTime;
  item.recurrence = parsed.recurrence;
  item.recurrenceLabel = parsed.recurrenceLabel;
  item.updatedAt = new Date().toISOString();

  renderList();
  persistAndSync(hadDateOrEvent || item.dueDate ? item : null);
}

/* ============================================================================
   Sortierung & Rendering
   ========================================================================== */

function sortActiveItems(list) {
  return [...list].sort((a, b) => {
    // Aufgaben mit Datum vor reinen Kurznotizen oder nach Fälligkeit?
    // Chronologisch nach Datum/Zeit, gefolgt von Kurznotizen nach Erstellungszeit
    const aHasDate = Boolean(a.dueDate);
    const bHasDate = Boolean(b.dueDate);
    if (aHasDate && !bHasDate) return -1;
    if (!aHasDate && bHasDate) return 1;
    if (aHasDate && bHasDate) {
      const aKey = `${a.dueDate}T${a.dueTime || '23:59'}`;
      const bKey = `${b.dueDate}T${b.dueTime || '23:59'}`;
      if (aKey !== bKey) return aKey.localeCompare(bKey);
    }
    return Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0);
  });
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function createItemElement(item) {
  const li = document.createElement('li');
  const isNoteOnly = !item.dueDate && !item.dueTime && !item.recurrence;
  li.className = `task-item${item.completed ? ' is-completed' : ''}${isNoteOnly ? ' is-note' : ' is-task'}`;
  li.dataset.id = item.id;

  // Checkbox
  const checkbox = document.createElement('button');
  checkbox.type = 'button';
  checkbox.className = 'task-checkbox';
  checkbox.setAttribute('role', 'checkbox');
  checkbox.setAttribute('aria-checked', String(item.completed));
  checkbox.setAttribute(
    'aria-label',
    item.completed ? `${item.title} als offen markieren` : `${item.title} abhaken`
  );
  checkbox.innerHTML = item.completed
    ? '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-6.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>'
    : '';
  checkbox.addEventListener('click', () => toggleItemCompletion(item.id));

  // Inhalt (Titel + Badges oder Inline-Editor)
  const body = document.createElement('div');
  body.className = 'task-body';

  if (editingId === item.id) {
    const editInput = document.createElement('input');
    editInput.type = 'text';
    editInput.className = 'task-inline-input';
    editInput.value = reconstructRawText(item);
    editInput.setAttribute('aria-label', 'Eintrag bearbeiten');

    let handled = false;
    editInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        handled = true;
        saveInlineEdit(item.id, editInput.value);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        handled = true;
        editingId = null;
        renderList();
      }
    });
    editInput.addEventListener('blur', () => {
      if (!handled) {
        saveInlineEdit(item.id, editInput.value);
      }
    });

    body.appendChild(editInput);
    requestAnimationFrame(() => {
      editInput.focus();
      editInput.setSelectionRange(editInput.value.length, editInput.value.length);
    });
  } else {
    const titleEl = document.createElement('div');
    titleEl.className = 'task-title';
    titleEl.textContent = item.title;
    titleEl.title = 'Klicken zum Bearbeiten';
    titleEl.tabIndex = 0;
    titleEl.addEventListener('click', () => {
      editingId = item.id;
      renderList();
    });
    titleEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === 'F2') {
        e.preventDefault();
        editingId = item.id;
        renderList();
      }
    });
    body.appendChild(titleEl);

    if (!isNoteOnly) {
      const meta = document.createElement('div');
      meta.className = 'task-meta';

      if (item.dueDate) {
        const due = formatDueDate(item.dueDate);
        const dateBadge = document.createElement('span');
        dateBadge.className = `meta-badge meta-badge--${item.completed ? 'done' : due.state}`;
        const timePart = item.dueTime ? ` · ${item.dueTime}` : '';
        dateBadge.textContent = `${due.text}${timePart}`;
        meta.appendChild(dateBadge);
      }

      if (item.recurrenceLabel) {
        const recBadge = document.createElement('span');
        recBadge.className = 'meta-badge meta-badge--recurrence';
        recBadge.textContent = `↻ ${item.recurrenceLabel}`;
        meta.appendChild(recBadge);
      }

      if (item.calendarEventId) {
        const calBadge = document.createElement('span');
        calBadge.className = 'meta-badge meta-badge--synced';
        calBadge.title = 'Mit Google Calendar synchronisiert';
        calBadge.textContent = 'Kalender';
        meta.appendChild(calBadge);
      }

      body.appendChild(meta);
    }
  }

  // Löschen-Button
  const deleteBtn = document.createElement('button');
  deleteBtn.type = 'button';
  deleteBtn.className = 'task-delete';
  deleteBtn.setAttribute('aria-label', `${item.title} löschen`);
  deleteBtn.title = 'Löschen';
  deleteBtn.innerHTML =
    '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
  deleteBtn.addEventListener('click', () => deleteItem(item.id));

  li.append(checkbox, body, deleteBtn);
  return li;
}

function renderList() {
  const active = sortActiveItems(items.filter((i) => !i.completed));
  const completed = items
    .filter((i) => i.completed)
    .sort((a, b) => Date.parse(b.completedAt || 0) - Date.parse(a.completedAt || 0));

  dom.activeList.innerHTML = '';
  for (const item of active) {
    dom.activeList.appendChild(createItemElement(item));
  }

  dom.emptyState.hidden = active.length > 0 || completed.length > 0;

  if (completed.length > 0) {
    dom.completedSection.hidden = false;
    dom.completedCount.textContent = String(completed.length);
    dom.completedToggle.setAttribute('aria-expanded', String(showCompleted));
    dom.completedList.hidden = !showCompleted;
    dom.completedList.innerHTML = '';
    if (showCompleted) {
      for (const item of completed) {
        dom.completedList.appendChild(createItemElement(item));
      }
    }
  } else {
    dom.completedSection.hidden = true;
    dom.completedList.innerHTML = '';
  }
}

/* ============================================================================
   Google Verbindungsstatus UI
   ========================================================================== */

function updateAuthUI({ status, message }) {
  currentAuthStatus = status;
  dom.googleDot.dataset.status = status;
  dom.googleBtn.title = message || 'Status der Synchronisation';

  switch (status) {
    case 'connected':
      dom.googleLabel.textContent = 'Google aktiv';
      break;
    case 'syncing':
      dom.googleLabel.textContent = 'Sync…';
      break;
    case 'connecting':
      dom.googleLabel.textContent = 'Verbinde…';
      break;
    case 'offline':
      dom.googleLabel.textContent = 'Offline · Lokal';
      break;
    case 'error':
      dom.googleLabel.textContent = 'Lokal (Sync-Fehler)';
      break;
    case 'unconfigured':
    case 'local':
    default:
      dom.googleLabel.textContent = isGoogleConfigured() ? 'Lokal · Verbinden' : 'Lokal';
      break;
  }
}

function handleGoogleButtonClick() {
  if (currentAuthStatus === 'connected' || currentAuthStatus === 'syncing') {
    disconnectGoogle();
    showToast('Google-Verbindung getrennt');
    return;
  }

  if (!isGoogleConfigured()) {
    if (typeof dom.setupDialog?.showModal === 'function') {
      dom.setupDialog.showModal();
    } else {
      showToast('Client-ID in js/config.js hinterlegen, um Google zu verbinden');
    }
    return;
  }

  const res = connectGoogle();
  if (!res.started && res.reason === 'offline') {
    showToast('Offline — Verbindung nicht möglich');
  }
}

/* ============================================================================
   Event Listeners & Shortcuts
   ========================================================================== */

function bindEvents() {
  dom.form.addEventListener('submit', (e) => {
    e.preventDefault();
    addItemFromInput(dom.input.value);
  });

  dom.input.addEventListener('input', () => {
    renderParserPreview(dom.input.value);
  });

  dom.input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && dom.input.value) {
      dom.input.value = '';
      renderParserPreview('');
    }
  });

  dom.completedToggle.addEventListener('click', () => {
    showCompleted = !showCompleted;
    saveShowCompleted(showCompleted);
    renderList();
  });

  dom.clearCompletedBtn.addEventListener('click', clearCompletedItems);
  dom.themeToggle.addEventListener('click', toggleTheme);
  dom.googleBtn.addEventListener('click', handleGoogleButtonClick);

  if (dom.closeDialogBtn && dom.setupDialog) {
    dom.closeDialogBtn.addEventListener('click', () => dom.setupDialog.close());
    dom.setupDialog.addEventListener('click', (e) => {
      if (e.target === dom.setupDialog) dom.setupDialog.close();
    });
  }

  // Globale Keyboard-Shortcuts (Zero-Friction)
  document.addEventListener('keydown', (e) => {
    const target = e.target;
    const isInputActive =
      target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;

    if (!isInputActive && (e.key === '/' || (e.altKey && e.key.toLowerCase() === 'n'))) {
      e.preventDefault();
      dom.input.focus();
    } else if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'd') {
      e.preventDefault();
      toggleTheme();
    }
  });

  // System-Theme & Online/Offline beobachten
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (loadThemePreference() === 'system') {
      applyTheme('system');
    }
  });

  window.addEventListener('online', () => {
    initGoogleAuth({
      onStatusChange: updateAuthUI,
      onSyncComplete: (mergedItems) => {
        items = mergedItems;
        renderList();
      }
    });
  });

  window.addEventListener('offline', () => {
    updateAuthUI({ status: 'offline', message: 'Offline — Änderungen lokal gespeichert' });
  });
}

/* ============================================================================
   Service Worker & Bootstrap
   ========================================================================== */

function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch((err) => {
      console.warn('Service Worker Registrierung übersprungen:', err);
    });
  }
}

function init() {
  applyTheme(loadThemePreference());
  renderList();
  bindEvents();
  registerServiceWorker();

  initGoogleAuth({
    onStatusChange: updateAuthUI,
    onSyncComplete: (mergedItems) => {
      items = mergedItems;
      renderList();
    }
  });

  // Auto-Fokus direkt beim Start (wie Windows Kurznotizen)
  requestAnimationFrame(() => dom.input.focus());
}

init();
