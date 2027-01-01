// ── Device identity + push notifications ─────────────────────────────────────
// Each signed-in phone/browser registers itself in
//   mealPlanner/calendar/devices/{deviceId} = { ownerId, token, lastSeen, ... }
// where ownerId is the signed-in account's uid (see auth.js). The Cloud Function
// (functions/) pushes an item's alerts to the devices of the owners tagged on it.

// Firebase console → Project settings → Cloud Messaging → Web Push certificates
// → "Key pair". This is a PUBLIC key, safe to commit. See CALENDAR_SETUP.md.
const PUSH_VAPID_KEY = 'BFM9wpFJVEVJoflEQy9vJDnjzEeQCPaCoYNo6BtpVfkrK7JENAbZ3eyVqZo4Gd3y15W62PHM1jw2ASrd4rQj-mA';

const CALENDAR_ROOT = 'mealPlanner/calendar';
const calendarRef = (path) => firebase.database().ref(`${CALENDAR_ROOT}/${path}`);

const OWNER_COLORS = ['#6366f1', '#ec4899', '#10b981', '#f59e0b', '#0ea5e9', '#ef4444', '#8b5cf6', '#14b8a6'];

const DEVICE_ID_KEY = 'dashboard.deviceId';
const SETUP_SEEN_KEY = 'dashboard.setupSeen';     // uid that has seen the alerts dialog here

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

// ── Open/closed state of the account dialog ──────────────────────────────────
// Opened from the nav bar and the calendar, so it lives outside React.
const deviceListeners = new Set();
let deviceSetupOpen = false;
const setDeviceSetupOpen = (open) => { deviceSetupOpen = open; deviceListeners.forEach(fn => fn()); };
const openDeviceSetup = () => setDeviceSetupOpen(true);

function useDeviceSetupOpen() {
  const [, refresh] = React.useReducer(n => n + 1, 0);
  React.useEffect(() => {
    deviceListeners.add(refresh);
    return () => deviceListeners.delete(refresh);
  }, []);
  return deviceSetupOpen;
}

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

// Stop this device's alerts, then sign out. Dropping the push subscription as
// well means alerts stop even if the database can't be reached right now.
const signOutDevice = async () => {
  const timeout = new Promise(resolve => setTimeout(resolve, 4000));
  const forget = async () => {
    await calendarRef(`devices/${getDeviceId()}`).remove();
  };
  const unsubscribe = async () => {
    if (!('serviceWorker' in navigator)) return;
    const registration = await navigator.serviceWorker.getRegistration();
    const sub = registration && registration.pushManager && await registration.pushManager.getSubscription();
    if (sub) await sub.unsubscribe();
  };
  await Promise.race([Promise.allSettled([forget(), unsubscribe()]), timeout]);
  setDeviceSetupOpen(false);
  await firebase.auth().signOut();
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

// ── Account dialog ───────────────────────────────────────────────────────────
// Opens by itself the first time someone signs in on a device that can still
// have alerts turned on, and any time from the Account button.
function DeviceSetup() {
  const open = useDeviceSetupOpen();
  const { owners } = useOwners();
  const uid = memberId();
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState('');

  // Refresh the registration once per launch: browsers rotate tokens now and then.
  React.useEffect(() => {
    if (!uid) return;
    if (localStorage.getItem(SETUP_SEEN_KEY) !== uid && ['default', 'needs-install'].includes(pushStatus())) openDeviceSetup();
    const refresh = async () => {
      await saveDevice({ ownerId: uid });
      if (pushStatus() === 'granted') await registerPushToken();
    };
    refresh().catch(err => console.error('Could not refresh device registration', err));
  }, [uid]);

  if (!open || !uid) return null;

  const run = async (fn) => {
    setBusy(true);
    setMessage('');
    try { await fn(); } catch (err) { console.error(err); setMessage(`Something went wrong: ${err.message}`); }
    setBusy(false);
  };
  const close = () => {
    localStorage.setItem(SETUP_SEEN_KEY, uid);
    setMessage('');
    setDeviceSetupOpen(false);
  };
  const me = owners && owners[uid];

  const status = pushStatus();

  return (
    <div className="cal-overlay">
      <CalendarStyles />
      <div className="cal-sheet" role="dialog" aria-modal="true" aria-label="Account">
        <h2><OwnerBadge owner={me} /> {me ? me.name : 'Your account'}</h2>
        <p className="cal-hint">Signed in as {firebase.auth().currentUser.email}</p>

        {status === 'needs-install' && (
          <div className="cal-hint">
            <p><b>To get alerts on this iPhone</b>, add the app to your Home Screen:</p>
            <ol>
              <li>Open this page in Safari and tap <b>Share</b>.</li>
              <li>Tap <b>Add to Home Screen</b>, then <b>Add</b>.</li>
              <li>Open <b>Dashboard</b> from the Home Screen, sign in and turn on notifications.</li>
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
            <p className="cal-hint">Get alerts for events and tasks you're tagged in.</p>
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
          <button className="cal-btn" disabled={busy} onClick={() => run(signOutDevice)}>Sign out</button>
          <button className="cal-btn primary" onClick={close}>Done</button>
        </div>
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
