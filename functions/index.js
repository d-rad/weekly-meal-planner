// Cloud Function: once a minute, push any calendar alerts that are due.
// Deploy with `firebase deploy --only functions` (see CALENDAR_SETUP.md).

const { onSchedule } = require('firebase-functions/v2/scheduler');
const { initializeApp } = require('firebase-admin/app');
const { getDatabase } = require('firebase-admin/database');
const { getMessaging } = require('firebase-admin/messaging');
const { sendDueAlerts } = require('./sender');

initializeApp({ databaseURL: 'https://weekly-meal-p-default-rtdb.firebaseio.com' });

exports.sendCalendarAlerts = onSchedule(
  { schedule: 'every 1 minutes', region: 'us-central1', maxInstances: 1, memory: '256MiB', timeoutSeconds: 50 },
  async () => {
    const count = await sendDueAlerts({ db: getDatabase(), messaging: getMessaging() });
    if (count) console.log(`Sent ${count} notification(s)`);
  }
);
