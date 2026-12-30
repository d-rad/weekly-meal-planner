// ── Sign-in ──────────────────────────────────────────────────────────────────
// Nothing in the app loads until someone signs in with a household account.
//
// Accounts are created in the Firebase console, never from the app. Being signed
// in isn't enough: the account's User UID must also be listed in the database as
//   members/{uid} = "First name"
// Only the console can write that list; database.rules.json enforces it.
//
// A member's calendar owner id IS their account uid, so there's nothing to pick.

const memberId = () => (firebase.auth().currentUser || {}).uid;

const signInError = (err) => {
  const text = `${err.code} ${err.message}`;
  if (/network-request-failed/.test(text)) return "Can't connect. Check your internet connection.";
  if (/too-many-requests/.test(text)) return 'Too many attempts. Wait a few minutes or reset your password.';
  if (/user-disabled/.test(text)) return 'This account has been turned off.';
  if (/invalid-email/.test(text)) return "That email address doesn't look right.";
  // This SDK version reports some wrong passwords as "internal-error".
  if (/wrong-password|user-not-found|invalid-credential|INVALID_LOGIN_CREDENTIALS/i.test(text)) return 'Wrong email or password.';
  return `Couldn't sign in: ${err.message}`;
};

// Every member gets a calendar owner, so people can be tagged before they've
// ever signed in themselves.
const ensureMemberOwners = (members) => Promise.all(Object.keys(members).map((uid, i) =>
  calendarRef(`owners/${uid}`).transaction(cur => (cur === null
    ? { name: String(members[uid]), color: OWNER_COLORS[i % OWNER_COLORS.length] } : undefined))));

const MembersContext = React.createContext({});

function AuthGate({ children }) {
  const [user, setUser] = React.useState(undefined);       // undefined = still checking
  const [members, setMembers] = React.useState(null);
  const [problem, setProblem] = React.useState(null);      // 'not-member' | 'failed'
  const [attempt, setAttempt] = React.useState(0);

  React.useEffect(() => firebase.auth().onAuthStateChanged(u => {
    setMembers(null);
    setProblem(null);
    setUser(u);
  }), []);

  const uid = user && user.uid;
  React.useEffect(() => {
    if (!uid) return;
    setProblem(null);
    const ref = firebase.database().ref('members');
    const cb = ref.on('value', s => {
      const list = s.val() || {};
      if (!list[uid]) { setMembers(null); setProblem('not-member'); return; }
      setProblem(null);
      setMembers(list);
      ensureMemberOwners(list).catch(err => console.error('Could not add members to the calendar', err));
    }, err => {
      setMembers(null);
      setProblem(/permission/i.test(`${err.code} ${err.message}`) ? 'not-member' : 'failed');
    });
    return () => ref.off('value', cb);
  }, [uid, attempt]);

  if (user && members) {
    return <MembersContext.Provider value={members} key={uid}>{children}</MembersContext.Provider>;
  }

  return (
    <div className="auth-page">
      <CalendarStyles />
      <style>{`
        .auth-page { min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 16px; background: #1e293b; }
        .auth-page * { box-sizing: border-box; }
        .auth-page .cal-sheet { max-width: 380px; border-radius: 18px; }
        .auth-page h1 { font-size: 22px; margin: 0 0 16px; text-align: center; }
        .auth-uid { display: block; padding: 10px; background: #f1f5f9; border-radius: 8px; overflow-wrap: anywhere; user-select: all; }
      `}</style>
      <main className="cal-sheet">
        <h1>🏠 Dashboard</h1>
        {user === null && <LoginForm />}
        {(user === undefined || (user && !problem)) && <p className="cal-empty">Loading…</p>}
        {user && problem && (
          <React.Fragment>
            {problem === 'not-member' ? (
              <div className="cal-hint">
                <p>You're signed in as <b>{user.email}</b>, but this account hasn't been added to the household.</p>
                <p>In the Firebase console, add this User UID under <b>members</b>:</p>
                <code className="auth-uid">{uid}</code>
              </div>
            ) : <p className="cal-error">Couldn't load your account.</p>}
            <div className="cal-actions">
              <button className="cal-btn" onClick={() => firebase.auth().signOut()}>Sign out</button>
              <button className="cal-btn primary" onClick={() => setAttempt(attempt + 1)}>Try again</button>
            </div>
          </React.Fragment>
        )}
      </main>
    </div>
  );
}

function LoginForm() {
  const [email, setEmail] = React.useState('');
  const [password, setPassword] = React.useState('');
  const [error, setError] = React.useState('');
  const [info, setInfo] = React.useState('');
  const [busy, setBusy] = React.useState(false);

  const submit = async (e) => {
    e.preventDefault();
    setError('');
    setInfo('');
    if (!email.trim() || !password) { setError('Enter your email and password.'); return; }
    setBusy(true);
    try {
      await firebase.auth().signInWithEmailAndPassword(email.trim(), password);
    } catch (err) {
      setError(signInError(err));
      setBusy(false);
    }
  };

  const reset = async () => {
    setError('');
    setInfo('');
    if (!email.trim()) { setError('Enter your email above first.'); return; }
    setBusy(true);
    try {
      await firebase.auth().sendPasswordResetEmail(email.trim());
    } catch (err) {
      if (!/user-not-found/.test(err.code)) { setError(signInError(err)); setBusy(false); return; }
    }
    setInfo('If that account exists, a reset link is on its way. Check your spam folder too.');
    setBusy(false);
  };

  return (
    <form onSubmit={submit} noValidate>
      <label className="cal-field"><span>Email</span>
        <input className="cal-input" type="email" autoComplete="username" autoCapitalize="none"
          value={email} onChange={e => setEmail(e.target.value)} /></label>
      <label className="cal-field"><span>Password</span>
        <input className="cal-input" type="password" autoComplete="current-password"
          value={password} onChange={e => setPassword(e.target.value)} /></label>
      {error && <p className="cal-error" role="alert">{error}</p>}
      {info && <p className="cal-hint" role="status">{info}</p>}
      <div className="cal-stack">
        <button className="cal-btn primary" disabled={busy}>{busy ? 'Please wait…' : 'Sign in'}</button>
        <button type="button" className="cal-btn" disabled={busy} onClick={reset}>Forgot password?</button>
      </div>
    </form>
  );
}
