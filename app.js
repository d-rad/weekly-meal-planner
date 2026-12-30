// ── App ──────────────────────────────────────────────────────────────────────
// Root component. Owns the tab bar and renders whichever tab is active.
// To add a new tab later:
//   1. Add an entry to the TABS array below
//   2. Add a case in the renderTab() function

const TABS = [
  { id: 'meals',   label: '🍽️  Meals',   title: 'Weekly Meal Planner' },
  { id: 'weather',   label: '🌤️  Weather',  title: '7-Day Forecast' },
  { id: 'grocery',   label: '🛒  Groceries', title: 'Grocery List' },
  { id: 'calendar',  label: '📅  Calendar',  title: 'Family Calendar' },
];

function App() {
  // Tapping a notification opens "?tab=calendar&date=YYYY-MM-DD"
  const [launch] = React.useState(() => new URLSearchParams(window.location.search));
  const [activeTab, setActiveTab] = React.useState(
    TABS.some(t => t.id === launch.get('tab')) ? launch.get('tab') : 'meals');
  // A new object each time, so tapping a second alert for the same day still jumps to it
  const [calendarFocus, setCalendarFocus] = React.useState({ date: launch.get('date') || '' });

  React.useEffect(() => {
    if (window.location.search) window.history.replaceState(null, '', window.location.pathname);
    if (!('serviceWorker' in navigator)) return;
    navigator.serviceWorker.register('sw.js').catch(err => console.error('Service worker failed', err));
    // Sent by sw.js when a notification is tapped while the app is already open
    const onMessage = (e) => {
      if (!e.data || e.data.type !== 'open-calendar') return;
      setCalendarFocus({ date: e.data.date });
      setActiveTab('calendar');
    };
    navigator.serviceWorker.addEventListener('message', onMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onMessage);
  }, []);

  // ── Inject global nav styles once ────────────────────────────────────────
  React.useEffect(() => {
    const style = document.createElement('style');
    style.textContent = `
      * { box-sizing: border-box; }

      #app-root {
        display: flex;
        flex-direction: column;
        height: 100vh;
        overflow: hidden;
      }

      /* ── Nav bar ── */
      .app-navbar {
        display: flex;
        align-items: center;
        gap: 4px;
        background: #1e293b;
        padding: 0 16px;
        height: 52px;
        flex-shrink: 0;
        box-shadow: 0 2px 8px rgba(0,0,0,0.25);
        overflow-x: auto;
        scrollbar-width: none;
      }
      .app-navbar::-webkit-scrollbar { display: none; }

      .nav-brand {
        font-size: 17px;
        font-weight: 700;
        color: white;
        margin-right: 12px;
        white-space: nowrap;
        letter-spacing: -0.3px;
      }

      .nav-tab {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 6px 16px;
        border-radius: 8px;
        border: none;
        background: transparent;
        color: #94a3b8;
        font-size: 14px;
        font-weight: 500;
        cursor: pointer;
        white-space: nowrap;
        transition: background 0.15s, color 0.15s;
        font-family: sans-serif;
      }
      .nav-tab:hover {
        background: rgba(255,255,255,0.08);
        color: #e2e8f0;
      }
      .nav-tab.active {
        background: rgba(99,102,241,0.25);
        color: white;
        font-weight: 600;
      }
      .nav-tab.active::after {
        content: '';
        display: block;
        position: absolute;
        bottom: 0;
        left: 16px;
        right: 16px;
        height: 3px;
        background: #818cf8;
        border-radius: 3px 3px 0 0;
      }
      .nav-tab { position: relative; }

      /* ── Content area ── */
      .app-content {
        flex: 1;
        overflow-y: auto;
        overflow-x: hidden;
      }
    `;
    document.head.appendChild(style);
    return () => document.head.removeChild(style);
  }, []);

  const renderTab = () => {
    switch (activeTab) {
      case 'meals':   return <MealPlanner />;
      case 'weather': return <WeatherTab />;
      case 'grocery': return <GroceryTab />;
      case 'calendar': return <CalendarTab focus={calendarFocus} />;
      // Add cases here as you add more tabs
      default:        return <MealPlanner />;
    }
  };

  return (
    <div id="app-root">
      {/* ── Navigation bar ── */}
      <nav className="app-navbar">
        <span className="nav-brand">🏠 Dashboard</span>
        {TABS.map(tab => (
          <button
            key={tab.id}
            className={`nav-tab${activeTab === tab.id ? ' active' : ''}`}
            onClick={() => setActiveTab(tab.id)}
            title={tab.title}
          >
            {tab.label}
          </button>
        ))}
        <button className="nav-tab" onClick={openDeviceSetup} title="Account and notifications">👤  Account</button>
      </nav>

      {/* ── Active tab content ── */}
      <div className="app-content">
        {renderTab()}
      </div>

      {/* ── Account + notifications dialog ── */}
      <DeviceSetup />
    </div>
  );
}

// Nothing mounts (or touches the database) until a household member signs in.
ReactDOM.render(<AuthGate><App /></AuthGate>, document.getElementById('root'));
