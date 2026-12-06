const express = require('express');
const path = require('path');
const crypto = require('crypto');

const app = express();

// ---------- Protections de base ----------
app.disable('x-powered-by');              // ne pas dire au monde entier qu'on utilise Express
app.set('trust proxy', 1);                // Railway est devant le serveur : on lit la vraie adresse IP du joueur
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',                       // le navigateur ne devine pas le type des fichiers
    'X-Frame-Options': 'DENY',                                 // personne ne peut afficher SnapBook dans un faux site
    'Referrer-Policy': 'strict-origin-when-cross-origin',      // les autres sites ne voient pas les adresses internes
    'Permissions-Policy': 'geolocation=(), microphone=()',     // l'appli n'a pas besoin du micro ni de la position
    'Strict-Transport-Security': 'max-age=31536000'            // toujours en https
  });
  next();
});

// Limite le nombre d'appels par adresse IP, pour éviter les abus et protéger les clés (Twitch, football, IA)
function rateLimit(max, perMs = 60000) {
  const hits = new Map();
  setInterval(() => hits.clear(), perMs).unref();
  return (req, res, next) => {
    const k = req.ip + ' ' + req.originalUrl.split('?')[0], n = (hits.get(k) || 0) + 1;
    hits.set(k, n);
    if (n > max) return res.status(429).json({ error: 'Trop de demandes, attends une minute.' });
    next();
  };
}
app.use('/api/assistant', rateLimit(10));     // l'assistant IA coûte de l'argent : 10 questions par minute maximum
app.use('/api/prono', rateLimit(30));
app.use('/api/notify', rateLimit(60));
app.use('/api/vod', rateLimit(20));
app.use(['/api/twitch', '/api/foot', '/api/standings'], rateLimit(120));

const TWITCH_ID = process.env.TWITCH_CLIENT_ID || '';
const TWITCH_SECRET = process.env.TWITCH_CLIENT_SECRET || '';

// Donne les clés publiques Supabase à la page (jamais la clé secrète !)
app.get('/config.js', (req, res) => {
  const config = {
    url: process.env.SUPABASE_URL || '',
    key: process.env.SUPABASE_ANON_KEY || '',
    premiumLink: process.env.STRIPE_PAYMENT_LINK || '',
    premiumPrice: process.env.PREMIUM_PRICE || '5,99 €/mois',
    adFile: process.env.AD_FILE || 'pub.mp4',
    adLink: process.env.AD_LINK || '',
    portalLink: process.env.STRIPE_PORTAL_LINK || '',
    vapidPublic: process.env.VAPID_PUBLIC_KEY || ''
  };
  res.type('application/javascript').send('window.SNAPBOOK_CONFIG = ' + JSON.stringify(config) + ';');
});

// ---------- Premium : webhook Stripe ----------
// Stripe prévient le serveur quand un joueur s'abonne ou résilie.
const STRIPE_WH_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';
const SB_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || '';

function verifyStripe(raw, header, secret) {
  if (!header || !secret) return false;
  let t = null; const sigs = [];
  for (const part of header.split(',')) {
    const [k, v] = part.split('=');
    if (k === 't') t = v; else if (k === 'v1') sigs.push(v);
  }
  if (!t || !sigs.length) return false;
  if (Math.abs(Date.now() / 1000 - Number(t)) > 600) return false;       // 10 min max
  const expected = crypto.createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
  return sigs.some(s => s.length === expected.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(expected)));
}

async function setPremium(filter, values) {
  const headers = { apikey: SB_SERVICE_KEY, 'Content-Type': 'application/json', Prefer: 'return=minimal' };
  if (SB_SERVICE_KEY.startsWith('eyJ')) headers.Authorization = 'Bearer ' + SB_SERVICE_KEY;
  const r = await fetch(`${process.env.SUPABASE_URL}/rest/v1/profiles?${filter}`, {
    method: 'PATCH', headers, body: JSON.stringify(values)
  });
  if (!r.ok) throw new Error('Supabase ' + r.status + ' ' + (await r.text()));
}

