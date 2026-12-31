/**
 * QuickTask — Natural Language Parser für schnelle Direkteingaben
 *
 * Erkennt in Echtzeit Datum, Uhrzeit und Wiederholungen aus freiem Text
 * und trennt sie sauber vom Aufgabentitel.
 *
 * Beispiele:
 * - "Zahnarzt anrufen morgen 10:30 !jährlich"
 * - "Standup fr 9 Uhr !wöchentlich"
 * - "Angebot prüfen morgen #wartet:Max"
 * - "Steuererklärung 15.12.2026"
 * - "Milch kaufen" (reine Kurznotiz ohne Metadaten)
 */

const WEEKDAY_MAP = {
  so: 0, sonntag: 0,
  mo: 1, montag: 1,
  di: 2, dienstag: 2,
  mi: 3, mittwoch: 3,
  do: 4, donnerstag: 4,
  fr: 5, freitag: 5,
  sa: 6, samstag: 6
};

const RECURRENCE_MAP = {
  täglich: { rrule: 'RRULE:FREQ=DAILY', label: 'Täglich' },
  taeglich: { rrule: 'RRULE:FREQ=DAILY', label: 'Täglich' },
  wöchentlich: { rrule: 'RRULE:FREQ=WEEKLY', label: 'Wöchentlich' },
  woechentlich: { rrule: 'RRULE:FREQ=WEEKLY', label: 'Wöchentlich' },
  monatlich: { rrule: 'RRULE:FREQ=MONTHLY', label: 'Monatlich' },
  jährlich: { rrule: 'RRULE:FREQ=YEARLY', label: 'Jährlich' },
  jaehrlich: { rrule: 'RRULE:FREQ=YEARLY', label: 'Jährlich' }
};

const SHORT_WEEKDAYS = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];

/**
 * Formatiert ein lokales Date-Objekt als YYYY-MM-DD.
 * @param {Date} date
 * @returns {string}
 */
export function toISODate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Erzeugt ein lokales Date-Objekt um 00:00:00 aus YYYY-MM-DD.
 * @param {string} isoDate
 * @returns {Date}
 */
export function parseISODate(isoDate) {
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(y, m - 1, d);
}

/**
 * Prüft ob ein Kalenderdatum (Jahr, Monat 1-12, Tag 1-31) gültig ist.
 * @param {number} year
 * @param {number} month
 * @param {number} day
 * @returns {Date|null}
 */
function buildValidDate(year, month, day) {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const candidate = new Date(year, month - 1, day);
  if (
    candidate.getFullYear() !== year ||
    candidate.getMonth() !== month - 1 ||
    candidate.getDate() !== day
  ) {
    return null;
  }
  return candidate;
}

/**
 * Entfernt einen gefundenen Treffer-Bereich aus dem Text.
 * @param {string} text
 * @param {number} start
 * @param {number} length
 * @returns {string}
 */
function removeSpan(text, start, length) {
  return `${text.slice(0, start)} ${text.slice(start + length)}`;
}

/**
 * Parst eine Eingabezeile in Aufgabentitel und optionale Metadaten.
 * Hinweis: Verwendet Unicode-sichere Wortgrenzen (keine \b-Probleme mit ä/ö/ü).
 *
 * @param {string} rawInput
 * @param {Date} [now=new Date()] Referenzzeitpunkt für relative Daten
 * @returns {{
 *   title: string,
 *   dueDate: string|null,
 *   dueTime: string|null,
 *   recurrence: string|null,
 *   recurrenceLabel: string|null,
 *   waitingFor: string|null,
 *   dateSource: string|null
 * }}
 */
