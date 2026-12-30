# Calendar notifications setup

The calendar page works as soon as it's deployed. Push notifications need the
one-time setup below (about 15 minutes, on a computer).

## 1. Firebase console (project `weekly-meal-p`)

1. **Upgrade to the Blaze plan.** Scheduled functions require it. A household's
   usage should stay within the free monthly allowances, but Blaze is billed by
   use, so add a budget alert under Google Cloud → Billing → Budgets.
2. **Create a Web Push key**: Project settings → Cloud Messaging → Web
   configuration → Web Push certificates → *Generate key pair*. Copy the key into
   `PUSH_VAPID_KEY` at the top of `notifications.js`, then commit and push.
   (It's a public key; committing it is fine.)

## 2. Deploy the function that sends the alerts

From a clone of this repo, with Node 22 installed:

```bash
npm install -g firebase-tools
```

```bash
firebase login
```

```bash
cd functions && npm install && cd ..
```

```bash
firebase deploy --only functions
```

If the first deploy fails with a permissions message, wait a few minutes and run
it again; Google is still switching on the services. This never touches your
database rules or data. Redeploy after changing anything in `functions/`.

## 3. On each iPhone (iOS 16.4 or later)

1. If the app is already on the Home Screen, delete that icon first.
2. Open the site in Safari → Share → **Add to Home Screen**.
3. Open **Dashboard** from the Home Screen and pick your name.
4. Tap **Turn on notifications**, then **Allow**.
5. Tap **Send a test notification**. It arrives within a minute or two.

iPhones only allow web notifications for apps opened from the Home Screen. The
Home Screen app doesn't share storage with Safari, so it asks for your name again.

## Good to know

- To change whose phone it is, tap your initial at the top of the calendar.
- Alerts are checked once a minute, so they can be up to about a minute late.
- All-day items alert at 9:00 AM (`ALL_DAY_ALERT_TIME` in `functions/calendarCore.js`).
- `functions/calendarCore.js` is used by both the website and the function. After
  changing it, push the site **and** redeploy the function.
- Tests: `cd functions && npm test`

## No alerts?

- Is the function running? Firebase console → Functions → `sendCalendarAlerts` → Logs.
- Is the phone registered? Realtime Database → `mealPlanner/calendar/devices` should
  have an entry with your `ownerId` and a `token`.
- Is it allowed? iPhone Settings → Notifications → Dashboard, and check Focus modes.