app.post('/api/stripe-webhook', express.raw({ type: '*/*' }), async (req, res) => {
  const raw = req.body.toString('utf8');
  if (!verifyStripe(raw, req.get('stripe-signature'), STRIPE_WH_SECRET)) return res.status(400).send('Signature invalide');
  let event; try { event = JSON.parse(raw); } catch { return res.status(400).send('JSON invalide'); }
  const o = event.data?.object || {};
  try {
    if (event.type === 'checkout.session.completed' && o.client_reference_id) {
      const uid = String(o.client_reference_id);
      if (/^[0-9a-f-]{36}$/i.test(uid)) {
        await setPremium(`id=eq.${uid}`, { is_premium: true, stripe_customer: o.customer || null });
        console.log('Premium activé pour', uid);
      }
    } else if (event.type === 'customer.subscription.deleted' && o.customer) {
      await setPremium(`stripe_customer=eq.${encodeURIComponent(o.customer)}`, { is_premium: false });
      console.log('Premium arrêté pour le client', o.customer);
    } else if (event.type === 'customer.subscription.updated' && o.customer) {
      const active = ['active', 'trialing'].includes(o.status);
      await setPremium(`stripe_customer=eq.${encodeURIComponent(o.customer)}`, { is_premium: active });
    }
    res.json({ received: true });
  } catch (e) {
    console.error('Webhook Stripe :', e.message);
    res.status(500).send('Erreur');
  }
});

// ---------- Notifications sur le téléphone (Web Push) ----------
const VAPID_PUBLIC = process.env.VAPID_PUBLIC_KEY || '';
const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY || '';
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:contact@snapbook.app';
const hmac = (k, d) => crypto.createHmac('sha256', k).update(d).digest();

function sbHeaders(extra = {}) {
  const h = { apikey: SB_SERVICE_KEY, 'Content-Type': 'application/json', ...extra };
  if (SB_SERVICE_KEY.startsWith('eyJ')) h.Authorization = 'Bearer ' + SB_SERVICE_KEY;
  return h;
}
async function sbGet(pathQuery) {
  const r = await fetch(`${process.env.SUPABASE_URL}/rest/v1/${pathQuery}`, { headers: sbHeaders() });
  if (!r.ok) throw new Error('Supabase ' + r.status + ' ' + (await r.text()));
  return r.json();
}
async function sbDelete(pathQuery) {
  await fetch(`${process.env.SUPABASE_URL}/rest/v1/${pathQuery}`, { method: 'DELETE', headers: sbHeaders({ Prefer: 'return=minimal' }) });
}

