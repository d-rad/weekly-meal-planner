// ── CalendarTab ──────────────────────────────────────────────────────────────
// Events, tasks and recurring schedules, stored in Firebase under
//   mealPlanner/calendar/items/{id} = {
//     type: 'event' | 'task' (older items: 'reminder'), title, notes, location, categoryId,
//     owners: { ownerId: true }, allDay, startDate, startTime, endDate, endTime,
//     timeZone, recurrence, alerts: [minutes before],
//     nag: 'hourly' | 'daily' | 'weekly'   (tasks: keep alerting until done)
//     exceptions: { date: true }   (occurrences removed from a series)
//     done: { date: true }         (completed tasks, per occurrence)
//   }
// Recurrence maths lives in functions/calendarCore.js; device identity and push
// registration in notifications.js.

const DEFAULT_CATEGORIES = {
  birthday:    { name: 'Birthday',    emoji: '🎂', color: '#ec4899' },
  anniversary: { name: 'Anniversary', emoji: '💍', color: '#8b5cf6' },
  work:        { name: 'Work',        emoji: '💼', color: '#64748b' },
  home:        { name: 'Home',        emoji: '🏠', color: '#10b981' },
  car:         { name: 'Car',         emoji: '🚗', color: '#f59e0b' },
};
// Bump when adding defaults above: missing ones are then added once to the
// existing list, without bringing back any that were deleted since.
const CATEGORY_DEFAULTS_VERSION = 2;
const NO_CATEGORY = { name: 'Uncategorized', emoji: '', color: '#94a3b8' };

const TIMED_ALERTS = [
  [0, 'At start'], [5, '5 min'], [10, '10 min'], [30, '30 min'], [60, '1 hour'],
  [120, '2 hours'], [1440, '1 day'], [2880, '2 days'], [10080, '1 week'],
];
const ALL_DAY_ALERTS = [
  [0, 'Same day'], [1440, '1 day before'], [2880, '2 days before'], [10080, '1 week before'],
];
const NAG_OPTIONS = [['', 'Off'], ['hourly', 'Every hour'], ['daily', 'Every day'], ['weekly', 'Every week']];
const DOUBLE_TAP_MS = 400;
const AGENDA_DAYS = 60;
const OVERDUE_DAYS = 14;

const deviceTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || CalendarCore.DEFAULT_TZ;
const calendarToday = () => CalendarCore.wallClock(Date.now(), deviceTimeZone()).date;

// Every item write also bumps `rev`, which tells the Cloud Function to re-read.
const writeCalendar = (updates) => firebase.database().ref(CALENDAR_ROOT)
  .update({ ...updates, rev: firebase.database.ServerValue.TIMESTAMP })
  .catch(err => { window.alert(`Couldn't save: ${err.message}`); throw err; });

const isRecurring = (item) => !!(item.recurrence && item.recurrence.freq);
const categoryOf = (item, categories) => categories[item.categoryId] || NO_CATEGORY;

const addDefaultCategories = async () => {
  const versionRef = calendarRef('categoryDefaultsVersion');
  if ((await versionRef.once('value')).val() >= CATEGORY_DEFAULTS_VERSION) return;
  await Promise.all(Object.entries(DEFAULT_CATEGORIES).map(([id, c]) =>
    calendarRef(`categories/${id}`).transaction(cur => (cur === null ? c : undefined))));
  await versionRef.set(CATEGORY_DEFAULTS_VERSION);
};

// Firebase returns entries in key order, which puts newly added ones first.
const sortByName = (entries) => Object.fromEntries(Object.entries(entries)
  .sort(([, a], [, b]) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true })));

function useCalendarData() {
  const [items, setItems] = React.useState(null);
  const [categories, setCategories] = React.useState({});
  const [error, setError] = React.useState('');
  React.useEffect(() => {
    const fail = (e) => setError(e.message);
    const itemsRef = calendarRef('items');
    const catsRef = calendarRef('categories');
    const onItems = itemsRef.on('value', s => setItems(s.val() || {}), fail);
    const onCats = catsRef.on('value', s => setCategories(sortByName(s.val() || {})), fail);
    addDefaultCategories().catch(err => console.error('Could not add default categories', err));
    return () => { itemsRef.off('value', onItems); catsRef.off('value', onCats); };
  }, []);
  return { items, categories, error };
}

// [{ id, item, date, endDate }] overlapping the range, in display order
const expandItems = (items, from, to) => {
  const out = [];
  Object.entries(items).forEach(([id, item]) => {
    CalendarCore.occurrencesBetween(item, from, to).forEach(occ => out.push({ id, item, ...occ }));
  });
  const key = (o) => `${o.date} ${o.item.allDay ? '' : o.item.startTime || ''} ${o.item.title}`;
  return out.sort((a, b) => key(a).localeCompare(key(b)));
};

const timeLabel = ({ item, date, endDate }, day) => {
  const f = CalendarCore.formatTime;
  if (item.allDay || !item.startTime) return 'All day';
  if (CalendarCore.isTask(item)) return f(item.startTime);
  if (date === endDate) return item.endTime && item.endTime !== item.startTime
    ? `${f(item.startTime)} – ${f(item.endTime)}` : f(item.startTime);
  if (day === date) return `From ${f(item.startTime)}`;
  if (day === endDate) return `Until ${f(item.endTime)}`;
  return 'All day';
};

