// Finds alerts that are due and pushes each one to the devices of the item's
// owners. Kept apart from index.js so it can be tested without Firebase.

const core = require('./calendarCore');

const ROOT = 'mealPlanner/calendar';
// Look back a little so a late, failed or skipped run still delivers.
const LOOKBACK_MS = 10 * 60 * 1000;
const SENT_KEEP_MS = 24 * 60 * 60 * 1000;
const CACHE_MAX_MS = 60 * 60 * 1000;

// Errors meaning "this phone will never accept this token again".
const DEAD_TOKEN = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
]);

const read = async (db, path) => (await db.ref(`${ROOT}/${path}`).get()).val();

// Items are only re-downloaded when the app bumps `rev` (or hourly), since
// this runs every minute and re-reading everything would eat the free quota.
let cache = null;
async function loadItems(db, now) {
  const rev = await read(db, 'rev');
  if (!cache || cache.rev !== rev || now - cache.at > CACHE_MAX_MS) {
    cache = { rev, at: now, items: (await read(db, 'items')) || {} };
  }
  return cache.items;
}

function buildMessage({ id, item, date, followUp }, category, now) {
  const today = core.wallClock(now, item.timeZone || core.DEFAULT_TZ).date;
  const when = core.formatDate(date, today) +
    (item.allDay || !item.startTime ? '' : ` at ${core.formatTime(item.startTime)}`);
  const icon = (category && category.emoji) || (core.isTask(item) ? '✅' : '📅');
  return {
    title: `${icon} ${item.title || 'Untitled'}`,
    body: [followUp ? `Not done yet · Due ${when.replace("Today", "today")}` : when, item.location].filter(Boolean).join(' · '),
    tag: `${id}_${date}`,
    date,
    itemId: id,
  };
}

async function sendDueAlerts({ db, messaging, now = Date.now(), log = console }) {
  const [items, devices, categories, sent, members] = await Promise.all([
    loadItems(db, now), read(db, 'devices'), read(db, 'categories'), read(db, 'sent'),
    db.ref('members').get().then(s => s.val() || {}),
  ]);

  // One entry per push token. If a phone was registered twice (e.g. its storage
  // was cleared), only the most recent registration decides whose phone it is.
  const byToken = new Map();
  for (const [id, d] of Object.entries(devices || {})) {
    if (!d || !d.token) continue;
    const other = byToken.get(d.token);
    if (!other || (d.lastSeen || 0) > (other.lastSeen || 0)) byToken.set(d.token, { ...d, id });
  }
  // Removing someone from the household also stops their alerts.
  const phones = [...byToken.values()].filter(p => members[p.ownerId]);

  const push = async (device, data) => {
    try {
      // Data-only: sw.js always shows the notification itself. iOS cancels the
      // push subscription of apps that receive a push without showing one.
      await messaging.send({
        token: device.token,
        data,
        webpush: { headers: { Urgency: 'high', TTL: '3600' } },
      });
      return true;
    } catch (err) {
      if (DEAD_TOKEN.has(err.code)) {
        await db.ref(`${ROOT}/devices/${device.id}/token`).remove();
        log.warn('Removed expired push token', device.id);
        return true;               // nothing to retry
      }
      log.error('Push failed, will retry', device.id, err.code || err.message);
      return false;
    }
  };

  let count = 0;
  for (const alert of core.dueAlerts(items, now, LOOKBACK_MS)) {
    const owners = alert.item.owners || {};
    const data = buildMessage(alert, (categories || {})[alert.item.categoryId], now);
    await Promise.all(phones.filter(p => owners[p.ownerId]).map(async (phone) => {
      // Claim (alert, phone) first, so overlapping runs can't both send it.
      const claim = db.ref(`${ROOT}/sent/${alert.fireAt}_${alert.id}/${phone.id}`);
      const { committed } = await claim.transaction(cur => (cur === null ? now : undefined));
      if (!committed) return;
      if (await push(phone, data)) count++;
      else await claim.remove();
    }));
  }

  // "Send test" button in the app.
  await Promise.all(phones.filter(p => p.testRequestedAt).map(async (phone) => {
    await db.ref(`${ROOT}/devices/${phone.id}/testRequestedAt`).remove();
    if (now - phone.testRequestedAt > LOOKBACK_MS) return;
    if (await push(phone, {
      title: '✅ Notifications are working',
      body: 'This device will get your calendar alerts.',
      tag: 'test',
    })) count++;
  }));

  const old = Object.keys(sent || {}).filter(k => Number(k.split('_')[0]) < now - SENT_KEEP_MS);
  if (old.length) {
    await db.ref(`${ROOT}/sent`).update(Object.fromEntries(old.map(k => [k, null])));
  }
  return count;
}

module.exports = { sendDueAlerts, ROOT };