// Chiffrement du message (norme RFC 8291, aes128gcm)
function encryptPush(payload, p256dh, auth) {
  const uaPub = Buffer.from(p256dh, 'base64url'), authSecret = Buffer.from(auth, 'base64url');
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const asPub = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPub);
  const salt = crypto.randomBytes(16);
  const ikm = hmac(hmac(authSecret, shared), Buffer.concat([Buffer.from('WebPush: info\0'), uaPub, asPub, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01', 'binary')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01', 'binary')).subarray(0, 12);
  const c = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ct = Buffer.concat([c.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPub.length]), asPub, ct]);
}
// Signature VAPID (JWT ES256)
let vapidKey = null;
function vapidJwt(audience) {
  if (!vapidKey) {
    const pub = Buffer.from(VAPID_PUBLIC, 'base64url');
    vapidKey = crypto.createPrivateKey({ format: 'jwk', key: {
      kty: 'EC', crv: 'P-256', d: VAPID_PRIVATE,
      x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33, 65).toString('base64url') } });
  }
  const enc = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const data = enc({ typ: 'JWT', alg: 'ES256' }) + '.' + enc({ aud: audience, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: VAPID_SUBJECT });
  const sig = crypto.sign('sha256', Buffer.from(data), { key: vapidKey, dsaEncoding: 'ieee-p1363' });
  return data + '.' + sig.toString('base64url');
}
async function sendPush(sub, message) {
  const url = new URL(sub.endpoint);
  const r = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'high',
      Authorization: `vapid t=${vapidJwt(url.origin)}, k=${VAPID_PUBLIC}`
    },
    body: encryptPush(JSON.stringify(message), sub.p256dh, sub.auth)
  });
  if (r.status === 404 || r.status === 410) await sbDelete(`push_subs?endpoint=eq.${encodeURIComponent(sub.endpoint)}`);
  else if (!r.ok) console.error('Push refusé', r.status, await r.text());
}
async function pushTo(userId, message) {
  const subs = await sbGet(`push_subs?user_id=eq.${userId}&select=endpoint,p256dh,auth`);
  await Promise.all(subs.map(s => sendPush(s, message).catch(e => console.error('Push :', e.message))));
}
async function userFromToken(token) {
  const r = await fetch(`${process.env.SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: process.env.SUPABASE_ANON_KEY || '', Authorization: 'Bearer ' + token }
  });
  if (!r.ok) return null;
  return (await r.json()).id || null;
}
const sentNotifs = new Map();   // anti-doublon
app.post('/api/notify', express.json({ limit: '2kb' }), async (req, res) => {
  if (!VAPID_PUBLIC || !VAPID_PRIVATE || !SB_SERVICE_KEY) return res.json({ ok: false, reason: 'non configuré' });
  try {
    const uid = await userFromToken(String(req.get('authorization') || '').replace(/^Bearer /, ''));
    if (!uid) return res.status(401).json({ ok: false });
    const kind = req.body?.kind, id = Number(req.body?.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ ok: false });
    const name = async u => ((await sbGet(`profiles?id=eq.${u}&select=username`))[0] || {}).username || 'Un joueur';
    let to = null, msg = null, key = '';
    if (kind === 'duel') {
      const d = (await sbGet(`duels?id=eq.${id}&select=*`))[0];
      if (!d) return res.json({ ok: false });
      if (d.status === 'pending' && d.player_a === uid) {
        to = d.player_b; key = `duel:${id}:pending`;
        msg = { title: '⚔️ Nouveau défi !', body: `${await name(uid)} te défie · ${d.console} · ${d.game} · mise ${d.stake}`, tag: 'duel-' + id };
      } else if (d.status === 'live' && d.player_b === uid) {
        to = d.player_a; key = `duel:${id}:live`;
        msg = { title: '✅ Défi accepté !', body: `${await name(uid)} a accepté ton défi. Le match commence !`, tag: 'duel-' + id };
      }
    } else if (kind === 'msg') {
      const m = (await sbGet(`messages?id=eq.${id}&select=*`))[0];
      if (m && m.sender === uid && m.recipient) {
        to = m.recipient; key = `msg:${id}`;
        msg = { title: `💬 ${await name(uid)}`, body: m.body.length > 120 ? m.body.slice(0, 120) + '…' : m.body, tag: 'msg-' + uid };
      }
    }
    if (kind === 'tournament') {
      const t = (await sbGet(`tournaments?id=eq.${id}&select=*`))[0];
      const inT = t && (await sbGet(`tournament_players?tournament_id=eq.${id}&user_id=eq.${uid}&select=user_id`)).length;
      if (!inT) return res.json({ ok: false });
      const jobs = [];
      if (t.status === 'finished' && !sentNotifs.has(`t:${id}:end`)) {
        sentNotifs.set(`t:${id}:end`, Date.now());
        const ps = await sbGet(`tournament_players?tournament_id=eq.${id}&select=user_id`);
        const w = await name(t.winner);
        ps.forEach(p => jobs.push(pushTo(p.user_id, { title: '🏁 Tournoi terminé', body: `${w} remporte « ${t.name} » ! Règle ta mise dans Comptes si tu as perdu.`, tag: 't-' + id, url: '/' })));
      }
      const pend = await sbGet(`duels?tournament_id=eq.${id}&status=eq.pending&select=id,player_a,player_b`);
      for (const d of pend) {
        if (sentNotifs.has(`t:duel:${d.id}`)) continue;
        sentNotifs.set(`t:duel:${d.id}`, Date.now());
        const [na, nb] = [await name(d.player_a), await name(d.player_b)];
        jobs.push(pushTo(d.player_a, { title: '🏆 Match de tournoi prêt', body: `Contre ${nb} · « ${t.name} »`, tag: 'duel-' + d.id, url: '/' }));
        jobs.push(pushTo(d.player_b, { title: '🏆 Match de tournoi prêt', body: `Contre ${na} · touche « Je suis prêt » dans SnapBook`, tag: 'duel-' + d.id, url: '/' }));
      }
      await Promise.all(jobs);
      return res.json({ ok: true, sent: jobs.length > 0 });
    }
    if (kind === 'rdv') {
      const d = (await sbGet(`match_dates?id=eq.${id}&select=*`))[0];
      if (!d) return res.json({ ok: false });
      const t = new Date(d.at).toLocaleString('fr-FR', { weekday: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Paris' });
      if (d.status === 'pending' && d.from_user === uid && !sentNotifs.has(`rdv:${id}:p`)) {
        sentNotifs.set(`rdv:${id}:p`, Date.now());
        await pushTo(d.to_user, { title: '📅 Proposition de match', body: `${await name(uid)} te propose un match ${t} · ${d.console} · ${d.game}`, tag: 'rdv-' + id, url: '/' });
      } else if (d.status === 'accepted' && d.to_user === uid && !sentNotifs.has(`rdv:${id}:a`)) {
        sentNotifs.set(`rdv:${id}:a`, Date.now());
        await pushTo(d.from_user, { title: '✅ Rendez-vous accepté', body: `${await name(uid)} sera là ${t}. Rappel 10 min avant !`, tag: 'rdv-' + id, url: '/' });
      }
      return res.json({ ok: true });
    }
    if (kind === 'feedback') {
      const f = (await sbGet(`feedback?user_id=eq.${uid}&select=id,category,message&order=created_at.desc&limit=1`))[0];
      if (f && !sentNotifs.has(`fb:${f.id}`)) {
        sentNotifs.set(`fb:${f.id}`, Date.now());
        const admins = await sbGet('profiles?is_admin=eq.true&select=id');
        const label = { avis: '💬 Nouvel avis', idee: '💡 Nouvelle idée', bug: '🐞 Bug signalé' }[f.category] || '⭐ Nouvel avis';
        const who = await name(uid);
        await Promise.all(admins.map(a => pushTo(a.id, { title: label, body: `${who} : ${f.message.slice(0, 100)}`, tag: 'fb', url: '/' })));
      }
      return res.json({ ok: true });
    }
    if (!to || sentNotifs.has(key)) return res.json({ ok: true, sent: false });
    sentNotifs.set(key, Date.now());
    if (sentNotifs.size > 5000) sentNotifs.clear();
    await pushTo(to, { ...msg, url: '/' });
    res.json({ ok: true, sent: true });
  } catch (e) {
    console.error('Notify :', e.message);
    res.status(500).json({ ok: false });
  }
});

// ---------- Vérification automatique Twitch ----------
// Dit si chaque joueur est bien en direct et s'il joue à FIFA / EA FC
let token = null, tokenExp = 0;
const cache = new Map();

async function twitchToken() {
  if (token && Date.now() < tokenExp) return token;
  const r = await fetch(
    `https://id.twitch.tv/oauth2/token?client_id=${encodeURIComponent(TWITCH_ID)}&client_secret=${encodeURIComponent(TWITCH_SECRET)}&grant_type=client_credentials`,
    { method: 'POST' }
  );
  const j = await r.json();
  if (!j.access_token) throw new Error('Clés Twitch invalides');
  token = j.access_token;
  tokenExp = Date.now() + (j.expires_in - 120) * 1000;
  return token;
}

