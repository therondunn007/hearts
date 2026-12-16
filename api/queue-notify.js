// Vercel serverless function: send a "a seat opened up" push notification
// to the first person waiting in a Hearts table's join queue.
// Called fire-and-forget by the driving host's client right after it writes
// a queueHold for that person. The Firebase service account JSON lives in
// the FIREBASE_SERVICE_ACCOUNT environment variable (set in the Vercel
// dashboard). It is never committed to the repo, and the key value never
// appears in logs or responses.
//
// Queue shape: heartsRooms/{code}/queue/{uid} = {name, ts} (first in line = lowest
// ts, uid tiebreak). Hold shape: heartsRooms/{code}/queueHold = {uid, seat, until}.
// Tokens shape: pushTokens/{uid}/{pushKey} = {token, at}.
// All responses are HTTP 200 JSON so the client never retries.
const admin = require('firebase-admin');

let app = null;
function getApp() {
  if (app) return app;
  if (!process.env.FIREBASE_SERVICE_ACCOUNT) throw new Error('FIREBASE_SERVICE_ACCOUNT not configured');
  const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  app = admin.initializeApp({
    credential: admin.credential.cert(sa),
    databaseURL: 'https://spades-multiplayer-65d6c-default-rtdb.firebaseio.com',
  });
  return app;
}


const HEARTS_ORIGIN = 'https://hearts-sandy-ten.vercel.app';
// Collect tokens for the given uids into a token -> [uid, key] map:
// dedupes a token saved under two uids/keys (uid rotation) so the phone
// buzzes once, keeps the address so dead tokens can be pruned, and skips
// tokens tagged for another game/origin (pushTokens is shared across
// every game on this Firebase project; untagged legacy entries are kept
// so existing registrations keep working until they re-register).
async function collectTokens(db, uids) {
  const byToken = new Map();
  for (const uid of uids) {
    const tokSnap = await db.ref('pushTokens/' + uid).get();
    if (!tokSnap.exists()) continue;
    const val = tokSnap.val();
    const entries = typeof val === 'string' ? [[null, val]]
      : (val && typeof val === 'object') ? Object.keys(val).map((k) => [k, val[k]]) : [];
    for (const [key, t] of entries) {
      const token = typeof t === 'string' ? t : (t && typeof t.token === 'string' ? t.token : null);
      if (!token) continue;
      if (t && typeof t === 'object') {
        if (t.game && t.game !== 'hearts') continue;
        if (t.origin && t.origin !== HEARTS_ORIGIN) continue;
      }
      if (!byToken.has(token)) byToken.set(token, [uid, key]);
    }
  }
  return byToken;
}
// Send, prune tokens FCM says are dead, and surface the first error code
// instead of a bare failed count.
async function sendAndPrune(db, byToken, message) {
  const tokens = [...byToken.keys()];
  const result = await admin.messaging().sendEachForMulticast({ ...message, tokens });
  const dead = [];
  (result.responses || []).forEach((r, i) => {
    const code = r.error && r.error.code;
    if (code === 'messaging/registration-token-not-registered' ||
        code === 'messaging/invalid-registration-token') {
      const [uid, key] = byToken.get(tokens[i]) || [];
      if (uid) dead.push(db.ref('pushTokens/' + uid + (key ? '/' + key : '')).remove().catch(() => {}));
    }
  });
  await Promise.all(dead);
  const firstErr = (result.responses || []).find((r) => r.error);
  return { sent: result.successCount, failed: result.failureCount, pruned: dead.length,
    ...(firstErr ? { reason: (firstErr.error && firstErr.error.code) || 'send error' } : {}) };
}

// Count human seats currently held. players node: heartsRooms/{code}/players/{seat}
// = {uid, name, ...}; be tolerant of a uid-keyed map too.
function playersCount(roomData) {
  const players = roomData.players || {};
  return Object.keys(players).length;
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  try {
    const body = req.body || {};
    const room = body.room;
    const uid = body.uid;
    if (!room || !uid) return res.status(200).json({ sent: 0, reason: 'bad-request' });

    const db = getApp().database();
    const roomSnap = await db.ref('heartsRooms/' + room).get();
    if (!roomSnap.exists()) return res.status(200).json({ sent: 0, reason: 'no-room' });
    const roomData = roomSnap.val();
    if (!roomData.meta) return res.status(200).json({ sent: 0, reason: 'no-room' });

    // The person being notified must actually be first in the queue.
    const queue = roomData.queue || {};
    const entries = Object.keys(queue)
      .map((k) => ({ uid: k, ts: (queue[k] && queue[k].ts) || 0 }))
      .sort((a, b) => (a.ts - b.ts) || (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0));
    if (!entries.length || entries[0].uid !== uid) {
      return res.status(200).json({ sent: 0, reason: 'not-first' });
    }

    // And a seat must genuinely be open/held for them: either the hold names
    // them and is still live, or a seat is actually free.
    const hold = roomData.queueHold || null;
    const tableSize = Number(roomData.meta.count) || 0;
    const heldSeatFree = hold && hold.seat != null &&
      !(roomData.players && roomData.players[String(hold.seat)]);
    const holdLive = hold && hold.uid === uid && Number(hold.until) > Date.now();
    const seatOpen = tableSize > 0 && playersCount(roomData) < tableSize && heldSeatFree;
    if (!holdLive && !seatOpen) {
      return res.status(200).json({ sent: 0, reason: 'no-seat' });
    }

    const code = roomData.meta.code || room;
    const url = 'https://hearts-sandy-ten.vercel.app/?room=' + code;

    const byToken = await collectTokens(db, [uid]);
    if (!byToken.size) return res.status(200).json({ sent: 0, reason: 'no-tokens' });
    const out = await sendAndPrune(db, byToken, {
      // Data-only on purpose: a notification payload is auto-displayed by
      // FCM in the background AND shown again by firebase-messaging-sw.js,
      // which buzzed players twice for one event. Title/body ride in data;
      // the service worker shows the single notification.
      data: { title: 'A seat opened at your table', body: 'Tap to take your seat.', room: code, url, type: 'queue', tag: 'hearts-queue' },
    });
    return res.status(200).json(out);
  } catch (e) {
    console.error('queue-notify error', e && e.message ? e.message : e);
    return res.status(500).json({ error: 'queue-notify failed: ' + ((e && (e.code || e.message)) || 'unknown') });
  }
};