// ── Main tab ─────────────────────────────────────────────────────────────────
function CalendarTab({ focus }) {
  const core = CalendarCore;
  const { items, categories, error } = useCalendarData();
  const { owners: ownerData, error: ownerError } = useOwners();
  const me = memberId();
  const owners = ownerData || {};

  const [today, setToday] = React.useState(calendarToday);
  const [selected, setSelected] = React.useState(calendarToday);
  const [month, setMonth] = React.useState(() => calendarToday().slice(0, 7));
  const [view, setView] = React.useState('month');
  const [ownerFilter, setOwnerFilter] = React.useState('');
  const [categoryFilter, setCategoryFilter] = React.useState('');
  const [agendaDays, setAgendaDays] = React.useState(AGENDA_DAYS);
  const [detail, setDetail] = React.useState(null);        // { id, date }
  const [editing, setEditing] = React.useState(null);      // { id?, item, only? }
  const [managing, setManaging] = React.useState(false);

  // An installed app can stay open for days, so re-check the date on return.
  React.useEffect(() => {
    const refresh = () => setToday(calendarToday());
    document.addEventListener('visibilitychange', refresh);
    const timer = setInterval(refresh, 60000);
    return () => { document.removeEventListener('visibilitychange', refresh); clearInterval(timer); };
  }, []);

  const goTo = (date) => { setSelected(date); setMonth(date.slice(0, 7)); };
  React.useEffect(() => {
    if (focus && /^\d{4}-\d{2}-\d{2}$/.test(focus.date)) { goTo(focus.date); setView('month'); }
  }, [focus]);

  const visible = React.useMemo(() => Object.fromEntries(Object.entries(items || {}).filter(([, item]) =>
    (!ownerFilter || (item.owners && item.owners[ownerFilter])) &&
    (!categoryFilter || item.categoryId === categoryFilter))), [items, ownerFilter, categoryFilter]);

  const firstOfMonth = `${month}-01`;
  const gridStart = core.addDays(firstOfMonth, -core.weekday(firstOfMonth));
  const { y, m } = core.parts(firstOfMonth);
  const weeks = Math.ceil((core.weekday(firstOfMonth) + core.daysInMonth(y, m)) / 7);
  const gridDays = Array.from({ length: weeks * 7 }, (_, i) => core.addDays(gridStart, i));

  const monthOccurrences = React.useMemo(
    () => expandItems(visible, gridStart, gridDays[gridDays.length - 1]), [visible, month]);
  const onDay = (day) => monthOccurrences.filter(o => o.date <= day && o.endDate >= day);

  const shiftMonth = (delta) => {
    const next = new Date(Date.UTC(y, m + delta, 1)).toISOString().slice(0, 7);
    setMonth(next);
    setSelected(today.startsWith(next) ? today : `${next}-01`);
  };

  const newItem = (startDate) => setEditing({ item: {
    type: 'event', title: '', startDate, startTime: '09:00', endTime: '10:00',
    owners: owners[me] ? { [me]: true } : {}, alerts: [30], timeZone: deviceTimeZone(),
  } });

  // A repeating item first needs to know: just this one, or the series?
  const quickEdit = ({ id, item, date }) => {
    if (!isRecurring(item)) { setDetail(null); setEditing({ id, item, only: null }); }
    else setDetail({ id, date, chooseEdit: true });
  };

  // Double-click/double-tap on a day: edit the item under the pointer, or add a
  // new one. Timed by hand because iPhones don't reliably send dblclick events.
  const lastTap = React.useRef({ day: '', at: 0 });
  const tapDay = (day, event) => {
    setSelected(day);
    const now = Date.now();
    const isDouble = lastTap.current.day === day && now - lastTap.current.at < DOUBLE_TAP_MS;
    lastTap.current = isDouble ? { day: '', at: 0 } : { day, at: now };
    // detail === 0 is a keyboard press, which should never count as a double-click
    if (!isDouble || event.detail === 0) return;
    const mark = event.target.closest('.cal-mark');
    const occ = mark && onDay(day).find(o => `${o.id}-${o.date}` === mark.dataset.occ);
    if (occ) quickEdit(occ); else newItem(day);
  };

  const toggleDone = ({ id, item, date }) =>
    writeCalendar({ [`items/${id}/done/${date}`]: item.done && item.done[date] ? null : true });

  if (error || ownerError) {
    return <div className="cal-page"><CalendarStyles />
      <p className="cal-error">Couldn't load the calendar: {error || ownerError}</p></div>;
  }
  if (!items || !ownerData) {
    return <div className="cal-page"><CalendarStyles /><p className="cal-empty">Loading calendar…</p></div>;
  }

  const row = (occ, day) => (
    <OccurrenceRow key={`${occ.id}-${occ.date}`} occ={occ} day={day} owners={owners} categories={categories}
      onOpen={() => setDetail({ id: occ.id, date: occ.date })} onToggle={() => toggleDone(occ)} />
  );

  const renderAgenda = () => {
    // Recent unfinished tasks, plus each task's newest past due date however old
    // it is, so anything still sending follow-ups can always be found here.
    const yesterday = core.addDays(today, -1), recent = core.addDays(today, -OVERDUE_DAYS);
    const tasks = Object.fromEntries(Object.entries(visible).filter(([, item]) => core.isTask(item)));
    const older = Object.entries(tasks).map(([id, item]) => ({ id, item, date: core.latestDate(item, yesterday) }))
      .filter(o => o.date && o.date < recent && !(o.item.exceptions && o.item.exceptions[o.date]))
      .map(o => ({ ...o, endDate: o.date })).sort((a, b) => a.date.localeCompare(b.date));
    const overdue = [...older, ...expandItems(tasks, recent, yesterday)]
      .filter(o => !(o.item.done && o.item.done[o.date]));
    const groups = new Map();
    expandItems(visible, today, core.addDays(today, agendaDays)).forEach(o => {
      const day = o.date < today ? today : o.date;
      groups.set(day, [...(groups.get(day) || []), o]);
    });
    return (
      <div className="cal-panel">
        {overdue.length > 0 && (
          <section>
            <h3 className="late">Overdue</h3>
            {overdue.map(o => (
              <div key={`${o.id}-${o.date}`}>
                <div className="cal-sub">{core.formatDate(o.date, today)}</div>
                {row(o, o.date)}
              </div>
            ))}
          </section>
        )}
        {[...groups.keys()].sort().map(day => (
          <section key={day}><h3>{core.formatDate(day, today)}</h3>{groups.get(day).map(o => row(o, day))}</section>
        ))}
        {!groups.size && !overdue.length && <p className="cal-empty">Nothing in the next {agendaDays} days.</p>}
        <button className="cal-btn wide" onClick={() => setAgendaDays(agendaDays + AGENDA_DAYS)}>Show more</button>
      </div>
    );
  };

  const dayItems = onDay(selected);
  const opened = detail && items[detail.id];

  return (
    <div className="cal-page">
      <CalendarStyles />

      <header className="cal-toolbar">
        <div className="cal-segment">
          <button aria-pressed={view === 'month'} onClick={() => setView('month')}>Month</button>
          <button aria-pressed={view === 'agenda'} onClick={() => setView('agenda')}>Agenda</button>
        </div>
        <span className="cal-spacer" />
        <button className="cal-btn icon" onClick={openDeviceSetup} aria-label="Account and notifications"
          title="Account and notifications">
          {owners[me] ? <OwnerBadge owner={owners[me]} /> : '🔔'}
        </button>
        <button className="cal-btn icon" onClick={() => setManaging(true)} aria-label="Manage people and categories"
          title="Manage people and categories">⚙️</button>
        <button className="cal-btn primary" onClick={() => newItem(view === 'month' ? selected : today)}>+ New</button>
      </header>

      <div className="cal-filters">
        <button className="cal-chip" aria-pressed={!ownerFilter} onClick={() => setOwnerFilter('')}>Everyone</button>
        {Object.entries(owners).map(([id, o]) => (
          <button key={id} className="cal-chip" aria-pressed={ownerFilter === id}
            onClick={() => setOwnerFilter(ownerFilter === id ? '' : id)}>
            <OwnerBadge owner={o} small /> {o.name}
          </button>
        ))}
        <select className="cal-chip" aria-label="Filter by category" value={categoryFilter}
          onChange={e => setCategoryFilter(e.target.value)}>
          <option value="">All categories</option>
          {Object.entries(categories).map(([id, c]) => <option key={id} value={id}>{c.emoji} {c.name}</option>)}
        </select>
      </div>

      {view === 'agenda' ? renderAgenda() : (
        <div className="cal-month-layout">
          <div className="cal-panel">
            <div className="cal-month-head">
              <button className="cal-btn icon" onClick={() => shiftMonth(-1)} aria-label="Previous month">‹</button>
              <h2>{core.MONTHS[m]} {y}</h2>
              <button className="cal-btn icon" onClick={() => shiftMonth(1)} aria-label="Next month">›</button>
              <button className="cal-btn" onClick={() => goTo(today)}>Today</button>
            </div>
            <div className="cal-grid">
              {core.WEEKDAYS.map(d => <div key={d} className="cal-dow">{d}</div>)}
              {gridDays.map(day => {
                const list = onDay(day);
                const cls = ['cal-day', !day.startsWith(month) && 'other', day === today && 'today',
                  day === selected && 'selected'].filter(Boolean).join(' ');
                return (
                  <button key={day} className={cls} onClick={e => tapDay(day, e)} aria-pressed={day === selected}
                    aria-label={`${core.formatDate(day)}, ${list.length} item${list.length === 1 ? '' : 's'}`}>
                    <span className="cal-num">{core.parts(day).d}</span>
                    <span className="cal-marks">
                      {list.slice(0, 3).map(o => {
                        const done = o.item.done && o.item.done[o.date];
                        return (
                          <span key={`${o.id}-${o.date}`} data-occ={`${o.id}-${o.date}`} title={o.item.title} className={`cal-mark${done ? ' done' : ''}`}
                            style={{ '--c': categoryOf(o.item, categories).color }}><i>{o.item.title}</i></span>
                        );
                      })}
                      {list.length > 3 && <span className="cal-more">+{list.length - 3}</span>}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
          <div className="cal-panel">
            <h3>{core.formatDate(selected, today)}</h3>
            {dayItems.length ? dayItems.map(o => row(o, selected)) : <p className="cal-empty">Nothing scheduled.</p>}
          </div>
        </div>
      )}

      {opened && !editing && detail.chooseEdit && (
        <CalSheet label="Edit repeating item" onClose={() => setDetail(null)}>
          <h2>Edit “{opened.title}”</h2>
          <div className="cal-stack">
            <button className="cal-btn" onClick={() => setEditing({ id: detail.id, item: opened, only: detail.date })}>Only {core.formatDate(detail.date, today)}</button>
            <button className="cal-btn" onClick={() => setEditing({ id: detail.id, item: opened, only: null })}>The whole series</button>
            <button className="cal-btn" onClick={() => setDetail(null)}>Cancel</button>
          </div>
        </CalSheet>
      )}
      {opened && !editing && !detail.chooseEdit && (
        <ItemDetail id={detail.id} item={opened} date={detail.date} owners={owners} categories={categories} today={today}
          onClose={() => setDetail(null)}
          onDoubleTap={() => quickEdit({ id: detail.id, item: opened, date: detail.date })}
          onToggle={() => toggleDone({ id: detail.id, item: opened, date: detail.date })}
          onEdit={(only) => setEditing({ id: detail.id, item: opened, only: only ? detail.date : null })} />
      )}
      {editing && (
        <ItemEditor {...editing} latest={editing.id && items[editing.id]} owners={owners} categories={categories}
          onClose={() => { setEditing(null); if (detail && detail.chooseEdit) setDetail(null); }}
          onSaved={(date) => { setEditing(null); setDetail(null); if (date) goTo(date); }} />
      )}
      {managing && (
        <ManageCalendar items={items} owners={owners} categories={categories} onClose={() => setManaging(false)} />
      )}
    </div>
  );
}

function OccurrenceRow({ occ, day, owners, categories, onOpen, onToggle }) {
  const { item, date } = occ;
  const done = !!(item.done && item.done[date]);
  const cat = categoryOf(item, categories);
  return (
    <div className={`cal-item${done ? ' done' : ''}`} style={{ borderLeftColor: cat.color }}>
      {CalendarCore.isTask(item) && (
        <label className="cal-check"><input type="checkbox" checked={done} onChange={onToggle}
          aria-label={`Mark ${item.title} done`} /></label>
      )}
      <button className="cal-item-main" onClick={onOpen}>
        <b>{cat.emoji} {item.title}</b>
        <small>{timeLabel(occ, day)}{isRecurring(item) ? ' · 🔁' : ''}{item.location ? ` · ${item.location}` : ''}</small>
      </button>
      <span className="cal-badges">
        {Object.keys(item.owners || {}).map(id => <OwnerBadge key={id} owner={owners[id]} />)}
      </span>
    </div>
  );
}

// ── Details + delete ─────────────────────────────────────────────────────────
function ItemDetail({ id, item, date, owners, categories, today, onClose, onDoubleTap, onToggle, onEdit }) {
  const core = CalendarCore;
  const [deleting, setDeleting] = React.useState(false);
  const recurring = isRecurring(item);
  const endDate = core.addDays(date, core.spanDays(item));
  const cat = categoryOf(item, categories);
  const done = !!(item.done && item.done[date]);
  const options = item.allDay ? ALL_DAY_ALERTS : TIMED_ALERTS;
  const alerts = Object.values(item.alerts || {}).map(v => v === 0 && !item.allDay && core.isTask(item) ? 'When due' : (options.find(o => o[0] === v) || [v, `${v} min`])[1]);

  const when = date === endDate
    ? `${core.formatDate(date, today)}, ${timeLabel({ item, date, endDate }, date)}`
    : `${core.formatDate(date, today)}${item.allDay ? '' : ` ${core.formatTime(item.startTime)}`} – ` +
      `${core.formatDate(endDate, today)}${item.allDay ? '' : ` ${core.formatTime(item.endTime)}`}`;

  const remove = (updates) => writeCalendar(updates).then(onClose, () => {});
  const removeOne = () => remove({ [`items/${id}/exceptions/${date}`]: true });
  const removeAll = () => remove({ [`items/${id}`]: null });
  const removeFollowing = () => date <= item.startDate ? removeAll() : remove({
    [`items/${id}/recurrence/until`]: core.addDays(date, -1),
    [`items/${id}/recurrence/count`]: null,
  });

  return (
    <CalSheet label={item.title} onClose={onClose} onDoubleTap={onDoubleTap}>
      <h2>{cat.emoji} {item.title}</h2>
      <p>{when}</p>
      {item.timeZone && item.timeZone !== deviceTimeZone() && !item.allDay &&
        <p className="cal-hint">Times are in {item.timeZone.replace(/_/g, ' ')}.</p>}
      {recurring && <p>🔁 {core.describeRecurrence(item)}</p>}
      {item.location && <p>📍 {item.location}</p>}
      <p>🔔 {alerts.length ? alerts.join(', ') : 'No alerts'}</p>
      {core.isTask(item) && item.nag &&
        <p>⏳ Follows up {(NAG_OPTIONS.find(o => o[0] === item.nag) || ['', item.nag])[1].toLowerCase()} until it's done</p>}
      <p>🏷️ {cat.name}</p>
      <div className="cal-people">
        {Object.keys(item.owners || {}).filter(o => owners[o]).map(o => (
          <span key={o} className="cal-tag"><OwnerBadge owner={owners[o]} small /> {owners[o].name}</span>
        ))}
      </div>
      {item.notes && <p className="cal-notes">{item.notes}</p>}

      {deleting ? (
        <div className="cal-stack">
          <b>Delete “{item.title}”?</b>
          {recurring && <button className="cal-btn danger" onClick={removeOne}>Only this one</button>}
          {recurring && <button className="cal-btn danger" onClick={removeFollowing}>This and all following</button>}
          <button className="cal-btn danger" onClick={removeAll}>{recurring ? 'The whole series' : 'Delete'}</button>
          <button className="cal-btn" onClick={() => setDeleting(false)}>Cancel</button>
        </div>
      ) : (
        <div className="cal-stack">
          {core.isTask(item) &&
            <button className="cal-btn primary" onClick={onToggle}>{done ? 'Mark not done' : '✓ Mark done'}</button>}
          {recurring && <button className="cal-btn" onClick={() => onEdit(true)}>Edit only this one</button>}
          <button className="cal-btn" onClick={() => onEdit(false)}>{recurring ? 'Edit the whole series' : 'Edit'}</button>
          <button className="cal-btn danger" onClick={() => setDeleting(true)}>Delete…</button>
          <button className="cal-btn" onClick={onClose}>Close</button>
        </div>
      )}
    </CalSheet>
  );
}

// ── Create / edit form ───────────────────────────────────────────────────────
// `only` = a date when editing a single occurrence of a series: saving removes
// that date from the series and stores a standalone copy.
function ItemEditor({ id, item, only, latest, owners, categories, onClose, onSaved }) {
  const core = CalendarCore;
  const [f, setF] = React.useState(() => {
    const startDate = only || item.startDate;
    const r = (!only && item.recurrence) || {};
    return {
      type: core.isTask(item) ? 'task' : 'event',
      nag: item.nag || '',
      title: item.title || '',
      allDay: !!item.allDay,
      startDate,
      startTime: item.startTime || '09:00',
      endDate: core.addDays(startDate, core.spanDays(item)),
      endTime: item.endTime || item.startTime || '10:00',
      owners: { ...(item.owners || {}) },
      categoryId: item.categoryId || '',
      location: item.location || '',
      notes: item.notes || '',
      alerts: Object.values(item.alerts || {}),
      freq: r.freq || '',
      interval: String(r.interval || 1),
      byDay: Object.values(r.byDay || {}),
      monthlyMode: r.monthlyMode || 'date',
      ends: r.until ? 'until' : r.count ? 'count' : 'never',
      until: r.until || core.addDays(startDate, 90),
      count: String(r.count || 10),
    };
  });
  const [error, setError] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  const [addingCategory, setAddingCategory] = React.useState(false);
  const set = (patch) => setF(prev => ({ ...prev, ...patch }));

  const setType = (type) => set({ type, ...(id ? {} : { alerts: type === 'task' || f.allDay ? [0] : [30] }) });
  const setAllDay = (allDay) => set({ allDay, alerts: allDay || f.type === 'task' ? [0] : [30] });

  // Moving the start keeps the length, like most calendar apps.
  const setStartDate = (startDate) => {
    if (!startDate) return;
    const moved = core.spanDays(f);
    const oldWd = core.weekday(f.startDate);
    set({
      startDate,
      endDate: core.addDays(startDate, moved),
      byDay: [...new Set([...f.byDay.filter(d => d !== oldWd), core.weekday(startDate)])],
    });
  };
  const setStartTime = (startTime) => {
    if (!startTime) return;
    const mins = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
    const patch = { startTime };
    if (f.startDate === f.endDate) {
      const end = Math.min(mins(startTime) + Math.max(0, mins(f.endTime) - mins(f.startTime)), 23 * 60 + 59);
      patch.endTime = `${String(Math.floor(end / 60)).padStart(2, '0')}:${String(end % 60).padStart(2, '0')}`;
    }
    set(patch);
  };

  const toggleOwner = (oid) => {
    const next = { ...f.owners };
    if (next[oid]) delete next[oid]; else next[oid] = true;
    set({ owners: next });
  };
  const everyone = Object.keys(owners).length > 0 && Object.keys(owners).every(o => f.owners[o]);
  const startWd = core.weekday(f.startDate);
  const toggle = (list, v) => (list.includes(v) ? list.filter(x => x !== v) : [...list, v]).sort((a, b) => a - b);

  const save = async (e) => {
    e.preventDefault();
    const isEvent = f.type === 'event';
    const tagged = Object.fromEntries(Object.keys(f.owners).filter(o => owners[o]).map(o => [o, true]));
    const interval = Number(f.interval), count = Number(f.count);
    if (!f.title.trim()) return setError('Give it a title.');
    if (!Object.keys(tagged).length) return setError('Tag at least one owner.');
    if (isEvent && (f.endDate < f.startDate ||
        (!f.allDay && f.endDate === f.startDate && f.endTime < f.startTime))) {
      return setError('The end is before the start.');
    }
    if (f.freq && !(Number.isInteger(interval) && interval >= 1)) return setError('Repeat interval must be 1 or more.');
    if (f.freq && f.ends === 'until' && (!f.until || f.until < f.startDate)) return setError('The repeat ends before it starts.');
    if (f.freq && f.ends === 'count' && !(Number.isInteger(count) && count >= 1)) return setError('Number of times must be 1 or more.');

    const recurrence = f.freq ? {
      freq: f.freq,
      interval,
      byDay: f.freq === 'weekly' ? toggle(f.byDay.filter(d => d !== startWd), startWd) : null,
      monthlyMode: f.freq === 'monthly' ? f.monthlyMode : null,
      until: f.ends === 'until' ? f.until : null,
      count: f.ends === 'count' ? count : null,
    } : null;
    const data = {
      type: f.type,
      title: f.title.trim(),
      allDay: f.allDay,
      startDate: f.startDate,
      startTime: f.allDay ? null : f.startTime,
      endDate: isEvent ? f.endDate : null,
      endTime: isEvent && !f.allDay ? f.endTime : null,
      timeZone: item.timeZone || deviceTimeZone(),
      owners: tagged,
      categoryId: f.categoryId || null,
      location: isEvent ? f.location.trim() || null : null,
      notes: f.notes.trim() || null,
      alerts: f.alerts,
      nag: isEvent ? null : f.nag || null,
      recurrence,
    };
    const newId = calendarRef('items').push().key;
    let updates;
    if (id && only) {
      updates = { [`items/${newId}`]: data, [`items/${id}/exceptions/${only}`]: true };
    } else if (id) {
      // Keep completed/removed occurrences, including changes made meanwhile.
      const { done = null, exceptions = null } = latest || {};
      updates = { [`items/${id}`]: { ...data, done, exceptions } };
    } else {
      updates = { [`items/${newId}`]: data };
    }
    setError('');
    setSaving(true);
    try { await writeCalendar(updates); } catch (err) { setSaving(false); return; }
    // Saving a series edit shouldn't jump back to where the series began.
    onSaved(id && !only && f.startDate === item.startDate ? null : f.startDate);
  };

  const unit = { daily: 'day', weekly: 'week', monthly: 'month', yearly: 'year' }[f.freq];

  return (
    <CalSheet label={id ? 'Edit' : 'New'} onClose={onClose}>
      <form onSubmit={save} noValidate>
        <h2>{only ? 'Edit only this one' : id ? (isRecurring(item) ? 'Edit the whole series' : 'Edit') : 'New'}</h2>
        <div className="cal-segment wide">
          <button type="button" aria-pressed={f.type === 'event'} onClick={() => setType('event')}>📅 Event</button>
          <button type="button" aria-pressed={f.type === 'task'} onClick={() => setType('task')}>✅ Task</button>
        </div>
        <input className="cal-input" value={f.title} onChange={e => set({ title: e.target.value })}
          placeholder={f.type === 'event' ? 'Event title' : 'What needs doing?'} aria-label="Title" maxLength={120} />

        <div className="cal-field" role="group" aria-label="Category">
          <span>Category</span>
          <div className="cal-people">
            {Object.entries(categories).map(([cid, c]) => (
              <button type="button" key={cid} className="cal-chip cat" style={{ '--c': c.color }}
                aria-pressed={f.categoryId === cid}
                onClick={() => set({ categoryId: f.categoryId === cid ? '' : cid })}>{c.emoji} {c.name}</button>
            ))}
            <button type="button" className="cal-chip dashed" aria-expanded={addingCategory}
              onClick={() => setAddingCategory(!addingCategory)}>{addingCategory ? 'Cancel' : '+ New category'}</button>
          </div>
          {addingCategory && <NewCategory categories={categories}
            onAdded={(categoryId) => { set({ categoryId }); setAddingCategory(false); }} />}
        </div>

        <label className="cal-switch">
          <input type="checkbox" checked={f.allDay} onChange={e => setAllDay(e.target.checked)} /> All day
        </label>
        <div className="cal-field">
          <span>{f.type === 'event' ? 'Starts' : 'Due'}</span>
          <div className="cal-row">
            <input className="cal-input" type="date" aria-label="Start date" value={f.startDate} onChange={e => setStartDate(e.target.value)} />
            {!f.allDay && <input className="cal-input" type="time" aria-label="Start time" value={f.startTime} onChange={e => setStartTime(e.target.value)} />}
          </div>
        </div>
        {f.type === 'event' && (
          <div className="cal-field">
            <span>Ends</span>
            <div className="cal-row">
              <input className="cal-input" type="date" aria-label="End date" value={f.endDate} min={f.startDate}
                onChange={e => e.target.value && set({ endDate: e.target.value })} />
              {!f.allDay && <input className="cal-input" type="time" aria-label="End time" value={f.endTime}
                onChange={e => e.target.value && set({ endTime: e.target.value })} />}
            </div>
          </div>
        )}

        <div className="cal-field">
          <span>Owners (who gets the alerts)</span>
          <div className="cal-people">
            {Object.entries(owners).map(([oid, o]) => (
              <button type="button" key={oid} className="cal-chip" aria-pressed={!!f.owners[oid]} onClick={() => toggleOwner(oid)}>
                <OwnerBadge owner={o} small /> {o.name}
              </button>
            ))}
            {Object.keys(owners).length > 1 && (
              <button type="button" className="cal-chip" aria-pressed={everyone}
                onClick={() => set({ owners: everyone ? {} : Object.fromEntries(Object.keys(owners).map(o => [o, true])) })}>
                Everyone
              </button>
            )}
            {!Object.keys(owners).length && <span className="cal-hint">Add people with the ⚙️ button first.</span>}
          </div>
        </div>

        {!only && (
          <div className="cal-field">
            <span>Repeat</span>
            <select className="cal-input" aria-label="Repeat" value={f.freq}
              onChange={e => set({ freq: e.target.value, byDay: f.byDay.length ? f.byDay : [startWd] })}>
              <option value="">Doesn't repeat</option>
              <option value="daily">Daily</option>
              <option value="weekly">Weekly</option>
              <option value="monthly">Monthly</option>
              <option value="yearly">Yearly</option>
            </select>
            {f.freq && (
              <div className="cal-repeat">
                <label className="cal-inline">Every
                  <input className="cal-input num" type="number" inputMode="numeric" min="1" value={f.interval}
                    onChange={e => set({ interval: e.target.value })} /> {unit}(s)</label>
                {f.freq === 'weekly' && (
                  <div className="cal-days">
                    {core.WEEKDAYS.map((d, i) => (
                      <button type="button" key={d} className="cal-chip" aria-label={d} disabled={i === startWd}
                        aria-pressed={i === startWd || f.byDay.includes(i)}
                        onClick={() => set({ byDay: toggle(f.byDay, i) })}>{d.slice(0, 2)}</button>
                    ))}
                  </div>
                )}
                {f.freq === 'monthly' && (
                  <select className="cal-input" aria-label="Monthly on" value={f.monthlyMode} onChange={e => set({ monthlyMode: e.target.value })}>
                    <option value="date">On day {core.parts(f.startDate).d}</option>
                    <option value="weekday">On the {core.describeMonthlyWeekday(f.startDate)}</option>
                  </select>
                )}
                <div className="cal-row">
                  <select className="cal-input" aria-label="Repeat ends" value={f.ends} onChange={e => set({ ends: e.target.value })}>
                    <option value="never">Never ends</option>
                    <option value="until">Ends on date</option>
                    <option value="count">Ends after…</option>
                  </select>
                  {f.ends === 'until' && <input className="cal-input" type="date" aria-label="Last date" value={f.until}
                    min={f.startDate} onChange={e => set({ until: e.target.value })} />}
                  {f.ends === 'count' && <label className="cal-inline"><input className="cal-input num" type="number"
                    inputMode="numeric" min="1" value={f.count} onChange={e => set({ count: e.target.value })} /> times</label>}
                </div>
              </div>
            )}
          </div>
        )}

        <div className="cal-field">
          <span>Alerts {f.allDay ? '(at 9:00 AM)' : f.type === 'task' ? '(before it\'s due)' : '(before start)'}</span>
          <div className="cal-people">
            {(f.allDay ? ALL_DAY_ALERTS : TIMED_ALERTS).map(([v, label]) => (
              <button type="button" key={v} className="cal-chip" aria-pressed={f.alerts.includes(v)}
                onClick={() => set({ alerts: toggle(f.alerts, v) })}>{v === 0 && !f.allDay && f.type === 'task' ? 'When due' : label}</button>
            ))}
          </div>
        </div>

        {f.type === 'task' && (
          <div className="cal-field" role="group" aria-label="Keep reminding until done">
            <span>Keep reminding until done</span>
            <div className="cal-people">
              {NAG_OPTIONS.map(([v, label]) => (
                <button type="button" key={v} className="cal-chip" aria-pressed={f.nag === v}
                  onClick={() => set({ nag: v })}>{label}</button>
              ))}
            </div>
            {f.nag && <p className="cal-hint">Starts when it's due and stops when it's marked done.
              {f.nag === 'hourly' && ' Pauses from 10 PM to 7 AM.'}</p>}
          </div>
        )}

        {f.type === 'event' && <input className="cal-input" value={f.location} aria-label="Location"
          onChange={e => set({ location: e.target.value })} placeholder="Location (optional)" />}
        <textarea className="cal-input" rows="3" value={f.notes} aria-label="Notes"
          onChange={e => set({ notes: e.target.value })} placeholder="Notes (optional)" />

        {error && <p className="cal-error" role="alert">{error}</p>}
        <div className="cal-actions">
          <button type="button" className="cal-btn" onClick={onClose}>Cancel</button>
          <button className="cal-btn primary" disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
        </div>
      </form>
    </CalSheet>
  );
}

// ── People + categories ──────────────────────────────────────────────────────
function ManageCalendar({ items, owners, categories, onClose }) {
  const members = React.useContext(MembersContext);
  const [person, setPerson] = React.useState('');

  const rename = (path, value, previous) => {
    const name = value.trim();
    if (name && name !== previous) writeCalendar({ [path]: name }).catch(() => {});
  };

  const removeOwner = (id) => {
    const tagged = Object.keys(items).filter(i => items[i].owners && items[i].owners[id]);
    const solo = tagged.filter(i => Object.keys(items[i].owners).length === 1);
    if (solo.length) {
      window.alert(`${owners[id].name} is the only owner of ${solo.length} item(s), such as ` +
        `“${items[solo[0]].title}”. Reassign or delete those first.`);
      return;
    }
    if (!window.confirm(`Remove ${owners[id].name}? They will be untagged from ${tagged.length} item(s).`)) return;
    writeCalendar({
      [`owners/${id}`]: null,
      ...Object.fromEntries(tagged.map(i => [`items/${i}/owners/${id}`, null])),
    }).catch(() => {});
  };

  const removeCategory = (id) => {
    if (window.confirm(`Delete the “${categories[id].name}” category? Its items become uncategorized.`)) {
      writeCalendar({ [`categories/${id}`]: null }).catch(() => {});
    }
  };

  const addPerson = (e) => {
    e.preventDefault();
    if (!person.trim()) return;
    addOwner(person.trim(), owners).then(() => setPerson(''), err => window.alert(`Couldn't save: ${err.message}`));
  };

  return (
    <CalSheet label="People and categories" onClose={onClose}>
      <h2>People</h2>
      <p className="cal-hint">People you add here can be tagged, but only those with a login get alerts.</p>
      {Object.entries(owners).map(([id, o]) => (
        <div className="cal-row" key={id}>
          <input type="color" className="cal-color" value={o.color} aria-label={`${o.name} color`}
            onChange={e => writeCalendar({ [`owners/${id}/color`]: e.target.value }).catch(() => {})} />
          <input className="cal-input" defaultValue={o.name} aria-label="Name" maxLength={30}
            onBlur={e => rename(`owners/${id}/name`, e.target.value, o.name)} />
          {!members[id] &&
            <button className="cal-btn icon" onClick={() => removeOwner(id)} aria-label={`Remove ${o.name}`}>🗑️</button>}
        </div>
      ))}
      <form className="cal-row" onSubmit={addPerson}>
        <input className="cal-input" value={person} onChange={e => setPerson(e.target.value)} placeholder="Add a person"
          aria-label="Add a person" maxLength={30} />
        <button className="cal-btn primary">Add</button>
      </form>

      <h2>Categories</h2>
      {Object.entries(categories).map(([id, c]) => (
        <div className="cal-row wrap" key={id}>
          <input type="color" className="cal-color" value={c.color} aria-label={`${c.name} color`}
            onChange={e => writeCalendar({ [`categories/${id}/color`]: e.target.value }).catch(() => {})} />
          <EmojiPicker value={c.emoji} label={`${c.name} emoji`}
            onChange={emoji => writeCalendar({ [`categories/${id}/emoji`]: emoji }).catch(() => {})} />
          <input className="cal-input" defaultValue={c.name} aria-label="Category name" maxLength={30}
            onBlur={e => rename(`categories/${id}/name`, e.target.value, c.name)} />
          <button className="cal-btn icon" onClick={() => removeCategory(id)} aria-label={`Delete ${c.name}`}>🗑️</button>
        </div>
      ))}
      <NewCategory categories={categories} />
      <div className="cal-actions"><button className="cal-btn" onClick={onClose}>Done</button></div>
    </CalSheet>
  );
}

const DEFAULT_EMOJI = '🏷️';
const EMOJI_GROUPS = [
  ['Celebrations', '🎂 🎉 🎁 🎈 💍 ❤️ 🥂 🎄 🎃 🦃 🐣 🎆 🎓 👶'],
  ['People', '👪 👩 👨 👧 👦 👵 👴 🧑‍🤝‍🧑 🙏 🗳️'],
  ['Home', '🏠 🧹 🧺 🗑️ 🛠️ 🔧 💡 🚿 🛋️ 🛏️ 🌱 🌳 📦 🔑'],
  ['Car and travel', '🚗 ⛽ 🛞 🚌 🚲 ✈️ 🧳 🏖️ 🏕️ 🗺️ 🏨 🚆'],
  ['Work, school, money', '💼 💻 📞 ✉️ 📝 📚 🎒 🏫 💰 💳 🧾 📈'],
  ['Health', '🩺 🦷 💊 👓 🏥 🧠 🏋️ 🏃 🧘 💇 💅 😴'],
  ['Pets', '🐶 🐱 🐾 🐟 🐦 🐰 🐴 🦎'],
  ['Food', '🍽️ 🍕 🍔 ☕ 🛒 🍳 🍷 🍺 🥗 🍰'],
  ['Fun and sports', '⚽ 🏈 🏀 ⚾ 🎾 ⛳ 🏊 🎣 🎮 🎬 🎵 🎨 🎭 📷'],
  ['Symbols', '🏷️ ⭐ 🔥 ⚠️ ❗ ✅ 📅 ⏰ 📌 🔔 ☀️ ❄️'],
].map(([name, list]) => [name, list.split(' ')]);

// A button that opens a grid of emojis below the row it sits in.
function EmojiPicker({ value, label, onChange }) {
  const [open, setOpen] = React.useState(false);
  return (
    <React.Fragment>
      <button type="button" className="cal-btn cal-emoji" aria-label={label} aria-expanded={open}
        onClick={() => setOpen(!open)}>{value} <small>▾</small></button>
      {open && (
        <div className="cal-emoji-panel">
          {EMOJI_GROUPS.map(([name, list]) => (
            <div key={name} role="group" aria-label={name}>
              <span className="cal-sub">{name}</span>
              <div className="cal-emoji-grid">
                {list.map(e => (
                  <button type="button" key={e} aria-label={e} aria-pressed={e === value}
                    onClick={() => { onChange(e); setOpen(false); }}>{e}</button>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </React.Fragment>
  );
}

// Not a <form>, because it's also used inside the event form.
function NewCategory({ categories, onAdded }) {
  const [cat, setCat] = React.useState({ name: '', emoji: DEFAULT_EMOJI, color: '#0ea5e9' });
  const add = () => {
    const name = cat.name.trim();
    if (!name) return;
    const existing = Object.keys(categories).find(id => categories[id].name.toLowerCase() === name.toLowerCase());
    const id = existing || calendarRef('categories').push().key;
    const done = () => { setCat({ ...cat, name: '', emoji: DEFAULT_EMOJI }); if (onAdded) onAdded(id); };
    if (existing) { done(); return; }
    writeCalendar({ [`categories/${id}`]: { name, emoji: cat.emoji, color: cat.color } }).then(done, () => {});
  };
  const onKeyDown = (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } };
  return (
    <div className="cal-row wrap cal-new-category">
      <input type="color" className="cal-color" value={cat.color} aria-label="New category color"
        onChange={e => setCat({ ...cat, color: e.target.value })} />
      <EmojiPicker value={cat.emoji} label="New category emoji" onChange={emoji => setCat({ ...cat, emoji })} />
      <input className="cal-input" value={cat.name} onChange={e => setCat({ ...cat, name: e.target.value })}
        onKeyDown={onKeyDown} placeholder="Category name" aria-label="New category name" maxLength={30} />
      <button type="button" className="cal-btn primary" onClick={add}>Add</button>
    </div>
  );
}

function CalSheet({ label, onClose, onDoubleTap, children }) {
  React.useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  });
  // The second click of a double-click lands on the sheet the first one opened.
  // Swallow it here so it can't close the sheet or press a button inside it.
  const openedAt = React.useRef(Date.now());
  const secondClick = React.useRef(false);
  const onDownCapture = (e) => {
    secondClick.current = !!onDoubleTap && Date.now() - openedAt.current < DOUBLE_TAP_MS;
    if (secondClick.current) { e.stopPropagation(); e.preventDefault(); }
  };
  const onClickCapture = (e) => {
    if (!secondClick.current) return;
    secondClick.current = false;
    e.stopPropagation();
    e.preventDefault();
    onDoubleTap();
  };
  return (
    <div className="cal-overlay" onMouseDownCapture={onDownCapture} onClickCapture={onClickCapture}
      onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="cal-sheet" role="dialog" aria-modal="true" aria-label={label}>{children}</div>
    </div>
  );
}

function CalendarStyles() {
  return <style>{`
    .cal-page { min-height: 100%; background: #f1f5f9; padding: 12px; color: #1e293b; }
    .cal-page > * { max-width: 1200px; margin-left: auto; margin-right: auto; }
    .cal-page button, .cal-sheet button { font-family: inherit; color: inherit; cursor: pointer; }
    .cal-page button:disabled, .cal-sheet button:disabled { cursor: default; }
    .cal-toolbar { display: flex; align-items: center; gap: 6px; }
    .cal-spacer { flex: 1; }

    .cal-btn { border: 1px solid #cbd5e1; background: white; border-radius: 10px; min-height: 42px; padding: 0 14px;
      font-size: 15px; font-weight: 600; white-space: nowrap; flex-shrink: 0; }
    .cal-btn:disabled { opacity: 0.5; }
    .cal-btn.primary, .cal-sheet .cal-btn.primary { background: #4f46e5; border-color: #4f46e5; color: white; }
    .cal-btn.danger, .cal-sheet .cal-btn.danger { color: #b91c1c; }
    .cal-btn.icon { width: 42px; padding: 0; font-size: 18px; display: inline-flex; align-items: center; justify-content: center; }
    .cal-btn.wide { width: 100%; }
    .cal-page .cal-btn.primary { color: white; }

    .cal-segment { display: inline-flex; background: #e2e8f0; border-radius: 10px; padding: 3px; }
    .cal-segment.wide { display: flex; margin-bottom: 12px; }
    .cal-segment button { flex: 1; border: 0; background: none; border-radius: 8px; padding: 0 14px; min-height: 36px; font-size: 14px; font-weight: 600; }
    .cal-segment button[aria-pressed=true] { background: white; box-shadow: 0 1px 3px rgba(0,0,0,0.15); }

    .cal-filters { display: flex; gap: 6px; overflow-x: auto; margin-top: 10px; margin-bottom: 10px; scrollbar-width: none; }
    .cal-filters::-webkit-scrollbar { display: none; }
    .cal-chip { display: inline-flex; align-items: center; gap: 6px; flex-shrink: 0; min-height: 36px; padding: 0 12px; border: 1px solid #cbd5e1;
      border-radius: 18px; background: white; font: 500 14px sans-serif; color: #1e293b; }
    .cal-chip[aria-pressed=true] { background: #e0e7ff; border-color: #4f46e5; font-weight: 700; }

    .cal-chip.cat[aria-pressed=true] { background: white; border-color: var(--c); box-shadow: inset 0 0 0 2px var(--c); }
    .cal-chip.dashed { border-style: dashed; color: #4f46e5; }
    .cal-field .cal-new-category { margin-top: 8px; }

    .cal-panel { background: white; border-radius: 14px; padding: 12px; box-shadow: 0 1px 4px rgba(0,0,0,0.08); }
    .cal-panel h3 { margin: 6px 0 8px; font-size: 16px; }
    .cal-panel h3.late { color: #b91c1c; }
    .cal-panel section { margin-bottom: 16px; }
    .cal-month-layout { display: grid; gap: 12px; }
    .cal-month-head { display: flex; align-items: center; gap: 6px; margin-bottom: 8px; }
    .cal-month-head h2 { flex: 1; text-align: center; font-size: 18px; margin: 0; }

    .cal-grid { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 2px; }
    .cal-dow { text-align: center; font-size: 12px; font-weight: 600; color: #64748b; padding: 4px 0; }
    .cal-day { display: flex; flex-direction: column; align-items: center; gap: 3px; min-height: 50px; min-width: 0; padding: 4px 2px;
      border: 1px solid transparent; border-radius: 10px; background: none; }
    /* lets a double-tap through instead of zooming the page */
    .cal-day, .cal-item-main, .cal-overlay { touch-action: manipulation; }
    .cal-day { user-select: none; -webkit-user-select: none; }
    .cal-day.other { opacity: 0.4; }
    .cal-day.selected { background: #eef2ff; border-color: #4f46e5; }
    .cal-num { font-size: 15px; width: 26px; line-height: 26px; text-align: center; border-radius: 13px; }
    .cal-day.today .cal-num { background: #4f46e5; color: white; font-weight: 700; }
    .cal-marks { display: flex; gap: 3px; align-items: center; }
    .cal-mark { width: 6px; height: 6px; border-radius: 3px; background: var(--c); }
    .cal-mark i { display: none; font-style: normal; }
    .cal-mark.done { opacity: 0.35; }
    .cal-more { font-size: 10px; color: #64748b; }

    .cal-item { display: flex; align-items: center; border-left: 4px solid; border-radius: 8px; background: #f8fafc; margin-bottom: 6px; padding-right: 10px; }
    .cal-item.done b { text-decoration: line-through; }
    .cal-item.done { opacity: 0.6; }
    .cal-check { display: flex; align-items: center; justify-content: center; width: 40px; min-height: 48px; margin-right: -8px; }
    .cal-check input, .cal-switch input { width: 20px; height: 20px; accent-color: #4f46e5; }
    .cal-item-main { flex: 1; min-width: 0; text-align: left; border: 0; background: none; padding: 9px 10px; }
    .cal-item-main b { display: block; font-size: 15px; overflow-wrap: anywhere; }
    .cal-item-main small { display: block; font-size: 13px; color: #64748b; margin-top: 2px; overflow-wrap: anywhere; }
    .cal-badges { display: flex; }
    .cal-badges .cal-badge + .cal-badge { margin-left: -6px; }
    .cal-badge { display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 26px; border-radius: 13px;
      color: white; font-size: 13px; font-weight: 700; box-shadow: 0 0 0 2px white; flex-shrink: 0; }
    .cal-badge.small { width: 20px; height: 20px; font-size: 11px; box-shadow: none; }
    .cal-sub { font-size: 12px; color: #64748b; margin-bottom: 2px; }
    .cal-empty { color: #64748b; text-align: center; padding: 16px 0; font-size: 14px; }

    .cal-overlay { position: fixed; inset: 0; z-index: 1000; background: rgba(15,23,42,0.5); display: flex; align-items: flex-end; justify-content: center; }
    .cal-sheet { background: white; color: #1e293b; width: 100%; max-width: 520px; max-height: 92%; overflow-y: auto; overscroll-behavior: contain;
      border-radius: 18px 18px 0 0; padding: 18px 16px calc(18px + env(safe-area-inset-bottom)); font-size: 15px; }
    .cal-sheet h2 { font-size: 19px; margin: 4px 0 12px; overflow-wrap: anywhere; }
    .cal-sheet p { margin: 8px 0; overflow-wrap: anywhere; }
    .cal-hint { color: #475569; font-size: 14px; line-height: 1.5; }
    .cal-hint ol { padding-left: 22px; }
    .cal-notes { white-space: pre-wrap; background: #f8fafc; border-radius: 8px; padding: 10px; }
    .cal-error { color: #b91c1c; font-size: 14px; font-weight: 600; }
    .cal-people { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
    .cal-field .cal-people { margin-bottom: 0; }
    .cal-person { display: flex; align-items: center; gap: 10px; flex: 1 1 45%; min-height: 50px; padding: 0 12px; border: 1px solid #cbd5e1;
      border-radius: 12px; background: white; font-size: 16px; font-weight: 600; }
    .cal-tag { display: inline-flex; align-items: center; gap: 5px; }
    .cal-row { display: flex; gap: 8px; align-items: center; margin-bottom: 8px; }
    .cal-field .cal-row { margin-bottom: 0; }
    .cal-stack { display: flex; flex-direction: column; gap: 8px; margin-top: 14px; }
    .cal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; }
    /* 16px text stops iOS zooming in when a field gets focus */
    .cal-input { width: 100%; min-width: 0; min-height: 44px; border: 1px solid #cbd5e1; border-radius: 10px; padding: 8px 10px; font: 16px sans-serif;
      background: white; color: #1e293b; }
    .cal-input[type=date], .cal-input[type=time] { -webkit-appearance: none; appearance: none; }
    .cal-input.num { width: 72px; }
    .cal-color { width: 40px; height: 40px; padding: 2px; border: 1px solid #cbd5e1; border-radius: 10px; background: white; flex-shrink: 0; }
    .cal-row.wrap { flex-wrap: wrap; }
    .cal-row.wrap .cal-input { flex: 1 1 0; width: 0; }
    .cal-emoji { padding: 0 8px; font-size: 20px; }
    .cal-emoji small { font-size: 12px; color: #64748b; }
    .cal-emoji-panel { order: 1; flex: 0 0 100%; max-height: 240px; overflow-y: auto; border: 1px solid #cbd5e1; border-radius: 10px; padding: 8px; }
    .cal-emoji-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(42px, 1fr)); margin-bottom: 6px; }
    .cal-emoji-grid button { border: 0; background: none; border-radius: 8px; height: 42px; padding: 0; font-size: 24px; }
    .cal-emoji-grid button:hover, .cal-emoji-grid button[aria-pressed=true] { background: #e0e7ff; }
    .cal-field { display: block; margin: 12px 0; }
    .cal-field > span { display: block; font-size: 13px; font-weight: 600; color: #475569; margin-bottom: 5px; }
    .cal-switch, .cal-inline { display: flex; align-items: center; gap: 8px; }
    .cal-switch { margin: 12px 0; }
    .cal-repeat { display: grid; gap: 8px; margin-top: 8px; }
    .cal-days { display: grid; grid-template-columns: repeat(7, 1fr); gap: 4px; }
    .cal-days .cal-chip { padding: 0; justify-content: center; }

    @media (min-width: 640px) {
      .cal-overlay { align-items: center; }
      .cal-sheet { border-radius: 18px; }
    }
    @media (min-width: 900px) {
      .cal-month-layout { grid-template-columns: minmax(0, 1fr) 340px; align-items: start; }
      .cal-day { min-height: 104px; align-items: stretch; padding: 4px; border-color: #e2e8f0; }
      .cal-marks { flex-direction: column; align-items: stretch; gap: 2px; }
      .cal-mark { width: auto; height: auto; padding: 2px 5px; border-radius: 4px; background: #f1f5f9; border-left: 3px solid var(--c); text-align: left; }
      .cal-mark i { display: block; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    }
  `}</style>;
}
