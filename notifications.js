// ── Device identity + push notifications ─────────────────────────────────────
// Each phone/browser remembers its owner in localStorage and registers itself in
//   mealPlanner/calendar/devices/{deviceId} = { ownerId, token, lastSeen, ... }
// The Cloud Function (functions/) pushes an item's alerts to the devices whose
// ownerId is tagged on that item.
//
// localStorage rather than a cookie: the server never needs it on a request, and
// Safari expires script-set cookies after 7 days. On iPhone the Home Screen app
// has separate storage from Safari, so it asks once more after being installed.

// Firebase console → Project settings → Cloud Messaging → Web Push certificates
// → "Key pair". This is a PUBLIC key, safe to commit. See CALENDAR_SETUP.md.
const PUSH_VAPID_KEY = '';

const CALENDAR_ROOT = 'mealPlanner/calendar';
const calendarRef = (path) => firebase.database().ref(`${CALENDAR_ROOT}/${path}`);

const OWNER_COLORS = ['#6366f1', '#ec4899', '#10b981', '#f59e0b', '#0ea5e9', '#ef4444', '#8b5cf6', '#14b8a6'];

const DEVICE_ID_KEY = 'dashboard.deviceId';
const DEVICE_OWNER_KEY = 'dashboard.ownerId';     // an owner id, or 'none' if skipped
const OWNER_SKIPPED = 'none';

const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isInstalled = () =>
  window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

const getDeviceId = () => {
  let id = localStorage.getItem(DEVICE_ID_KEY);
  if (!id) {
    id = calendarRef('devices').push().key;
    localStorage.setItem(DEVICE_ID_KEY, id);
  }
  return id;
};

const saveDevice = (fields) => calendarRef(`devices/${getDeviceId()}`).update({
  ...fields,
  platform: isIOS ? 'ios' : 'web',
  lastSeen: firebase.database.ServerValue.TIMESTAMP,
});

// ── Shared "who owns this device" state ──────────────────────────────────────
// Read by the setup dialog (all tabs) and the calendar, so it lives outside React.
const deviceListeners = new Set();
let deviceSetupOpen = false;
const notifyDevice = () => deviceListeners.forEach(fn => fn());

function useDevice() {
  const [, refresh] = React.useReducer(n => n + 1, 0);
  React.useEffect(() => {
    deviceListeners.add(refresh);
    return () => deviceListeners.delete(refresh);
  }, []);
  return { ownerId: localStorage.getItem(DEVICE_OWNER_KEY), setupOpen: deviceSetupOpen };
}

const openDeviceSetup = () => { deviceSetupOpen = true; notifyDevice(); };
const closeDeviceSetup = () => { deviceSetupOpen = false; notifyDevice(); };

const setDeviceOwner = async (ownerId) => {
  await saveDevice({ ownerId });
  localStorage.setItem(DEVICE_OWNER_KEY, ownerId);
  notifyDevice();
};

// "Shared device": remembered locally even if the database can't be reached, so
// this dialog can never lock anyone out of the rest of the app.
const skipDeviceOwner = () => {
  const registered = localStorage.getItem(DEVICE_ID_KEY);
  localStorage.setItem(DEVICE_OWNER_KEY, OWNER_SKIPPED);
  notifyDevice();
  if (registered) saveDevice({ ownerId: null }).catch(err => console.error('Could not unregister device', err));
};

// ── Push ─────────────────────────────────────────────────────────────────────
const pushStatus = () => {
  if (isIOS && !isInstalled()) return 'needs-install';
  if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) return 'unsupported';
  return Notification.permission;            // 'default' | 'granted' | 'denied'
};

// Get (or refresh) this device's push token and store it.
const registerPushToken = async () => {
  await navigator.serviceWorker.register('sw.js');
  const registration = await navigator.serviceWorker.ready;
  const token = await firebase.messaging().getToken({
    serviceWorkerRegistration: registration,
    ...(PUSH_VAPID_KEY ? { vapidKey: PUSH_VAPID_KEY } : {}),
  });
  if (!token) throw new Error('No push token was returned.');
  await saveDevice({ token });
};

// Must be called straight from a tap: iOS ignores permission requests otherwise.
const enablePush = async () => {
  if (await Notification.requestPermission() === 'granted') await registerPushToken();
};

function useOwners() {
  const [owners, setOwners] = React.useState(null);       // null = still loading
  const [error, setError] = React.useState('');
  React.useEffect(() => {
    const ref = calendarRef('owners');
    const cb = ref.on('value', s => { setOwners(s.val() || {}); setError(''); }, e => setError(e.message));
    return () => ref.off('value', cb);
  }, []);
  return { owners, error };
}

const addOwner = async (name, existing) => {
  const ref = calendarRef('owners').push();
  await ref.set({ name, color: OWNER_COLORS[Object.keys(existing || {}).length % OWNER_COLORS.length] });
  return ref.key;
};

