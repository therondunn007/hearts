// Vercel serverless function: send a "someone joined your table" push
// notification to the other players seated at a Hearts table.
// Called by the joining player's client right after they take a seat.
// The Firebase service account JSON lives in the FIREBASE_SERVICE_ACCOUNT
// environment variable (set in the Vercel dashboard). It is never committed
// to the repo, and the key value never appears in logs or responses.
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

// players node shape: heartsRooms/{code}/players/{seat} = {uid, name, ...}
// Be tolerant: also accept a uid-keyed map.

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

function seatedUids(roomData) {
  const players = roomData.players || {};
  const uids = [];
  for (const key of Object.keys(players)) {
    const p = players[key];
    if (p && typeof p === 'object' && typeof p.uid === 'string') uids.push(p.uid);
    else if (p && typeof p === 'object' && typeof p.name === 'string') uids.push(key);
    else if (typeof p === 'string') uids.push(p);
  }
  return uids;
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  try {
    const body = req.body || {};
    const room = body.room;
    const joinerUid = body.joinerUid;
    const joinerName = body.joinerName;
    if (!room || !joinerUid) return res.status(400).json({ error: 'room and joinerUid required' });

    const db = getApp().database();
    const roomSnap = await db.ref('heartsRooms/' + room).get();
    if (!roomSnap.exists()) return res.status(404).json({ error: 'no such room' });
    const roomData = roomSnap.val();

    // The caller must actually be seated at this table, or nobody can spam
    // notifications at strangers by guessing room codes.
    const uids = seatedUids(roomData);
    if (!uids.includes(joinerUid)) return res.status(403).json({ error: 'joiner is not seated at this table' });

    const code = (roomData.meta && roomData.meta.code) || room;
    const url = 'https://hearts-sandy-ten.vercel.app/?room=' + code;
    const name = String(joinerName || 'Someone').slice(0, 40);

    const byToken = await collectTokens(db, uids.filter((uid) => uid !== joinerUid));
    if (!byToken.size) return res.status(200).json({ sent: 0, reason: 'no tokens for other players' });
    const out = await sendAndPrune(db, byToken, {
      // Data-only on purpose: a notification payload is auto-displayed by
      // FCM in the background AND shown again by firebase-messaging-sw.js,
      // which buzzed players twice for one event. Title/body ride in data;
      // the service worker shows the single notification.
      data: { title: name + ' joined your table', body: 'Tap to jump in.', room: code, url, type: 'join', joinerName: name, tag: 'hearts-table-join' },
    });
    return res.status(200).json(out);
  } catch (e) {
    console.error('notify error', e && e.message ? e.message : e);
    return res.status(500).json({ error: 'notify failed: ' + ((e && (e.code || e.message)) || 'unknown') });
  }
};
