import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker from '../src/index.js';

test('calendar sync can be disabled and enabled without recreating opted-out events', async () => {
  const token = 'calendar-sync-test-token';
  const tokenHash = Array.from(
    new Uint8Array(
      await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(token)
      )
    ),
    (byte) => byte.toString(16).padStart(2, '0')
  ).join('');
  const kvData = new Map([
    [`device:${tokenHash}`, { email: 'test@example.com' }],
    [
      'google_auth_v1',
      {
        refreshToken: 'refresh-token',
        accessToken: 'access-token',
        expiresAt: Date.now() + 3600000
      }
    ],
    [
      'tasks_data_v1',
      {
        items: [
          {
            id: 'task-1',
            title: 'Arzttermin',
            dueDate: '2026-12-20',
            completed: false,
            calendarSyncEnabled: true,
            calendarEventId: 'event-1',
            updatedAt: '2026-12-19T10:00:00.000Z'
          }
        ],
        tombstones: {}
      }
    ],
    ['calendar_state_v1', { 'task-1': { eventId: 'event-1', sig: 'old-signature' } }]
  ]);
  let putCount = 0;
  const kv = {
    async get(key, options = {}) {
      const value = kvData.get(key);
      if (value === undefined) return null;
      return options.type === 'json' ? value : JSON.stringify(value);
    },
    async put(key, value) {
      putCount += 1;
      kvData.set(key, typeof value === 'string' ? JSON.parse(value) : value);
    },
    async delete(key) {
      kvData.delete(key);
    }
  };
  const env = {
    QUICKTASK_KV: kv,
    CALENDAR_ID: 'primary',
    DEFAULT_EVENT_DURATION_MINUTES: '30'
  };
  const fetchCalls = [];
  let createdEventCount = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const method = options.method || 'GET';
    fetchCalls.push({ url: String(url), method });
    if (method === 'DELETE') return new Response(null, { status: 204 });
    if (method === 'POST' && String(url).endsWith('/events')) {
      createdEventCount += 1;
      return new Response(JSON.stringify({ id: `event-${createdEventCount + 1}` }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    throw new Error(`Unexpected Google Calendar request: ${method} ${url}`);
  };

  async function sync(items) {
    const request = new Request('https://worker.test/api/sync', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ items, tombstones: {}, timeZone: 'Europe/Berlin' })
    });
    const response = await worker.fetch(request, env);
    assert.equal(response.status, 200);
    return response.json();
  }

  try {
    const disabled = await sync([
      {
        id: 'task-1',
        title: 'Arzttermin',
        dueDate: '2026-12-20',
        completed: false,
        calendarSyncEnabled: false,
        calendarEventId: 'event-1',
        updatedAt: '2026-12-19T11:00:00.000Z'
      }
    ]);

    assert.ok(
      fetchCalls.some(
        (call) => call.method === 'DELETE' && call.url.endsWith('/events/event-1')
      )
    );
    assert.equal(disabled.items[0].calendarSyncEnabled, false);
    assert.equal(disabled.items[0].calendarEventId, null);

    const callCountAfterDelete = fetchCalls.length;
    await sync(disabled.items);
    assert.equal(fetchCalls.length, callCountAfterDelete);

    const enabled = await sync([
      {
        ...disabled.items[0],
        calendarSyncEnabled: true,
        updatedAt: '2026-12-19T12:00:00.000Z'
      }
    ]);
    assert.ok(
      fetchCalls.some(
        (call) => call.method === 'POST' && call.url.endsWith('/events')
      )
    );
    assert.equal(enabled.items[0].calendarEventId, 'event-2');

    const withLegacyItem = await sync([
      ...enabled.items,
      {
        id: 'legacy-task',
        title: 'Legacy-Eintrag',
        dueDate: '2026-12-21',
        completed: false,
        updatedAt: '2026-12-19T13:00:00.000Z'
      }
    ]);
    assert.equal(
      withLegacyItem.items.find((item) => item.id === 'legacy-task').calendarEventId,
      'event-3'
    );

    const writesBeforeNoopSync = putCount;
    const repeated = await sync(withLegacyItem.items);
    assert.equal(putCount, writesBeforeNoopSync);
    assert.equal(repeated.updatedAt, withLegacyItem.updatedAt);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