export function parseTaskInput(rawInput, now = new Date()) {
  let working = String(rawInput || '');
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  let dueDate = null;
  let dueTime = null;
  let recurrence = null;
  let recurrenceLabel = null;
  let waitingFor = null;
  let dateSource = null;

  // 0. "Wartet auf"-Marker erkennen: #wartet(Text), #wartet:Wort oder #wartet
  const waitPatterns = [
    /(^|\s)[#!]wartet\(([^)\n]+)\)(?=\s|$|[.,;!?])/i,
    /(^|\s)[#!]wartet:([^\s.,;!?]+)(?=\s|$|[.,;!?])/i,
    /(^|\s)[#!]wartet(?=\s|$|[.,;!?])/i
  ];
  for (const pattern of waitPatterns) {
    const match = working.match(pattern);
    if (match) {
      waitingFor = (match[2] || '').trim() || 'Rückmeldung';
      const offset = match.index + match[1].length;
      const tokenLen = match[0].length - match[1].length;
      working = removeSpan(working, offset, tokenLen);
      break;
    }
  }

  // 1. Wiederholung erkennen: !täglich, !wöchentlich, !monatlich, !jährlich
  const recRegex = /(^|\s)!(täglich|taeglich|wöchentlich|woechentlich|monatlich|jährlich|jaehrlich)(?=\s|$|[.,;])/i;
  const recMatch = working.match(recRegex);
  if (recMatch) {
    const key = recMatch[2].toLowerCase();
    const spec = RECURRENCE_MAP[key];
    if (spec) {
      recurrence = spec.rrule;
      recurrenceLabel = spec.label;
      const offset = recMatch.index + recMatch[1].length;
      working = removeSpan(working, offset, recMatch[2].length + 1);
    }
  }

  // 2. Uhrzeit erkennen: "14:30", "14:30 Uhr", "9 Uhr", optional vorangehendes "um"
  // Format A: HH:MM (optional "um", optional "Uhr")
  const timeColonRegex = /(^|\s)(?:(um)\s+)?(\d{1,2}):(\d{2})(?:\s*Uhr)?(?=\s|$|[.,;!?])/i;
  const timeColonMatch = working.match(timeColonRegex);
  if (timeColonMatch) {
    const hours = Number(timeColonMatch[3]);
    const minutes = Number(timeColonMatch[4]);
    if (hours >= 0 && hours <= 23 && minutes >= 0 && minutes <= 59) {
      dueTime = `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
      const offset = timeColonMatch.index + timeColonMatch[1].length;
      const tokenLen = timeColonMatch[0].length - timeColonMatch[1].length;
      working = removeSpan(working, offset, tokenLen);
    }
  } else {
    // Format B: "9 Uhr" oder "14 Uhr" (optional "um")
    const timeHourRegex = /(^|\s)(?:(um)\s+)?(\d{1,2})\s*Uhr(?=\s|$|[.,;!?])/i;
    const timeHourMatch = working.match(timeHourRegex);
    if (timeHourMatch) {
      const hours = Number(timeHourMatch[3]);
      if (hours >= 0 && hours <= 23) {
        dueTime = `${String(hours).padStart(2, '0')}:00`;
        const offset = timeHourMatch.index + timeHourMatch[1].length;
        const tokenLen = timeHourMatch[0].length - timeHourMatch[1].length;
        working = removeSpan(working, offset, tokenLen);
      }
    }
  }

  // 3. Datum erkennen (Priorität: relative Wörter -> Wochentage -> konkretes Datum)
  const relRegex = /(^|\s)(?:(am)\s+)?(heute|morgen|übermorgen|uebermorgen)(?=\s|$|[.,;!?])/i;
  const relMatch = working.match(relRegex);
  if (relMatch) {
    const word = relMatch[3].toLowerCase();
    const target = new Date(today);
    if (word === 'morgen') {
      target.setDate(target.getDate() + 1);
    } else if (word === 'übermorgen' || word === 'uebermorgen') {
      target.setDate(target.getDate() + 2);
    }
    dueDate = toISODate(target);
    dateSource = 'relative';
    const offset = relMatch.index + relMatch[1].length;
    const tokenLen = relMatch[0].length - relMatch[1].length;
    working = removeSpan(working, offset, tokenLen);
  }

  if (!dueDate) {
    const wdRegex = /(^|\s)(?:(am)\s+)?(montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonntag|mo|di|mi|do|fr|sa|so)(?=\s|$|[.,;!?])/i;
    const wdMatch = working.match(wdRegex);
    if (wdMatch) {
      const wdKey = wdMatch[3].toLowerCase();
      const targetDay = WEEKDAY_MAP[wdKey];
      if (targetDay !== undefined) {
        const diff = (targetDay - today.getDay() + 7) % 7 || 7;
        const target = new Date(today);
        target.setDate(target.getDate() + diff);
        dueDate = toISODate(target);
        dateSource = 'weekday';
        const offset = wdMatch.index + wdMatch[1].length;
        const tokenLen = wdMatch[0].length - wdMatch[1].length;
        working = removeSpan(working, offset, tokenLen);
      }
    }
  }

  if (!dueDate) {
    // Konkretes Datum: "15.12.2026", "15.12.26" oder "15.12."
    const absRegex = /(^|\s)(?:(am)\s+)?(\d{1,2})\.(\d{1,2})\.(\d{2,4})?(?=\s|$|[,;!?])/i;
    const absMatch = working.match(absRegex);
    if (absMatch) {
      const day = Number(absMatch[3]);
      const month = Number(absMatch[4]);
      const rawYear = absMatch[5];
      let year;
      if (rawYear) {
        year = rawYear.length === 2 ? 2000 + Number(rawYear) : Number(rawYear);
      } else {
        year = today.getFullYear();
      }
      let candidate = buildValidDate(year, month, day);
      if (candidate && !rawYear && candidate < today) {
        // Liegt das Datum ohne Jahreszahl in diesem Jahr bereits zurück -> nächstes Jahr
        candidate = buildValidDate(year + 1, month, day);
      }
      if (candidate) {
        dueDate = toISODate(candidate);
        dateSource = 'absolute';
        const offset = absMatch.index + absMatch[1].length;
        const tokenLen = absMatch[0].length - absMatch[1].length;
        working = removeSpan(working, offset, tokenLen);
      }
    }
  }

  // Wenn eine Uhrzeit oder Wiederholung angegeben wurde, aber kein Datum -> heute annehmen
  if (!dueDate && (dueTime || recurrence)) {
    dueDate = toISODate(today);
    dateSource = 'inferred';
  }

  const title = working
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]+/g, ' ')
    .trim();

  return {
    title,
    dueDate,
    dueTime,
    recurrence,
    recurrenceLabel,
    waitingFor,
    dateSource
  };
}

/**
 * Verschiebt ein Fälligkeitsdatum um N Tage.
 * Liegt das bisherige Datum in der Vergangenheit (oder existiert noch keines),
 * wird ab heute gerechnet.
 *
 * @param {string|null} currentISODate
 * @param {number} days
 * @param {Date} [now=new Date()]
 * @returns {string}
 */
export function shiftDueDate(currentISODate, days, now = new Date()) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const base = currentISODate ? parseISODate(currentISODate) : new Date(today);
  const target = base < today ? new Date(today) : new Date(base);
  target.setDate(target.getDate() + days);
  return toISODate(target);
}

/**
 * Berechnet für wiederkehrende Aufgaben das nächste Fälligkeitsdatum ab dem
 * aktuellen Fälligkeitsdatum (oder heute, falls das Datum weit zurückliegt).
 *
 * @param {string|null} currentISODate
 * @param {string} rrule z. B. "RRULE:FREQ=WEEKLY"
 * @param {Date} [now=new Date()]
 * @returns {string} Nächstes YYYY-MM-DD
 */
export function computeNextOccurrence(currentISODate, rrule, now = new Date()) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const base = currentISODate ? parseISODate(currentISODate) : new Date(today);
  const target = base < today ? new Date(today) : new Date(base);

  if (rrule.includes('FREQ=DAILY')) {
    target.setDate(target.getDate() + 1);
  } else if (rrule.includes('FREQ=WEEKLY')) {
    target.setDate(target.getDate() + 7);
  } else if (rrule.includes('FREQ=MONTHLY')) {
    const origDay = target.getDate();
    target.setDate(1);
    target.setMonth(target.getMonth() + 1);
    const maxDay = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
    target.setDate(Math.min(origDay, maxDay));
  } else if (rrule.includes('FREQ=YEARLY')) {
    const origMonth = target.getMonth();
    const origDay = target.getDate();
    target.setDate(1);
    target.setFullYear(target.getFullYear() + 1);
    target.setMonth(origMonth);
    const maxDay = new Date(target.getFullYear(), origMonth + 1, 0).getDate();
    target.setDate(Math.min(origDay, maxDay));
  }

  return toISODate(target);
}

/**
 * Formatiert ein ISO-Datum benutzerfreundlich auf Deutsch ("Heute", "Morgen", "Fr, 04.12.").
 *
 * @param {string|null} isoDate
 * @param {Date} [now=new Date()]
 * @returns {{ text: string, state: 'today'|'soon'|'future'|'overdue' }}
 */
export function formatDueDate(isoDate, now = new Date()) {
  if (!isoDate) return { text: '', state: 'future' };

  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const target = parseISODate(isoDate);
  const diffDays = Math.round((target - today) / 86400000);

  if (diffDays < 0) {
    const dd = String(target.getDate()).padStart(2, '0');
    const mm = String(target.getMonth() + 1).padStart(2, '0');
    return {
      text: diffDays === -1 ? 'Gestern' : `${dd}.${mm}.${target.getFullYear() !== today.getFullYear() ? target.getFullYear() : ''}`,
      state: 'overdue'
    };
  }
  if (diffDays === 0) return { text: 'Heute', state: 'today' };
  if (diffDays === 1) return { text: 'Morgen', state: 'soon' };
  if (diffDays === 2) return { text: 'Übermorgen', state: 'soon' };

  const dd = String(target.getDate()).padStart(2, '0');
  const mm = String(target.getMonth() + 1).padStart(2, '0');
  if (diffDays <= 6) {
    return { text: `${SHORT_WEEKDAYS[target.getDay()]}, ${dd}.${mm}.`, state: 'future' };
  }
  const yyyy = target.getFullYear() !== today.getFullYear() ? target.getFullYear() : '';
  return { text: `${dd}.${mm}.${yyyy}`, state: 'future' };
}