app.get('/api/twitch', async (req, res) => {
  if (!TWITCH_ID || !TWITCH_SECRET) return res.json({ enabled: false });
  const logins = String(req.query.logins || '')
    .split(',').map(s => s.trim().toLowerCase())
    .filter(s => /^[a-z0-9_]{3,25}$/.test(s)).slice(0, 10);
  if (!logins.length) return res.json({ enabled: true, live: {} });

  const key = logins.slice().sort().join(',');
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < 20000) return res.json(hit.data);

  try {
    const t = await twitchToken();
    const r = await fetch('https://api.twitch.tv/helix/streams?' + logins.map(l => 'user_login=' + l).join('&'), {
      headers: { 'Client-ID': TWITCH_ID, Authorization: 'Bearer ' + t }
    });
    if (r.status === 401) { token = null; throw new Error('Jeton Twitch expiré'); }
    const j = await r.json();
    const live = {};
    logins.forEach(l => { live[l] = null; });
    (j.data || []).forEach(s => {
      const game = s.game_name || '';
      live[s.user_login.toLowerCase()] = {
        game,
        title: s.title || '',
        isFifa: /fifa|\bfc\b|ea sports/i.test(game),
        started: s.started_at
      };
    });
    const data = { enabled: true, live };
    cache.set(key, { t: Date.now(), data });
    res.json(data);
  } catch (e) {
    res.status(502).json({ enabled: true, error: e.message });
  }
});

