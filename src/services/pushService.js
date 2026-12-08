// Sends "trip assigned"/"trip cancelled" push alerts to the driver app via
// Firebase Cloud Messaging. Guarded to no-op (not throw) when Firebase isn't
// configured yet or a driver has no registered device — mirrors
// woglo-backend/services/pushService.js's pattern exactly, including reusing
// the SAME Firebase project (woglo-8a713) the vendor/customer apps already
// use, so FIREBASE_SERVICE_ACCOUNT can be the identical value across all
// three backends rather than a new credential per service.
let admin = null;
let initFailed = false;

function getAdmin() {
  if (admin || initFailed) return admin;
  try {
    // Accept either a path to the service-account JSON file, or the JSON
    // itself inline in the env var — Cloud Run env vars are easier to set
    // as a single string than to mount a file.
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
    if (!raw) {
      initFailed = true;
      return null;
    }
    const firebaseAdmin = require('firebase-admin');
    const serviceAccount = raw.trim().startsWith('{')
      ? JSON.parse(raw)
      : require(raw);
    // firebase-admin v12+ dropped the old admin.credential.cert(...)
    // namespace in favor of a flat top-level export — admin.credential is
    // undefined on the installed v14.x, which would throw on every single
    // init attempt here and silently disable push with no visible failure
    // beyond this one console.warn (see the catch below).
    firebaseAdmin.initializeApp({
      credential: firebaseAdmin.cert(serviceAccount),
    });
    admin = firebaseAdmin;
    return admin;
  } catch (err) {
    console.warn('Firebase admin init failed — push notifications disabled:', err.message);
    initFailed = true;
    return null;
  }
}

async function sendPush(fcmToken, { title, body, data = {} }) {
  const fcm = getAdmin();
  if (!fcm || !fcmToken) return false;

  try {
    // Same v12+ modular-API split as admin.cert() above — admin.messaging()
    // no longer exists on the top-level export either; it moved to its own
    // entry point (getMessaging(), defaults to the app initializeApp()
    // registered above when called with no argument).
    const { getMessaging } = require('firebase-admin/messaging');
    await getMessaging().send({
      token: fcmToken,
      notification: { title, body },
      data,
      android: {
        priority: 'high',
        notification: {
          // Must match the driver app's AndroidNotificationChannel id
          // (firebase_messaging_service.dart) and the manifest's
          // default_notification_channel_id.
          channelId: 'trip_alerts',
          // Name of res/raw/trip_alert.wav (no extension) — a 30s custom
          // alert tone, replacing the stock system sound so a trip alert is
          // actually noticeable. Played once by the OS (same cap as iOS
          // below); unlike the vendor app this isn't looped by a foreground
          // service, since that wasn't asked for here.
          sound: 'trip_alert',
          priority: 'max',
          visibility: 'public',
        },
      },
      apns: {
        payload: {
          aps: {
            // trip_alert.caf, bundled in Runner — Apple's hard cap on a
            // push sound is 30s played once, which this matches exactly.
            sound: 'trip_alert.caf',
            'content-available': 1,
          },
        },
      },
    });
    return true;
  } catch (err) {
    console.warn(`FCM push failed for token ${fcmToken}:`, err.message);
    return false;
  }
}

/// A new trip was just assigned to this driver by a vendor.
async function sendTripAssignedAlert(fcmToken, { bookingId, message }) {
  return sendPush(fcmToken, {
    title: 'New Trip Assigned',
    body: message || 'You have been assigned a new trip.',
    data: { type: 'trip_assigned', bookingId: bookingId ? bookingId.toString() : '' },
  });
}

/// A trip already assigned to this driver was just cancelled.
async function sendTripCancelledAlert(fcmToken, { bookingId, who, cancellationReason }) {
  const body = cancellationReason
    ? `Your trip was cancelled by ${who}: ${cancellationReason}`
    : `Your trip was cancelled by ${who}.`;
  return sendPush(fcmToken, {
    title: 'Trip Cancelled',
    body,
    data: { type: 'trip_cancelled', bookingId: bookingId ? bookingId.toString() : '' },
  });
}

module.exports = { sendTripAssignedAlert, sendTripCancelledAlert };
