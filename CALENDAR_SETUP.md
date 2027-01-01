# Login and calendar notifications setup

One-time setup, on a computer. **Do step 1 before merging to `main`**: once the
new site is live, nobody can get in without a login.

## 1. Logins for Madison and David

In the [Firebase console](https://console.firebase.google.com/project/weekly-meal-p):

1. **Turn on email logins**: Authentication → Sign-in method → Email/Password → Enable.
2. **Block public sign-ups**: Authentication → Settings → User actions → untick
   *Enable create (sign-up)*.
3. **Create the accounts**: Authentication → Users → Add user, once for Madison and
   once for David. Give each a long random password; they set their own with
   **Forgot password?** on the sign-in screen.
4. **Add them to the household**: copy each **User UID** from that list. In Realtime
   Database → Data, add this at the top level (next to `mealPlanner`, not inside it):

   ```
   members
     <Madison's User UID>: "Madison"
     <David's User UID>:   "David"
   ```

Now merge to `main` and check that you can both sign in and see your existing data.

### Then lock the database (this is what makes it private)

Until this step the login screen is only cosmetic: the data itself is still as open
as it was before. In Realtime Database → Rules, first save a copy of the current
rules, then replace them with the contents of `database.rules.json` and publish.
They only allow `members` and `mealPlanner`, so if another app shares this
database, add its rules back in.

Afterwards, close and reopen the app anywhere it was already open.

To add someone later, repeat steps 3 and 4. To remove someone, delete their
`members` entry and their account.

## 2. Prepare push notifications

1. **Upgrade to the Blaze plan.** Scheduled functions require it. A household's
   usage should stay within the free monthly allowances, but Blaze is billed by
   use, so add a budget alert under Google Cloud → Billing → Budgets.
2. **Create a Web Push key**: Project settings → Cloud Messaging → Web
   configuration → Web Push certificates → *Generate key pair*. Copy the key into
   `PUSH_VAPID_KEY` at the top of `notifications.js`, then commit and push.
   (It's a public key; committing it is fine.)

## 3. Deploy the function that sends the alerts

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
it again; Google is still switching on the services. `--only functions`
leaves your database rules alone; a plain `firebase deploy` also publishes
`database.rules.json`. Redeploy after changing anything in `functions/`.

## 4. On each iPhone (iOS 16.4 or later)

1. If the app is already on the Home Screen, delete that icon first.
2. Open the site in Safari → Share → **Add to Home Screen**.
3. Open **Dashboard** from the Home Screen and sign in.
4. Tap **Turn on notifications**, then **Allow**.
5. Tap **Send a test notification**. It arrives within a minute or two.

iPhones only allow web notifications for apps opened from the Home Screen. The
Home Screen app doesn't share storage with Safari, so you sign in once more there.

## Good to know

- Alerts go to whoever is signed in. Signing out stops alerts on that device.
- People added with the calendar's ⚙️ button (kids, say) can be tagged but have no
  login, so tag Madison or David too if someone should be alerted.
- Alerts are checked once a minute, so they can be up to about a minute late.
- Unfinished tasks can follow up hourly, daily or weekly until they're marked done.
  Hourly follow-ups pause from 10 PM to 7 AM (`QUIET_FROM` / `QUIET_UNTIL` in
  `functions/calendarCore.js`).
- All-day items alert at 9:00 AM (`ALL_DAY_ALERT_TIME` in `functions/calendarCore.js`).
- `functions/calendarCore.js` is used by both the website and the function. After
  changing it, push the site **and** redeploy the function.
- Tests: `cd functions && npm test`

## No alerts?

- Is the function running? Firebase console → Functions → `sendCalendarAlerts` → Logs.
- Is the phone registered? Realtime Database → `mealPlanner/calendar/devices` should
  have an entry with your User UID as `ownerId`, and a `token`.
- Is it allowed? iPhone Settings → Notifications → Dashboard, and check Focus modes.