// ---------- Rediffusions Twitch d'un match (preuve vidéo pour les litiges) ----------
const durSec = d => { const m = String(d || '').match(/(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/) || []; return (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0); };
const tParam = s => { s = Math.max(0, Math.floor(s)); return `${Math.floor(s / 3600)}h${Math.floor(s % 3600 / 60)}m${s % 60}s`; };
app.get('/api/vod', async (req, res) => {
  if (!TWITCH_ID || !TWITCH_SECRET || !SB_SERVICE_KEY) return res.json({ enabled: false });
  try {
    const uid = await userFromToken(String(req.get('authorization') || '').replace(/^Bearer /, ''));
    if (!uid) return res.status(401).json({ error: 'Connexion requise' });
    const id = Number(req.query.duel);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Match inconnu' });
    const d = (await sbGet(`duels?id=eq.${id}&select=*`))[0];
    if (!d) return res.status(404).json({ error: 'Match introuvable' });
    const meP = (await sbGet(`profiles?id=eq.${uid}&select=is_admin`))[0] || {};
    if (!meP.is_admin && uid !== d.player_a && uid !== d.player_b) return res.status(403).json({ error: 'Accès refusé' });
    const t = await twitchToken();
    const tw = { headers: { 'Client-ID': TWITCH_ID, Authorization: 'Bearer ' + t } };
    const out = [];
    for (const side of ['a', 'b']) {
      const pid = side === 'a' ? d.player_a : d.player_b;
      const prof = (await sbGet(`profiles?id=eq.${pid}&select=username,twitch`))[0];
      const entry = { side, username: prof?.username || '?', twitch: prof?.twitch || '', start: null, end: null };
      out.push(entry);
      if (!prof?.twitch || !d.started_at) continue;
      const u = await (await fetch(`https://api.twitch.tv/helix/users?login=${encodeURIComponent(prof.twitch)}`, tw)).json();
      const tid = u.data?.[0]?.id; if (!tid) continue;
      const v = await (await fetch(`https://api.twitch.tv/helix/videos?user_id=${tid}&type=archive&first=20`, tw)).json();
      const start = new Date(d.started_at).getTime();
      const rep = d[`rep_${side}_at`] || d.ended_at;
      for (const vid of v.data || []) {
        const c = new Date(vid.created_at).getTime(), len = durSec(vid.duration) * 1000;
        if (start >= c - 5 * 60000 && start <= c + len) {
          entry.start = `https://www.twitch.tv/videos/${vid.id}?t=${tParam((start - c) / 1000)}`;
          if (rep) { const r = new Date(rep).getTime(); if (r <= c + len + 60000) entry.end = `https://www.twitch.tv/videos/${vid.id}?t=${tParam((r - c) / 1000 - 180)}`; }
          break;
        }
      }
    }
    res.json({ enabled: true, vods: out });
  } catch (e) {
    console.error('VOD :', e.message);
    res.status(502).json({ error: 'Twitch ne répond pas' });
  }
});

// ---------- Matchs de foot du jour (football-data.org) ----------
const FOOT_KEY = process.env.FOOTBALL_DATA_KEY || '';
let footCache = { t: 0, data: null };

async function loadFootData() {
  // 1 appel par minute maximum (la version gratuite autorise 10 appels/minute)
  if (footCache.data && Date.now() - footCache.t < 60000) return footCache.data;
  const day = d => d.toISOString().slice(0, 10);
  const from = new Date(Date.now() - 12 * 3600 * 1000), to = new Date(Date.now() + 24 * 3600 * 1000);
  const r = await fetch(`https://api.football-data.org/v4/matches?dateFrom=${day(from)}&dateTo=${day(to)}`, {
    headers: { 'X-Auth-Token': FOOT_KEY }
  });
  if (!r.ok) throw new Error('football-data.org : erreur ' + r.status);
  const j = await r.json();
  const matches = (j.matches || []).map(m => ({
    id: m.id,
    date: m.utcDate,
    status: m.status,
    minute: m.minute || null,
    competition: m.competition?.name || '',
    code: m.competition?.code || '',
    emblem: m.competition?.emblem || '',
    homeId: m.homeTeam?.id || null,
    home: m.homeTeam?.shortName || m.homeTeam?.name || '?',
    homeCrest: m.homeTeam?.crest || '',
    awayId: m.awayTeam?.id || null,
    away: m.awayTeam?.shortName || m.awayTeam?.name || '?',
    awayCrest: m.awayTeam?.crest || '',
    scoreHome: m.score?.fullTime?.home,
    scoreAway: m.score?.fullTime?.away
  }));
  const data = { enabled: true, updated: new Date().toISOString(), matches };
  footCache = { t: Date.now(), data };
  return data;
}
app.get('/api/foot', async (req, res) => {
  if (!FOOT_KEY) return res.json({ enabled: false, matches: [] });
  try { res.json(await loadFootData()); }
  catch (e) {
    if (footCache.data) return res.json(footCache.data);
    res.status(502).json({ enabled: true, error: e.message, matches: [] });
  }
});

// ---------- Notifications de buts pour les équipes suivies ----------
const goalState = new Map();   // id du match -> { h, a, status }
async function watchGoals() {
  if (!FOOT_KEY || !SB_SERVICE_KEY || !VAPID_PUBLIC || !VAPID_PRIVATE) return;
  try {
    const favs = await sbGet('fav_teams?select=team_id');
    if (!favs.length) return;
    const followed = new Set(favs.map(f => f.team_id));
    const data = await loadFootData();
    for (const m of data.matches) {
      if (!followed.has(m.homeId) && !followed.has(m.awayId)) continue;
      const h = m.scoreHome ?? 0, a = m.scoreAway ?? 0;
      const prev = goalState.get(m.id);
      goalState.set(m.id, { h, a, status: m.status });
      if (!prev) continue;                       // première lecture : on mémorise seulement
      const score = `${m.home} ${h} - ${a} ${m.away}`;
      const minute = m.minute ? ` (${m.minute}')` : '';
      const notifs = [];
      if (['TIMED', 'SCHEDULED'].includes(prev.status) && m.status === 'IN_PLAY')
        notifs.push({ teams: [m.homeId, m.awayId], title: '🟢 Coup d\'envoi', body: `${m.home} - ${m.away} a commencé` });
      if (h > prev.h) notifs.push({ teams: [m.homeId, m.awayId], title: `⚽ BUT de ${m.home} !`, body: score + minute });
      if (a > prev.a) notifs.push({ teams: [m.homeId, m.awayId], title: `⚽ BUT de ${m.away} !`, body: score + minute });
      if (prev.status !== 'FINISHED' && m.status === 'FINISHED')
        notifs.push({ teams: [m.homeId, m.awayId], title: '🏁 Fin du match', body: score });
      for (const n of notifs) {
        const ids = n.teams.filter(Boolean).join(',');
        const users = await sbGet(`fav_teams?team_id=in.(${ids})&select=user_id`);
        const uniq = [...new Set(users.map(u => u.user_id))];
        await Promise.all(uniq.map(u => pushTo(u, { title: n.title, body: n.body, tag: 'foot-' + m.id, url: '/' })));
      }
    }
    if (goalState.size > 2000) goalState.clear();
  } catch (e) { console.error('Buts :', e.message); }
}
setInterval(watchGoals, 60000);
setTimeout(watchGoals, 5000);

// ---------- Classements des championnats ----------
const STANDING_CODES = ['FL1', 'PL', 'PD', 'SA', 'BL1', 'CL', 'DED', 'PPL', 'ELC', 'BSA'];
const standCache = new Map();

app.get('/api/standings', async (req, res) => {
  if (!FOOT_KEY) return res.json({ enabled: false, table: [] });
  const code = String(req.query.c || 'FL1').toUpperCase();
  if (!STANDING_CODES.includes(code)) return res.status(400).json({ error: 'Championnat inconnu', table: [] });
  const hit = standCache.get(code);
  if (hit && Date.now() - hit.t < 10 * 60000) return res.json(hit.data);   // 10 min de cache
  try {
    const r = await fetch(`https://api.football-data.org/v4/competitions/${code}/standings`, {
      headers: { 'X-Auth-Token': FOOT_KEY }
    });
    if (!r.ok) throw new Error('football-data.org : erreur ' + r.status);
    const j = await r.json();
    const total = (j.standings || []).find(t => t.type === 'TOTAL') || (j.standings || [])[0] || { table: [] };
    const data = {
      enabled: true,
      competition: j.competition?.name || code,
      emblem: j.competition?.emblem || '',
      table: (total.table || []).map(t => ({
        position: t.position,
        id: t.team?.id || null,
        team: t.team?.shortName || t.team?.name || '?',
        crest: t.team?.crest || '',
        played: t.playedGames,
        won: t.won, draw: t.draw, lost: t.lost,
        gd: t.goalDifference,
        points: t.points
      }))
    };
    standCache.set(code, { t: Date.now(), data });
    res.json(data);
  } catch (e) {
    if (hit) return res.json(hit.data);
    res.status(502).json({ enabled: true, error: e.message, table: [] });
  }
});

// ---------- Pronostics (le serveur vérifie que le match n'a pas commencé) ----------
async function sbWrite(method, pathQuery, body, prefer = 'return=minimal') {
  const r = await fetch(`${process.env.SUPABASE_URL}/rest/v1/${pathQuery}`, { method, headers: sbHeaders({ Prefer: prefer }), body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error('Supabase ' + r.status + ' ' + (await r.text()));
}
app.post('/api/prono', express.json({ limit: '2kb' }), async (req, res) => {
  if (!FOOT_KEY || !SB_SERVICE_KEY) return res.status(503).json({ error: 'Pronostics indisponibles' });
  try {
    const uid = await userFromToken(String(req.get('authorization') || '').replace(/^Bearer /, ''));
    if (!uid) return res.status(401).json({ error: 'Connexion requise' });
    const prof = (await sbGet(`profiles?id=eq.${uid}&select=is_banned`))[0];
    if (!prof || prof.is_banned) return res.status(403).json({ error: 'Accès refusé' });
    const id = Number(req.body?.match_id), h = Number(req.body?.h), a = Number(req.body?.a);
    if (!Number.isInteger(id) || !Number.isInteger(h) || !Number.isInteger(a) || h < 0 || a < 0 || h > 20 || a > 20) return res.status(400).json({ error: 'Score invalide' });
    const data = await loadFootData();
    const m = data.matches.find(x => x.id === id);
    if (!m) return res.status(404).json({ error: 'Match introuvable' });
    if (!['TIMED', 'SCHEDULED'].includes(m.status) || new Date(m.date) <= new Date()) return res.status(400).json({ error: 'Trop tard : le match a déjà commencé' });
    await sbWrite('POST', 'predictions?on_conflict=user_id,match_id', { user_id: uid, match_id: id, home: m.home, away: m.away, competition: m.competition, kickoff: m.date, pred_home: h, pred_away: a }, 'resolution=merge-duplicates,return=minimal');
    res.json({ ok: true });
  } catch (e) { console.error('Prono :', e.message); res.status(500).json({ error: 'Erreur, réessaie' }); }
});
async function scorePronos() {
  if (!FOOT_KEY || !SB_SERVICE_KEY) return;
  try {
    const open = await sbGet(`predictions?points=is.null&kickoff=lt.${encodeURIComponent(new Date(Date.now() - 100 * 60000).toISOString())}&select=user_id,match_id,pred_home,pred_away&limit=500`);
    if (!open.length) return;
    const data = await loadFootData();
    const byId = new Map(data.matches.map(m => [m.id, m]));
    let extra = 0;
    for (const mid of [...new Set(open.map(o => o.match_id))]) {
      let m = byId.get(mid);
      if (!m && extra < 3) {   // match plus ancien : on le redemande (3 maximum par passage)
        extra++;
        const r = await fetch(`https://api.football-data.org/v4/matches/${mid}`, { headers: { 'X-Auth-Token': FOOT_KEY } });
        if (r.ok) { const j = await r.json(); m = { status: j.status, scoreHome: j.score?.fullTime?.home, scoreAway: j.score?.fullTime?.away }; }
      }
      if (!m || m.status !== 'FINISHED' || m.scoreHome == null) continue;
      const out = (x, y) => Math.sign(x - y);
      for (const o of open.filter(x => x.match_id === mid)) {
        const pts = o.pred_home === m.scoreHome && o.pred_away === m.scoreAway ? 3 : out(o.pred_home, o.pred_away) === out(m.scoreHome, m.scoreAway) ? 1 : 0;
        await sbWrite('PATCH', `predictions?user_id=eq.${o.user_id}&match_id=eq.${mid}`, { res_home: m.scoreHome, res_away: m.scoreAway, points: pts });
        if (pts === 3) pushTo(o.user_id, { title: '🔮 Score exact !', body: `Bravo, tu as trouvé ${m.scoreHome}-${m.scoreAway} : +3 points`, tag: 'prono-' + mid, url: '/' }).catch(() => { });
      }
    }
  } catch (e) { console.error('Points pronos :', e.message); }
}
setInterval(scorePronos, 5 * 60000);
setTimeout(scorePronos, 20000);

// ---------- Rappels de rendez-vous de match (10 minutes avant) ----------
async function remindDates() {
  if (!SB_SERVICE_KEY || !VAPID_PUBLIC) return;
  try {
    const soon = new Date(Date.now() + 10 * 60000).toISOString(), past = new Date(Date.now() - 5 * 60000).toISOString();
    const rows = await sbGet(`match_dates?status=eq.accepted&reminded=eq.false&at=lte.${encodeURIComponent(soon)}&at=gte.${encodeURIComponent(past)}&select=*`);
    for (const d of rows) {
      await sbWrite('PATCH', `match_dates?id=eq.${d.id}`, { reminded: true });
      const names = await sbGet(`profiles?id=in.(${d.from_user},${d.to_user})&select=id,username`);
      const n = id => (names.find(x => x.id === id) || {}).username || 'ton adversaire';
      const t = new Date(d.at).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Paris' });
      await Promise.all([
        pushTo(d.from_user, { title: '⏰ Match dans 10 minutes !', body: `Rendez-vous à ${t} contre ${n(d.to_user)} · ${d.console} · ${d.game}`, tag: 'rdv-' + d.id, url: '/' }),
        pushTo(d.to_user, { title: '⏰ Match dans 10 minutes !', body: `Rendez-vous à ${t} contre ${n(d.from_user)} · ${d.console} · ${d.game}`, tag: 'rdv-' + d.id, url: '/' })
      ]);
    }
  } catch (e) { console.error('Rappels RDV :', e.message); }
}
setInterval(remindDates, 60000);

// ---------- Assistant IA du centre d'aide ----------
const AI_KEY = process.env.ANTHROPIC_API_KEY || '';
const AI_MODEL = process.env.AI_MODEL || 'claude-haiku-5-5';
const aiUsage = new Map();   // utilisateur -> { day, n }
const AI_SYSTEM = `Tu es l'assistant du centre d'aide de SnapBook, une web app privée (sur invitation) pour organiser des duels FIFA (EA Sports FC) entre amis sur PS4/PS5.
Réponds toujours en français, simplement, en 2 à 6 phrases maximum, avec un ton amical. Pas de jargon.
Ce que fait SnapBook :
- Accueil en 4 pages à faire glisser : Jouer, Social, Foot, Moi.
- Game : choisir un joueur, la console (PS4/PS5), le jeu (FIFA 26/27) et la mise (10 à 500 selon le niveau), puis Lancer. L'adversaire accepte, le match passe en direct avec les deux streams Twitch.
- Il faut diffuser son match sur Twitch depuis la PS (bouton Share/Créer > Diffuser). Le pseudo PSN et Twitch sont vérifiés.
- Fin de match : chaque joueur entre le score et prend en photo l'écran de fin. Même score = validé. Scores différents = litige tranché par l'admin avec les photos et les rediffusions. Si l'adversaire ne répond pas sous 2 h, le score est validé. Faux score = avertissement de triche (niveau 1), 2 avertissements = exclusion.
- Les mises se règlent directement entre joueurs, par virement (IBAN) ou en espèces, sous 48 h, depuis Comptes. SnapBook ne touche jamais l'argent. Retard de 15 jours = exclusion, et le parrain redescend au niveau 1.
- Niveaux de confiance : 1 Nouveau (mise max 100), 2 (200), 3 (300), 4 VIP (500, crédit possible jusqu'à 1 mois). On monte en payant à l'heure et en jouant.
- Classement : saison mensuelle (victoire 3 pts, nul 1), champion du mois, classement ELO (Bronze, Argent, Or, Diamant, Légende), trophées sur le profil.
- Tournois à 4 ou 8 joueurs avec cagnotte, tirage au sort, pas de match nul.
- Trouve-moi un adversaire : joueurs en ligne triés par niveau ELO.
- Messages privés et salon général, notifications (à activer dans Réglages, appli installée sur l'écran d'accueil).
- Foot en direct : scores, classements, où regarder, équipes favorites avec notifications de buts.
- Invitation : chaque membre crée des codes à usage unique (5, ou 10 en Premium).
- Premium 5,99 €/mois : badge doré, stats avancées, 10 invitations.
Règles pour toi : ne promets rien que l'appli ne fait pas. Pour un litige, un problème de paiement, un bug ou une réclamation, conseille de toucher « Parler à un conseiller ». Ne donne jamais de conseils pour contourner les règles, tricher ou parier ailleurs. Si tu ne sais pas, dis-le et propose le conseiller.`;
app.post('/api/assistant', express.json({ limit: '20kb' }), async (req, res) => {
  if (!AI_KEY) return res.json({ enabled: false });
  try {
    const uid = await userFromToken(String(req.get('authorization') || '').replace(/^Bearer /, ''));
    if (!uid) return res.status(401).json({ error: 'Connexion requise' });
    const day = new Date().toISOString().slice(0, 10);
    const u = aiUsage.get(uid) || { day, n: 0 };
    if (u.day !== day) { u.day = day; u.n = 0; }
    if (u.n >= 30) return res.json({ enabled: true, text: "Tu as posé beaucoup de questions aujourd'hui 😅 Reviens demain, ou touche « Parler à un conseiller »." });
    u.n++; aiUsage.set(uid, u);
    const msgs = (Array.isArray(req.body?.messages) ? req.body.messages : []).slice(-10)
      .filter(m => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      .map(m => ({ role: m.role, content: m.content.slice(0, 1000) }));
    if (!msgs.length || msgs[msgs.length - 1].role !== 'user') return res.status(400).json({ error: 'Question vide' });
    while (msgs[0].role !== 'user') msgs.shift();
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': AI_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: AI_MODEL, max_tokens: 500, system: AI_SYSTEM, messages: msgs })
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j?.error?.message || ('IA ' + r.status));
    res.json({ enabled: true, text: (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n').trim() });
  } catch (e) {
    console.error('Assistant :', e.message);
    res.status(502).json({ enabled: true, error: "L'assistant ne répond pas pour le moment." });
  }
});

app.use(express.static(path.join(__dirname, 'public')));

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('SnapBook en ligne sur le port ' + PORT));
