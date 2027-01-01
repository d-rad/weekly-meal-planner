const test = require('node:test');
const assert = require('node:assert/strict');
const { sendDueAlerts, ROOT } = require('../sender');

// Minimal in-memory stand-in for the Realtime Database.
function fakeDb(calendar, members = { amy: 'Amy', bob: 'Bob' }) {
  const data = { mealPlanner: { calendar }, members };
  const get = (p) => p.split('/').reduce((o, k) => (o == null ? undefined : o[k]), data) ?? null;
  const set = (p, v) => {
    const keys = p.split('/'), last = keys.pop();
    const parent = keys.reduce((o, k) => (o[k] ??= {}), data);
    if (v === null) delete parent[last]; else parent[last] = v;
  };
  return {
    value: (p) => get(`${ROOT}/${p}`),
    ref: (p) => ({
      get: async () => ({ val: () => structuredClone(get(p)) }),
      remove: async () => set(p, null),
      update: async (u) => Object.entries(u).forEach(([k, v]) => set(`${p}/${k}`, v)),
      transaction: async (fn) => {
        const next = fn(get(p));
        if (next === undefined) return { committed: false };
        set(p, next);
        return { committed: true };
      },
    }),
  };
}

const log = { warn() {}, error() {} };
let rev = 0;
const now = Date.parse('2026-07-10T20:50:30Z');          // 3:50 PM Chicago
const calendar = (over = {}) => ({
  rev: ++rev,
  items: { dentist: { title: 'Dentist', startDate: '2026-07-10', startTime: '16:00', location: 'Main St',
    timeZone: 'America/Chicago', categoryId: 'health', owners: { amy: true }, alerts: [10] } },
  categories: { health: { name: 'Health', emoji: '🩺' } },
  devices: {
    amyPhone: { ownerId: 'amy', token: 'T-amy', lastSeen: 1 },
    bobPhone: { ownerId: 'bob', token: 'T-bob', lastSeen: 1 },
  },
  ...over,
});
const recorder = (fail) => {
  const sent = [];
  return { sent, send: async (m) => { if (fail) throw Object.assign(new Error('x'), { code: fail }); sent.push(m); } };
};

test('only the owner is notified, and only once', async () => {
  const db = fakeDb(calendar()), messaging = recorder();
  await sendDueAlerts({ db, messaging, now, log });
  await sendDueAlerts({ db, messaging, now: now + 60000, log });
  assert.deepEqual(messaging.sent.map(m => m.token), ['T-amy']);
  assert.equal(messaging.sent[0].data.title, '🩺 Dentist');
  assert.equal(messaging.sent[0].data.body, 'Today at 4:00 PM · Main St');
});

test('all tagged owners are notified', async () => {
  const c = calendar();
  c.items.dentist.owners.bob = true;
  const messaging = recorder();
  await sendDueAlerts({ db: fakeDb(c), messaging, now, log });
  assert.deepEqual(messaging.sent.map(m => m.token).sort(), ['T-amy', 'T-bob']);
});

test('follow-ups say the task is still open', async () => {
  const messaging = recorder();
  const c = calendar({ items: { oil: { type: 'task', title: 'Oil change', startDate: '2026-07-06', startTime: '15:50',
    timeZone: 'America/Chicago', owners: { amy: true }, nag: 'daily' } } });
  await sendDueAlerts({ db: fakeDb(c), messaging, now, log });
  assert.deepEqual(messaging.sent.map(m => [m.token, m.data.title, m.data.body]),
    [['T-amy', '✅ Oil change', 'Not done yet · Due Mon, Jul 6 at 3:50 PM']]);
});

test('removed members get nothing', async () => {
  const messaging = recorder();
  await sendDueAlerts({ db: fakeDb(calendar(), { bob: 'Bob' }), messaging, now, log });
  assert.equal(messaging.sent.length, 0);
});

test('a phone that switched owner follows its latest registration', async () => {
  const messaging = recorder();
  await sendDueAlerts({ db: fakeDb(calendar({ devices: {
    old: { ownerId: 'amy', token: 'T', lastSeen: 1 }, new: { ownerId: 'bob', token: 'T', lastSeen: 2 },
  } })), messaging, now, log });
  assert.equal(messaging.sent.length, 0);
});

test('temporary failures are retried; dead tokens are removed', async () => {
  const db = fakeDb(calendar()), ok = recorder();
  await sendDueAlerts({ db, messaging: recorder('messaging/internal-error'), now, log });
  await sendDueAlerts({ db, messaging: ok, now: now + 60000, log });
  assert.equal(ok.sent.length, 1);

  const db2 = fakeDb(calendar());
  await sendDueAlerts({ db: db2, messaging: recorder('messaging/registration-token-not-registered'), now, log });
  assert.equal(db2.value('devices/amyPhone/token'), null);
});

test('edits are picked up via rev; test pushes are sent once; old records are pruned', async () => {
  const c = calendar({ items: {}, sent: { [`${now - 2 * 86400000}_x`]: { amyPhone: 1 } } });
  c.devices.bobPhone.testRequestedAt = now - 1000;
  const db = fakeDb(c), messaging = recorder();
  await sendDueAlerts({ db, messaging, now, log });
  assert.deepEqual(messaging.sent.map(m => [m.token, m.data.tag]), [['T-bob', 'test']]);
  assert.deepEqual(db.value('sent'), {});
  await db.ref(ROOT).update({ items: calendar().items, rev: ++rev });
  await sendDueAlerts({ db, messaging, now, log });
  assert.deepEqual(messaging.sent.map(m => m.token), ['T-bob', 'T-amy']);
});
