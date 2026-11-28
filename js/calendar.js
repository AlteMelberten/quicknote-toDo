/**
 * QuickTask — Google Calendar API Integration
 *
 * Synchronisiert Aufgaben mit Datum/Uhrzeit automatisch als Termine
 * in den primären Google Kalender des angemeldeten Nutzers.
 * Unterstützt Einzeltermine, Ganztagestermine und RFC-5545-Wiederholungen (RRULE).
 */

import { CONFIG } from './config.js';
import { parseISODate, toISODate } from './parser.js';

const CALENDAR_API_BASE = 'https://www.googleapis.com/calendar/v3';

/**
 * Formatiert ein lokales Date-Objekt als RFC-3339-String inkl. Zeitzonen-Offset.
 * Beispiel: "2026-11-29T10:30:00+01:00"
 * @param {Date} date
 * @returns {string}
 */
function toLocalRFC3339(date) {
  const pad = (n) => String(n).padStart(2, '0');
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const absMin = Math.abs(offsetMinutes);
  const offH = pad(Math.floor(absMin / 60));
  const offM = pad(absMin % 60);

  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:00${sign}${offH}:${offM}`
  );
}

/**
 * Erstellt das Google-Calendar-Event-Payload aus einer QuickTask-Aufgabe.
 * @param {object} task
 * @returns {object}
 */
export function buildCalendarEventBody(task) {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Berlin';
  const baseDate = parseISODate(task.dueDate);

  const event = {
    summary: task.title,
    description: 'Erstellt mit QuickTask',
    reminders: { useDefault: true }
  };

  if (task.dueTime) {
    const [hh, mm] = task.dueTime.split(':').map(Number);
    const start = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate(), hh, mm, 0);
    const end = new Date(start.getTime() + CONFIG.DEFAULT_EVENT_DURATION_MINUTES * 60000);
    event.start = { dateTime: toLocalRFC3339(start), timeZone };
    event.end = { dateTime: toLocalRFC3339(end), timeZone };
  } else {
    const endDate = new Date(baseDate);
    endDate.setDate(endDate.getDate() + 1);
    event.start = { date: task.dueDate };
    event.end = { date: toISODate(endDate) };
  }

  if (task.recurrence) {
    event.recurrence = [task.recurrence];
  } else {
    event.recurrence = null;
  }

  return event;
}

/**
 * Hilfsfunktion für autorisierte Requests an die Google Calendar API.
 * @param {string} path
 * @param {string} accessToken
 * @param {RequestInit} [options={}]
 */
async function calendarFetch(path, accessToken, options = {}) {
  const url = `${CALENDAR_API_BASE}/calendars/${encodeURIComponent(CONFIG.CALENDAR_ID)}${path}`;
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
    throw new Error(`Calendar API (${response.status}): ${errText}`);
  }

  const data = await response.json();
  return { status: response.status, data };
}

/**
 * Löscht ein verknüpftes Google-Calendar-Ereignis.
 * @param {string} eventId
 * @param {string} accessToken
 */
export async function deleteCalendarEvent(eventId, accessToken) {
  if (!eventId || !accessToken) return;
  await calendarFetch(`/events/${encodeURIComponent(eventId)}`, accessToken, {
    method: 'DELETE'
  });
}

/**
 * Synchronisiert eine einzelne Aufgabe mit Google Calendar (Anlegen, Aktualisieren oder Löschen).
 *
 * @param {object} task
 * @param {string|null} accessToken
 * @returns {Promise<{ calendarEventId: string|null }>}
 */
export async function syncTaskToCalendar(task, accessToken) {
  if (!accessToken || !navigator.onLine) {
    return { calendarEventId: task.calendarEventId || null };
  }

  const shouldHaveEvent = Boolean(task.dueDate) && (!task.completed || Boolean(task.recurrence));

  // Fall 1: Aufgabe hat kein Datum mehr oder wurde (nicht-wiederkehrend) erledigt -> Event löschen
  if (!shouldHaveEvent) {
    if (task.calendarEventId) {
      await deleteCalendarEvent(task.calendarEventId, accessToken);
    }
    return { calendarEventId: null };
  }

  const body = buildCalendarEventBody(task);

  // Fall 2: Bestehendes Event aktualisieren
  if (task.calendarEventId) {
    const res = await calendarFetch(`/events/${encodeURIComponent(task.calendarEventId)}`, accessToken, {
      method: 'PATCH',
      body: JSON.stringify(body)
    });

    // Falls Event extern im Kalender gelöscht wurde (404/410), neu anlegen
    if (res.status !== 404 && res.status !== 410 && res.data?.id) {
      return { calendarEventId: res.data.id };
    }
  }

  // Fall 3: Neues Event erstellen
  const created = await calendarFetch('/events', accessToken, {
    method: 'POST',
    body: JSON.stringify(body)
  });

  return { calendarEventId: created.data?.id || null };
}