// ── Setup dialog ─────────────────────────────────────────────────────────────
// Opens by itself on first visit (or if this device's owner was deleted), and
// from the calendar's settings button. Step 1: who are you? Step 2: alerts.
function DeviceSetup() {
  const { ownerId, setupOpen } = useDevice();
  const { owners } = useOwners();
  const [picking, setPicking] = React.useState(false);
  const [newName, setNewName] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState('');

  const known = !!(owners && ownerId && owners[ownerId]);

  // Refresh the token once per launch: browsers rotate them now and then.
  React.useEffect(() => {
    if (!known) return;
    const refresh = async () => {
      await saveDevice({ ownerId });
      if (pushStatus() === 'granted') await registerPushToken();
    };
    refresh().catch(err => console.error('Could not refresh device registration', err));
  }, [known]);

  if (!owners) return null;
  const needsOwner = !known && ownerId !== OWNER_SKIPPED;
  if (!needsOwner && !setupOpen) return null;

  const run = async (fn) => {
    setBusy(true);
    setMessage('');
    try { await fn(); } catch (err) { console.error(err); setMessage(`Something went wrong: ${err.message}`); }
    setBusy(false);
  };
  const close = () => { setPicking(false); setMessage(''); closeDeviceSetup(); };
  const choose = (id) => run(async () => {
    deviceSetupOpen = true;                  // stay open for the alerts step
    await setDeviceOwner(id);
    setPicking(false);
  });
  const create = (e) => {
    e.preventDefault();
    const name = newName.trim();
    if (!name) return;
    const match = Object.keys(owners).find(id => owners[id].name.toLowerCase() === name.toLowerCase());
    run(async () => {
      const id = match || await addOwner(name, owners);
      deviceSetupOpen = true;
      await setDeviceOwner(id);
      setNewName('');
      setPicking(false);
    });
  };
  const skip = () => { skipDeviceOwner(); close(); };

  const status = pushStatus();

  return (
    <div className="cal-overlay">
      <CalendarStyles />
      <div className="cal-sheet" role="dialog" aria-modal="true" aria-label="Device setup">
        {!known || picking ? (
          <React.Fragment>
            <h2>Who's using this device?</h2>
            <p className="cal-hint">Calendar alerts for that person will be sent here.</p>
            <div className="cal-people">
              {Object.entries(owners).map(([id, o]) => (
                <button key={id} className="cal-person" disabled={busy} onClick={() => choose(id)}>
                  <OwnerBadge owner={o} /> {o.name}
                </button>
              ))}
            </div>
            <form className="cal-row" onSubmit={create}>
              <input className="cal-input" value={newName} onChange={e => setNewName(e.target.value)}
                placeholder="Add a name" aria-label="Add a name" maxLength={30} />
              <button className="cal-btn primary" disabled={busy || !newName.trim()}>Add</button>
            </form>
            {message && <p className="cal-error">{message}</p>}
            <div className="cal-actions">
              <button className="cal-btn" onClick={skip}>Shared device, no alerts</button>
              {known && <button className="cal-btn" onClick={() => setPicking(false)}>Back</button>}
            </div>
          </React.Fragment>
        ) : (
          <React.Fragment>
            <h2><OwnerBadge owner={owners[ownerId]} /> {owners[ownerId].name}'s device</h2>

            {status === 'needs-install' && (
              <div className="cal-hint">
                <p><b>To get alerts on this iPhone</b>, add the app to your Home Screen:</p>
                <ol>
                  <li>Open this page in Safari and tap <b>Share</b>.</li>
                  <li>Tap <b>Add to Home Screen</b>, then <b>Add</b>.</li>
                  <li>Open <b>Dashboard</b> from the Home Screen, pick your name again and turn on notifications.</li>
                </ol>
                <p>Requires iOS 16.4 or later.</p>
              </div>
            )}
            {status === 'unsupported' && (
              <p className="cal-hint">This browser doesn't support notifications.{isIOS ? ' Update to iOS 16.4 or later.' : ''}</p>
            )}
            {status === 'denied' && (
              <p className="cal-hint">Notifications are blocked. Turn them on in {isIOS
                ? 'Settings → Notifications → Dashboard' : "your browser's site settings"}, then reopen the app.</p>
            )}
            {status === 'default' && (
              <React.Fragment>
                <p className="cal-hint">Get alerts for events and reminders you're tagged in.</p>
                <button className="cal-btn primary wide" disabled={busy} onClick={() => run(enablePush)}>
                  🔔 Turn on notifications
                </button>
              </React.Fragment>
            )}
            {status === 'granted' && (
              <React.Fragment>
                <p className="cal-hint">🔔 Notifications are allowed on this device.</p>
                <button className="cal-btn wide" disabled={busy} onClick={() => run(async () => {
                  await registerPushToken();
                  await saveDevice({ testRequestedAt: firebase.database.ServerValue.TIMESTAMP });
                  setMessage('Test requested. It should arrive within a minute or two.');
                })}>Send a test notification</button>
              </React.Fragment>
            )}

            {message && <p className="cal-hint" role="status">{message}</p>}
            <div className="cal-actions">
              <button className="cal-btn" onClick={() => setPicking(true)}>Not {owners[ownerId].name}?</button>
              <button className="cal-btn primary" onClick={close}>Done</button>
            </div>
          </React.Fragment>
        )}
      </div>
    </div>
  );
}

function OwnerBadge({ owner, small }) {
  if (!owner) return null;
  return (
    <span className={`cal-badge${small ? ' small' : ''}`} style={{ background: owner.color }} title={owner.name}>
      {owner.name.trim().charAt(0).toUpperCase()}
    </span>
  );
}
