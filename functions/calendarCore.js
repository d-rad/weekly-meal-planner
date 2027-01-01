// ── Calendar core ────────────────────────────────────────────────────────────
// Recurrence + alert maths, shared by BOTH the web app (loaded with a <script>
// tag as window.CalendarCore) and the Cloud Function (require()), so what the
// calendar shows and what gets pushed can never disagree.
//
// Dates are 'YYYY-MM-DD' strings and times are 'HH:MM' wall-clock strings in the
// item's own timeZone. That keeps "every day at 8am" at 8am across DST changes.

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CalendarCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const DAY_MS = 86400000;
  const DEFAULT_TZ = 'America/Chicago';
  // All-day items have no start time, so their alerts count back from 9 AM.
  const ALL_DAY_ALERT_TIME = '09:00';
  // Hourly follow-ups pause overnight (from 10 PM until 7 AM).
  const QUIET_FROM = '22:00', QUIET_UNTIL = '07:00';

  // ── Date helpers ("day number" = whole days since 1970-01-01) ──────────────
  const pad = (n) => String(n).padStart(2, '0');
  const ymd = (y, m, d) => `${y}-${pad(m + 1)}-${pad(d)}`;          // m is 0-based
  const toDay = (s) => Date.parse(s + 'T00:00:00Z') / DAY_MS;
  const fromDay = (n) => new Date(n * DAY_MS).toISOString().slice(0, 10);
  const addDays = (s, n) => fromDay(toDay(s) + n);
  const weekday = (s) => new Date(toDay(s) * DAY_MS).getUTCDay();   // 0 = Sunday
  const daysInMonth = (y, m) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const parts = (s) => {
    const [y, m, d] = s.split('-').map(Number);
    return { y, m: m - 1, d };
  };

  // Which "nth weekday" a date is. A 5th weekday is treated as "last" (-1),
  // because most months don't have a 5th one.
  const nthOfMonth = (s) => {
    const n = Math.ceil(parts(s).d / 7);
    return n === 5 ? -1 : n;
  };

  const nthWeekdayDate = (y, m, wd, nth) => {
    if (nth === -1) {
      const last = daysInMonth(y, m);
      const lastWd = weekday(ymd(y, m, last));
      return ymd(y, m, last - ((lastWd - wd + 7) % 7));
    }
    const firstWd = weekday(ymd(y, m, 1));
    return ymd(y, m, 1 + ((wd - firstWd + 7) % 7) + (nth - 1) * 7);
  };

  // ── Recurrence ─────────────────────────────────────────────────────────────
  // recurrence: { freq: 'daily'|'weekly'|'monthly'|'yearly', interval,
  //               byDay: [0-6] (weekly), monthlyMode: 'date'|'weekday',
  //               until: 'YYYY-MM-DD', count }

  // Every start date in order, ignoring until/count/exceptions.
  function* rawDates(item) {
    const start = item.startDate;
    const r = item.recurrence;
    if (!r || !r.freq) { yield start; return; }
    const step = Math.max(1, Number(r.interval) || 1);
    const { y, m, d } = parts(start);

    if (r.freq === 'daily') {
      for (let n = toDay(start); ; n += step) yield fromDay(n);
    } else if (r.freq === 'weekly') {
      const chosen = Object.values(r.byDay || {}).map(Number).filter(n => n >= 0 && n <= 6);
      const days = (chosen.length ? chosen : [weekday(start)]).sort((a, b) => a - b);
      const first = toDay(start);
      for (let w = first - weekday(start); ; w += 7 * step) {
        for (const wd of days) if (w + wd >= first) yield fromDay(w + wd);
      }
    } else if (r.freq === 'monthly') {
      for (let i = m; ; i += step) {
        const yy = y + Math.floor(i / 12), mm = i % 12;
        // The 31st falls back to the last day in shorter months.
        yield r.monthlyMode === 'weekday'
          ? nthWeekdayDate(yy, mm, weekday(start), nthOfMonth(start))
          : ymd(yy, mm, Math.min(d, daysInMonth(yy, mm)));
      }
    } else if (r.freq === 'yearly') {
      for (let yy = y; ; yy += step) yield ymd(yy, m, Math.min(d, daysInMonth(yy, m)));
    } else {
      yield start;
    }
  }

  const spanDays = (item) =>
    item.endDate && item.endDate > item.startDate ? toDay(item.endDate) - toDay(item.startDate) : 0;

  // Occurrences overlapping [from, to] (inclusive dates) → [{ date, endDate }]
  function occurrencesBetween(item, from, to) {
    const out = [];
    if (!item || !/^\d{4}-\d{2}-\d{2}$/.test(item.startDate || '') || isNaN(toDay(item.startDate))) return out;
    const span = spanDays(item);
    const r = item.recurrence || {};
    const skip = item.exceptions || {};
    let seen = 0;
    for (const date of rawDates(item)) {
      if (date > to || (r.until && date > r.until)) break;
      if (r.count && ++seen > r.count) break;
      if (skip[date]) continue;
      const endDate = span ? addDays(date, span) : date;
      if (endDate >= from) out.push({ date, endDate });
    }
    return out;
  }

  // 'reminder' is what tasks were called before; older items still have it.
  const isTask = (item) => item.type === 'task' || item.type === 'reminder';

  // The newest date of an item on or before `date`, including removed ones.
  const latestDate = (item, date) => {
    const last = occurrencesBetween({ ...item, exceptions: null, endDate: null }, '0000-01-01', date).pop();
    return last ? last.date : null;
  };

  // ── Time zones ─────────────────────────────────────────────────────────────
  function wallClock(ms, timeZone) {
    const p = {};
    new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit',
    }).formatToParts(new Date(ms)).forEach(x => { p[x.type] = x.value; });
    return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
  }

  function zonedToUtc(date, time, timeZone) {
    const target = Date.parse(`${date}T${time}:00Z`);
    const offsetAt = (ms) => {
      const w = wallClock(ms, timeZone);
      return Date.parse(`${w.date}T${w.time}:00Z`) - Math.floor(ms / 60000) * 60000;
    };
    const guess = target - offsetAt(target);
    return target - offsetAt(guess);
  }

  // ── Alerts ─────────────────────────────────────────────────────────────────
  // Alerts whose time falls in (now - lookback, now]. item.alerts holds
  // "minutes before start" values.
  function dueAlerts(items, now, lookbackMs) {
    return Object.entries(items || {}).flatMap(([id, item]) => {
      // One malformed record must not block everyone else's alerts.
      try { return itemAlerts(id, item, now, lookbackMs); } catch (e) { return []; }
    });
  }

  function itemAlerts(id, item, now, lookbackMs) {
    const due = [];
    const alerts = Object.values((item && item.alerts) || {}).map(Number).filter(Number.isFinite);
    const nag = isTask(item) ? item.nag : null;
    if (!alerts.length && !nag) return due;
    const tz = item.timeZone || DEFAULT_TZ;
    const time = item.allDay ? ALL_DAY_ALERT_TIME : (item.startTime || ALL_DAY_ALERT_TIME);
    const from = addDays(wallClock(now - lookbackMs, tz).date, -1);
    const to = addDays(wallClock(now + Math.max(0, ...alerts) * 60000, tz).date, 1);
    for (const occ of occurrencesBetween(item, from, to)) {
      if (item.done && item.done[occ.date]) continue;
      const startsAt = zonedToUtc(occ.date, time, tz);
      for (const minutes of alerts) {
        const fireAt = startsAt - minutes * 60000;
        if (fireAt > now - lookbackMs && fireAt <= now) due.push({ id, item, date: occ.date, fireAt });
      }
    }
    if (nag) {
      // An "at due time" alert and the first follow-up are the same push.
      const taken = new Set(due.map(d => d.fireAt));
      due.push(...followUps(id, item, time, tz, now, lookbackMs).filter(d => !taken.has(d.fireAt)));
    }
    return due;
  }

  // Follow-ups for an unfinished task: item.nag = 'hourly' | 'daily' | 'weekly',
  // counted from when it was due. In a repeating task only the newest due date
  // is followed up, so missed ones don't pile up into several pushes at once.
  function followUps(id, item, time, tz, now, lookbackMs) {
    const today = wallClock(now, tz).date;
    let date = latestDate(item, today);
    if (date && zonedToUtc(date, time, tz) > now) date = latestDate(item, addDays(date, -1));
    if (!date || (item.done && item.done[date]) || (item.exceptions && item.exceptions[date])) return [];

    const startsAt = zonedToUtc(date, time, tz);
    const times = [];
    if (item.nag === 'hourly') {
      const at = startsAt + Math.floor((now - startsAt) / 3600000) * 3600000;
      const clock = wallClock(at, tz).time;
      if (at === startsAt || (clock >= QUIET_UNTIL && clock < QUIET_FROM)) times.push(at);
    } else if (item.nag === 'daily' || item.nag === 'weekly') {
      const step = item.nag === 'daily' ? 1 : 7;
      // Yesterday too, in case the look-back window spans midnight.
      for (const day of [addDays(today, -1), today]) {
        const n = toDay(day) - toDay(date);
        if (n >= 0 && n % step === 0) times.push(zonedToUtc(day, time, tz));
      }
    }
    return times.filter(at => at > now - lookbackMs && at <= now)
      .map(fireAt => ({ id, item, date, fireAt, followUp: fireAt > startsAt }));
  }

  // ── Labels ─────────────────────────────────────────────────────────────────
  const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
    'August', 'September', 'October', 'November', 'December'];

  const formatTime = (t) => {
    const [h, m] = t.split(':').map(Number);
    return `${h % 12 || 12}:${pad(m)} ${h < 12 ? 'AM' : 'PM'}`;
  };

  const formatDate = (s, today) => {
    if (today && s === today) return 'Today';
    if (today && s === addDays(today, 1)) return 'Tomorrow';
    const p = parts(s);
    const year = today && parts(today).y !== p.y ? `, ${p.y}` : '';
    return `${WEEKDAYS[weekday(s)]}, ${MONTHS[p.m].slice(0, 3)} ${p.d}${year}`;
  };

  const NTH = { 1: 'first', 2: 'second', 3: 'third', 4: 'fourth', '-1': 'last' };
  const describeMonthlyWeekday = (s) => `${NTH[nthOfMonth(s)]} ${WEEKDAYS[weekday(s)]}`;

  function describeRecurrence(item) {
    const r = item.recurrence;
    if (!r || !r.freq) return '';
    const n = Math.max(1, Number(r.interval) || 1);
    const unit = { daily: 'day', weekly: 'week', monthly: 'month', yearly: 'year' }[r.freq];
    let s = n === 1 ? `Every ${unit}` : `Every ${n} ${unit}s`;
    const days = Object.values(r.byDay || {}).map(Number).sort((a, b) => a - b);
    if (r.freq === 'weekly' && days.length) s += ` on ${days.map(d => WEEKDAYS[d]).join(', ')}`;
    if (r.freq === 'monthly') {
      s += r.monthlyMode === 'weekday'
        ? ` on the ${describeMonthlyWeekday(item.startDate)}`
        : ` on day ${parts(item.startDate).d}`;
    }
    if (r.until) s += `, until ${formatDate(r.until)}, ${parts(r.until).y}`;
    if (r.count) s += `, ${r.count} times`;
    return s;
  }

  return {
    DEFAULT_TZ, isTask, latestDate, WEEKDAYS, MONTHS, ymd, parts, addDays, weekday, daysInMonth, spanDays,
    occurrencesBetween, wallClock, zonedToUtc, dueAlerts,
    formatTime, formatDate, describeMonthlyWeekday, describeRecurrence,
  };
});
