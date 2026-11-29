const express = require('express');
const path = require('path');

const app = express();

const TWITCH_ID = process.env.TWITCH_CLIENT_ID || '';
const TWITCH_SECRET = process.env.TWITCH_CLIENT_SECRET || '';

// Donne les clés publiques Supabase à la page (jamais la clé secrète !)
app.get('/config.js', (req, res) => {
  const config = {
    url: process.env.SUPABASE_URL || '',
    key: process.env.SUPABASE_ANON_KEY || ''
  };
  res.type('application/javascript').send('window.SNAPBOOK_CONFIG = ' + JSON.stringify(config) + ';');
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

app.use(express.static(path.join(__dirname, 'public')));

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('SnapBook en ligne sur le port ' + PORT));
