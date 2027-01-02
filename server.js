const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ADMIN = process.env.ADMIN_CODE || '';
if (ADMIN.length < 8) { console.error('Ajoute la variable ADMIN_CODE (8 caractères minimum).'); process.exit(1); }
const PORT = process.env.PORT || 3000;
const WA_TOKEN = process.env.WA_TOKEN || '', WA_PHONE_ID = process.env.WA_PHONE_ID || '';
const WA_VERIFY = process.env.WA_VERIFY || '', WA_SECRET = process.env.WA_APP_SECRET || '';
const WA_VER = process.env.WA_API_VERSION || 'v23.0';
const BOT = !!(WA_TOKEN && WA_PHONE_ID && WA_VERIFY && WA_SECRET);
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');

/* ---------- lots ---------- */
const DAYS = { '1J': 1, '2J': 2, '3J': 3, '4J': 4, '5J': 5, '6J': 6, '1S': 7, '2S': 14, '1M': 30, '2M': 60, '3M': 90 };
const DISC = [5, 10, 15, 20, 25, 30, 35, 40];
const LABEL = { '0': 'Perdu', '00': 'Perdu', R: 'Tour gratuit', A5: '5 tours automatiques', '1S': 'Fichier de 1 semaine', '2S': 'Fichier de 2 semaines', '1M': 'Fichier de 1 mois', '2M': 'Fichier de 2 mois', '3M': 'Fichier de 3 mois' };
for (let i = 1; i <= 6; i++) LABEL[i + 'J'] = 'Fichier de ' + i + (i > 1 ? ' jours' : ' jour');
DISC.forEach(n => (LABEL['D' + n] = 'Réduction de -' + n + '% sur la formation'));
const SLOTS = ['0','1J','D5','00','2J','D10','R','3J','D15','A5','4J','D20','0','5J','D25','00','6J','D30','R','1S','D35','0','2S','D40','1M','00','2M','3M'];
const isPrize = r => !!DAYS[r] || /^D\d+$/.test(r);
const ODDS = { '0': 25, '00': 25, R: 10, '1J': 12, '2J': 8, '3J': 4, D5: 6, D10: 4, D15: 2.5, D20: 1.5, D25: 0.8, D30: 0.4, D35: 0.2, D40: 0.1,
  '4J': 0.03, '5J': 0.1, '6J': 0.06, '1S': 0.05, '2S': 0.02, '1M': 0.01, '2M': 0.005, '3M': 0.003 };
function draw(keys) {
  const tot = keys.reduce((s, k) => s + ODDS[k], 0);
  let x = crypto.randomInt(1e9) / 1e9 * tot;
  for (const k of keys) if ((x -= ODDS[k]) < 0) return k;
  return keys[keys.length - 1];
}
const slotOf = r => { const l = SLOTS.map((s, i) => (s === r ? i : -1)).filter(i => i >= 0); return l[crypto.randomInt(l.length)]; };

/* ---------- données ---------- */
const UNITS = { s: 1e3, min: 6e4, h: 36e5, j: 864e5, sem: 7 * 864e5, mois: 30 * 864e5, an: 365 * 864e5 };
let S = { cfg: { site: process.env.SITE_NAME || 'JOHN GAME VIP 2', price: 1500, wa: String(process.env.WHATSAPP || '22656507173').replace(/\D/g, ''), bonus: 3, coolH: 16, discH: 24, cmbKey: '' },
  codes: {}, plays: [], claims: [], players: {}, files: [], feedback: [], keys: {}, adminHash: '', seq: 0 };
let db;
async function openStore() {
  if (process.env.DATABASE_URL) {
    const { Pool } = require('pg');
    const url = process.env.DATABASE_URL;
    const pool = new Pool({ connectionString: url, ssl: /localhost|127\.0\.0\.1|sslmode=disable|host=\//.test(url) || /dpg-[a-z0-9-]+(:\d+)?\//.test(url) ? false : { rejectUnauthorized: false } });
    pool.on('error', e => console.error(e.message));
    await pool.query('CREATE TABLE IF NOT EXISTS jg_state(k TEXT PRIMARY KEY, v TEXT NOT NULL)');
    await pool.query('CREATE TABLE IF NOT EXISTS jg_files(id TEXT PRIMARY KEY, data BYTEA NOT NULL)');
    db = {
      load: async () => { const r = await pool.query("SELECT v FROM jg_state WHERE k='s'"); return r.rows[0] ? JSON.parse(r.rows[0].v) : null; },
      save: s => pool.query("INSERT INTO jg_state(k,v) VALUES('s',$1) ON CONFLICT(k) DO UPDATE SET v=$1", [s]),
      put: (id, b) => pool.query('INSERT INTO jg_files(id,data) VALUES($1,$2)', [id, b]),
      get: async id => { const r = await pool.query('SELECT data FROM jg_files WHERE id=$1', [id]); return r.rows[0] ? r.rows[0].data : null; },
      del: id => pool.query('DELETE FROM jg_files WHERE id=$1', [id]),
    };
  } else {
    fs.mkdirSync(path.join(DATA, 'files'), { recursive: true });
    const f = path.join(DATA, 'state.json'), p = id => path.join(DATA, 'files', id);
    db = {
      load: async () => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null),
      save: async s => { fs.writeFileSync(f + '.tmp', s); fs.renameSync(f + '.tmp', f); },
      put: async (id, b) => fs.writeFileSync(p(id), b),
      get: async id => (fs.existsSync(p(id)) ? fs.readFileSync(p(id)) : null),
      del: async id => fs.rmSync(p(id), { force: true }),
    };
    console.warn('Sans DATABASE_URL : sur Render gratuit les données seront effacées aux redémarrages.');
  }
  const old = await db.load();
  if (old) S = Object.assign(S, old, { cfg: Object.assign(S.cfg, old.cfg) });
}
const save = () => db.save(JSON.stringify(S));
let chain = Promise.resolve();
const locked = f => { const r = chain.then(f); chain = r.catch(() => {}); return r; };

/* ---------- fichiers : la catégorie baisse d'un jour à chaque 00:00 UTC ---------- */
const today = () => Math.floor(Date.now() / 864e5);
const remaining = f => f.days - (today() - f.day);
async function rotate() {
  const dead = S.files.filter(f => remaining(f) < 1);
  if (!dead.length) return;
  S.files = S.files.filter(f => remaining(f) >= 1);
  await save();
  for (const f of dead) await db.del(f.id);
}
function sentName(name, d) {
  const i = name.lastIndexOf('.'), ext = i > 0 ? name.slice(i) : '';
  const base = (i > 0 ? name.slice(0, i) : name).replace(/\s*-\s*\d+\s*jours?$/i, '');
  return base + ' - ' + d + (d > 1 ? ' jours' : ' jour') + ext;
}
function fileFor(c) {
  if (!DAYS[c.res]) return null;
  if (c.fileId) return S.files.find(f => f.id === c.fileId) || null;
  const f = S.files.find(f => f.app === c.app && remaining(f) === DAYS[c.res]);
  if (f) c.fileId = f.id;
  return f || null;
}

/* ---------- outils ---------- */
const clean = (s, n) => String(s || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, n);
function normPhone(t) { let d = String(t || '').replace(/\D/g, ''); if (d.startsWith('00')) d = d.slice(2); if (d.length === 8) d = '226' + d; return d.length >= 10 && d.length <= 15 ? d : ''; }
const normCode = c => String(c || '').replace(/\s/g, '').toUpperCase();
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
const same = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
const KEY = sha('session|' + ADMIN);
const hmac = s => crypto.createHmac('sha256', KEY).update(s).digest('hex').slice(0, 40);
const playerToken = tel => tel + '.' + hmac('p' + tel);
const telOf = t => { const [tel, h] = String(t || '').split('.'); return tel && h && same(h, hmac('p' + tel)) ? tel : ''; };
const player = tel => (S.players[tel] = S.players[tel] || { nom: '', app: '', lift: 0, blocked: false });
const money = n => Math.round(n).toLocaleString('fr-FR').replace(/\u202f/g, ' ') + ' F';
const when = t => new Date(t).toLocaleString('fr-FR', { timeZone: 'UTC', dateStyle: 'short', timeStyle: 'medium' });
const stars = () => '☆' + S.cfg.site.trim().split(/\s+/).join('☆') + (/\s/.test(S.cfg.site) ? '' : '☆');
const left = c => c.spins - c.used + c.auto;
const unfinished = tel => Object.values(S.codes).some(c => c.tel === tel && !c.off && left(c) > 0);
const isRated = (tel, dev) => !!(S.players[tel] && S.players[tel].rated) || S.feedback.some(f => f.tel === tel && f.t > (S.cfg.askSince || 0)) || (!!dev && (S.ratedDevs || []).includes(dev));
// Avis obligatoire : dès que la personne a fini ses tours, rien n'est réclamable avant d'avoir noté et commenté.
const mustRate = (tel, dev) => !isRated(tel, dev) && !unfinished(tel) && S.plays.some(p => p.tel === tel);
const needRate = (tel, dev) => { if (mustRate(tel, clean(dev, 64))) throw new Refus('⭐ Donne d’abord ton avis pour continuer.', 403, { needAvis: true }); };
const openWins = tel => S.plays.filter(p => p.tel === tel && isPrize(p.res) && !p.claim && !p.dropped);
const isBlocked = (tel, dev) => !!(S.players[tel] && S.players[tel].blocked) || (!!dev && Object.values(S.players).some(p => p.blocked && (p.devs || []).includes(dev)));
// La limite est cochée à la génération du code. Une fois un code limité utilisé, la personne reste limitée
// pendant la durée choisie, même avec un autre code non limité.
const periodOf = L => L.val * UNITS[L.unit];
function activeLimit(tel, dev) {
  return Object.entries(S.players).filter(([t, p]) => t === tel || (dev && (p.devs || []).includes(dev)))
    .map(([, p]) => (p.limit && p.limitAt > (p.lift || 0) && Date.now() - p.limitAt < periodOf(p.limit) ? p.limit : null)).find(Boolean) || null;
}
function waitFor(tel, dev, L) {
  L = L || activeLimit(tel, dev);
  if (!L) return 0;
  const per = periodOf(L), since = Math.max(Date.now() - per, (S.players[tel] && S.players[tel].lift) || 0);
  const l = Object.values(S.codes).filter(c => (c.tel === tel || (dev && c.dev === dev)) && c.usedAt > since).map(c => c.usedAt).sort((a, b) => a - b);
  return l.length >= L.n ? Math.max(1, l[l.length - L.n] + per - Date.now()) : 0;
}
function human(ms) {
  let s = Math.ceil(ms / 1000); const out = [];
  for (const [v, n] of [[31536000, 'an'], [2592000, 'mois'], [86400, 'jour'], [3600, 'heure'], [60, 'minute'], [1, 'seconde']]) {
    const q = Math.floor(s / v); if (q) { out.push(q + ' ' + n + (q > 1 && n !== 'mois' ? 's' : '')); s -= q * v; }
  }
  return out.slice(0, 3).join(' ');
}
const detail = res => (/^D/.test(res) && S.cfg.price > 0 ? LABEL[res] + '\n💰 *À payer :* ' + money(S.cfg.price * (1 - res.slice(1) / 100)) + ' au lieu de ' + money(S.cfg.price) : LABEL[res]);

/* ---------- attente après une réclamation ----------
   fichier : coolH heures par jour de fichier (16 h x 3 j = 48 h) ; réduction : discH heures (sa durée de validité) */
const delayMs = res => (DAYS[res] ? DAYS[res] * S.cfg.coolH : S.cfg.discH) * 36e5;
const endOf = c => c.t + delayMs(c.res);
const lastClaim = tel => S.claims.filter(c => c.tel === tel).pop() || null;
const lastView = tel => { const c = lastClaim(tel); return c ? { label: LABEL[c.res], at: c.t, disc: !DAYS[c.res], validUntil: DAYS[c.res] ? 0 : endOf(c), wa: claimHelp(c) } : null; };
function cooldown(tel) {
  const lift = (S.players[tel] && S.players[tel].liftGain) || 0;
  let best = null;
  for (const c of S.claims) if (c.tel === tel && c.t > lift) {
    const until = endOf(c);
    if (until > Date.now() && (!best || until > best.until)) best = { c, until };
  }
  return best;
}
// Fichier gagné pendant le délai d'attente d'une réclamation précédente (ne compte pas si la limite a été levée).
function blocker(p) {
  const lift = (S.players[p.tel] && S.players[p.tel].liftGain) || 0;
  return S.claims.find(c => c.tel === p.tel && c.t > lift && p.t >= c.t && p.t < endOf(c)) || null;
}
const cancel = (w, c) => { w.dropped = true; w.cool = c.id; };
// Le joueur peut gagner normalement ; le gain est annulé quand il essaie de le réclamer, ou à la fin du délai.
function sweep(tel) {
  for (const w of openWins(tel)) {
    const c = blocker(w);
    if (c && Date.now() >= endOf(c)) cancel(w, c);
  }
}
const adminLink = text => 'https://wa.me/' + S.cfg.wa + '?text=' + encodeURIComponent(text);
// Message d'aide envoyé à l'administrateur : toujours avec le motif expliqué clairement.
const helpLink = (titre, nom, tel, motif, details, demande) => adminLink([LINE, '👑 *' + stars() + '* 👑', LINE, '🆘 *' + titre + '* 🆘', '',
  '👤 *Nom :* ' + (nom || 'non renseigné'), '📱 *Numéro :* +' + tel, '', '📌 *MOTIF :*', motif, ...(details.length ? ['', '📋 *DÉTAILS :*', ...details] : []), '',
  '🙏 *Ma demande :* ' + demande, '🕒 *Envoyé le :* ' + when(Date.now()) + ' (GMT)', LINE].join('\n'));
const blockedHelp = (tel, nom) => ({ help: { wa: helpLink('ACCÈS BLOQUÉ', nom || (S.players[tel] || {}).nom, tel,
  'Mon accès au jeu est bloqué (ce numéro ou ce téléphone). Je ne peux plus jouer ni réclamer.', [], 'pouvez-vous m’expliquer la raison et me débloquer ?') } });
const UNIT_NAMES = { s: 'seconde(s)', min: 'minute(s)', h: 'heure(s)', j: 'jour(s)', sem: 'semaine(s)', mois: 'mois', an: 'année(s)' };
function claimHelp(c) {
  const k = cooldown(c.tel), file = !!DAYS[c.res];
  const lost = S.plays.filter(p => p.tel === c.tel && p.cool === c.id);
  const motif = !k ? 'J’ai déjà réclamé mon gain et je voudrais des explications.'
    : 'J’ai déjà réclamé « ' + LABEL[k.c.res] + ' ». ' + (DAYS[k.c.res] ? 'Le délai d’attente après ce fichier (' + S.cfg.coolH + ' h par jour de fichier)' : 'La durée de validité de cette réduction (' + S.cfg.discH + ' h)') + ' n’est pas terminée : je ne peux pas encore réclamer un autre gain.';
  return helpLink(k ? 'GAIN NON RÉCLAMABLE' : 'QUESTION SUR MON GAIN', c.nom, c.tel, motif, ['✅ *Gain réclamé :* ' + LABEL[c.res], '🎟️ *Code :* ' + c.code, '📥 *Réclamé le :* ' + when(c.t) + ' (GMT)',
    ...(file ? [] : ['🏷️ *Réduction valable jusqu’au :* ' + when(endOf(c)) + ' (GMT)']),
    ...(k ? ['⏳ *Réclamation possible à partir du :* ' + when(k.until) + ' (GMT)', '⌛ *Temps restant :* ' + human(k.until - Date.now())] : []),
    ...(k && lost.length ? ['🚫 *Gains annulés pendant l’attente :*', ...lost.slice(-5).map(p => '• ' + LABEL[p.res] + ' — ' + when(p.t))] : [])],
    'pouvez-vous m’aider ou lever l’attente ?');
}
function coolView(tel) {
  const k = cooldown(tel);
  if (!k) return null;
  return { label: LABEL[k.c.res], at: k.c.t, disc: !DAYS[k.c.res], until: k.until, ms: k.until - Date.now(), wa: claimHelp(k.c) };
}

/* ---------- messages WhatsApp ---------- */
const LINE = '━━━━━━━━━━━━━━━━';
const APPS = { dark: 'Dark Tunnel', npv: 'NPV Tunnel' };
const msgClaim = c => [LINE, '👑 *' + stars() + '* 👑', LINE, '🎉 *DEMANDE DE RÉCOMPENSE* 🎉', '', '👤 *Nom :* ' + c.nom, '📱 *Numéro :* +' + c.tel, '🎟️ *Code :* ' + c.code,
  '🏆 *Gain :* ' + detail(c.res), c.app ? '📂 *Application :* ' + APPS[c.app] : null, /^D/.test(c.res) ? '⏳ *Valable jusqu’au :* ' + when(endOf(c)) + ' (GMT)' : null, '🕒 *Gagné le :* ' + when(c.won) + ' (GMT)', '🔖 *REF:' + c.ref + '*', LINE].filter(x => x !== null).join('\n');
const msgWin = c => [LINE, '👑 *' + stars() + '* 👑', LINE, '🙏 Merci d’avoir joué à *' + S.cfg.site + '*, ' + c.nom + ' !', '', '🎊 *FÉLICITATIONS, VOUS AVEZ GAGNÉ* 🎊', '🏆 ' + detail(c.res), ...(c.ref && /^D/.test(c.res) ? ['⏳ *Valable jusqu’au :* ' + when(endOf(c)) + ' (GMT)'] : []), '',
  '🎟️ *Code :* ' + c.code, '📱 *Numéro :* +' + c.tel, '👤 *Nom :* ' + c.nom, '🕒 *Date :* ' + when(c.won) + ' (GMT)', LINE, '✨ Nous sommes impatients de vous revoir très bientôt ! ✨', '*' + stars() + '*'].join('\n');
const msgChoose = (nom, wins) => [LINE, '👑 *' + stars() + '* 👑', LINE, 'Bonjour ' + nom + ' 👋', 'Vous avez plusieurs gains. *Choisissez-en UN SEUL* pour que nous puissions traiter votre récompense :', '',
  ...wins.map((w, i) => '*' + (i + 1) + '.* ' + LABEL[w.res] + ' — ' + when(w.t)), '', 'Répondez avec le numéro de votre choix ✅', LINE].join('\n');

/* ---------- WhatsApp Cloud API (facultatif : envoi 100 % automatique) ---------- */
async function graph(p, body) {
  const form = body instanceof FormData;
  const r = await fetch('https://graph.facebook.com/' + WA_VER + '/' + WA_PHONE_ID + p, { method: 'POST', headers: Object.assign({ Authorization: 'Bearer ' + WA_TOKEN }, form ? {} : { 'Content-Type': 'application/json' }), body: form ? body : JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('WhatsApp ' + r.status + ' ' + JSON.stringify(j.error || j));
  return j;
}
const sendText = (to, text) => graph('/messages', { messaging_product: 'whatsapp', to, type: 'text', text: { body: text } });
async function deliver(c, from, base) {
  await sendText(from, msgWin(c));
  const f = fileFor(c);
  const sent = () => locked(async () => { c.botSent = true; if (DAYS[c.res]) { c.status = 'done'; c.auto = true; } await save(); });
  if (!DAYS[c.res]) { await sendText(from, '💬 Nous vous recontactons très vite pour la suite.'); return sent(); }
  if (!f) return sendText(from, '⏳ Votre fichier arrive bientôt. Vous pourrez aussi le prendre ici : ' + base);
  const name = sentName(f.name, DAYS[c.res]), buf = await db.get(f.id);
  try {
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', 'text/plain');
    form.append('file', new Blob([buf], { type: 'text/plain' }), name);
    const m = await graph('/media', form);
    await graph('/messages', { messaging_product: 'whatsapp', to: from, type: 'document', document: { id: m.id, filename: name, caption: '🙏 Merci d’avoir joué ! À très bientôt ✨' } });
  } catch (e) {
    console.error(e.message);
    await sendText(from, '⬇️ Téléchargez votre fichier ici : ' + base + '/api/file/' + c.id + '?k=' + c.secret);
  }
  await sent();
}

/* ---------- serveur ---------- */
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '12mb', verify: (req, res, buf) => { req.raw = buf; } }));
const INDEX = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
app.get(['/', '/index.html'], (req, res) => res.type('html').send(INDEX));
class Refus extends Error { constructor(m, s, x) { super(m); this.status = s || 400; this.extra = x; } }
const route = (p, f) => app.post(p, async (req, res) => {
  try { res.json(await locked(async () => { await rotate(); return f(req.body || {}, req); })); }
  catch (e) { if (!(e instanceof Refus)) console.error(e); res.status(e.status || 500).json(Object.assign({ error: e instanceof Refus ? e.message : 'Erreur serveur, réessaie.' }, e.extra)); }
});
const hits = new Map();
function throttle(req, max) {
  const now = Date.now(), k = req.ip + req.path;
  const l = (hits.get(k) || []).filter(t => now - t < 6e5);
  if (l.length >= max) throw new Refus('⏳ Trop d’essais. Patiente quelques minutes.', 429);
  l.push(now); hits.set(k, l);
}
const config = () => ({ site: S.cfg.site, price: S.cfg.price, slots: SLOTS, labels: LABEL, bot: BOT });
app.get('/api/config', (req, res) => res.json(config()));

/* ----- joueur ----- */
route('/api/login', async (b, req) => {
  throttle(req, 30);
  const code = normCode(b.code), nom = clean(b.nom, 40), tel = normPhone(b.tel), dev = clean(b.dev, 64);
  if (!code || !nom || !tel) throw new Refus('Remplis le code, ton nom et ton numéro.');
  if (isBlocked(tel, dev)) throw new Refus('⛔ Ton accès est bloqué. Contacte l’administrateur.', 403, blockedHelp(tel, nom));
  const c = S.codes[code];
  if (!c) throw new Refus('❌ Code invalide.');
  if (c.off) throw new Refus('⏸️ Ce code est désactivé. Contacte l’administrateur.', 403);
  if (c.tel && (c.tel !== tel || left(c) <= 0)) throw new Refus('❌ Ce code a déjà été utilisé.');
  if (!c.tel) {
    const L = c.limit || activeLimit(tel, dev), w = L ? waitFor(tel, dev, L) : 0;
    if (w) {
      const used = Object.values(S.codes).filter(x => x.tel === tel || (dev && x.dev === dev)).map(x => x.usedAt).sort((x, y) => y - x);
      throw new Refus('🚫 Vous avez atteint votre limite d’utilisation. Veuillez contacter l’administrateur pour la renouveler.', 403, { wait: human(w), help: { wa: helpLink('RENOUVELLEMENT DE LIMITE', nom, tel,
        'J’ai atteint la limite de ' + L.n + ' code(s) par période de ' + L.val + ' ' + UNIT_NAMES[L.unit] + '. Mon nouveau code est refusé.',
        ['🎟️ *Code refusé :* ' + code, ...(used.length ? ['🕒 *Dernier code utilisé le :* ' + when(used[0]) + ' (GMT)'] : []), '⌛ *Temps restant :* ' + human(w), '⏳ *Nouveau code possible à partir du :* ' + when(Date.now() + w) + ' (GMT)'],
        'pouvez-vous renouveler (lever) ma limite ?') } });
    }
    Object.assign(c, { tel, dev, nom, usedAt: Date.now() });
  }
  const p = player(tel); p.nom = nom;
  if (c.limit && !c.limitDone) { p.limit = c.limit; p.limitAt = c.usedAt; c.limitDone = true; }
  p.devs = [...new Set([...(p.devs || []), dev].filter(Boolean))].slice(-10);
  await save();
  const rated = isRated(tel, dev);
  return { token: playerToken(tel), nom, tel, code, left: left(c), auto: c.auto, rated };
});

route('/api/spin', async b => {
  const tel = telOf(b.token), code = normCode(b.code), c = S.codes[code];
  if (!tel || !c || c.tel !== tel) throw new Refus('Reconnecte-toi avec ton code.', 401);
  if (isBlocked(tel, c.dev)) throw new Refus('⛔ Ton accès est bloqué.', 403, blockedHelp(tel));
  if (c.off) throw new Refus('⏸️ Ce code est désactivé. Contacte l’administrateur.', 403);
  if (left(c) <= 0) throw new Refus('Tu as utilisé tous tes tours.');
  let res, type = 'normal';
  if (c.auto > 0) {
    c.auto--; type = 'auto';
    res = draw(Object.keys(ODDS).filter(k => k !== 'R'));
  } else {
    let want = (c.plan && c.plan[c.used]) || 'alea';
    if (c.plan && c.freeDone === c.used && want === 'R') want = 'alea'; // le tour offert ne se répète pas
    if (want === 'alea') res = crypto.randomInt(10000) < S.cfg.bonus * 100 ? 'A5' : draw(Object.keys(ODDS));
    else if (want === 'gagne') res = draw(Object.keys(ODDS).filter(isPrize));
    else if (want === 'perdu') res = draw(['0', '00']);
    else res = want;
    if (res === 'R') c.freeDone = c.used; // ne consomme pas le tour
    else { c.used++; if (res === 'A5') c.auto += 5; }
  }
  const play = { id: ++S.seq, code, tel, nom: c.nom, res, type, t: Date.now() };
  S.plays.push(play);
  await save();
  return { index: slotOf(res), res, type, label: LABEL[res], left: left(c), auto: c.auto, prize: isPrize(res) };
});

route('/api/history', async (b, req) => {
  throttle(req, 40);
  const tel = normPhone(b.tel), mine = telOf(b.token) === tel;
  if (!tel) throw new Refus('Numéro invalide.');
  sweep(tel);
  await save();
  const list = S.plays.filter(p => p.tel === tel);
  return {
    total: list.length, mine, open: openWins(tel).length, cool: coolView(tel), last: lastView(tel), claimed: S.claims.some(c => c.tel === tel),
    plays: list.slice().reverse().map(p => ({ t: p.t, label: LABEL[p.res], type: p.type, prize: isPrize(p.res), code: '••••' + p.code.slice(-2),
      claimedAt: p.claim ? (S.claims.find(c => c.id === p.claim) || {}).t || 0 : 0, state: !isPrize(p.res) ? '' : p.claim ? '✅ gain choisi' : p.dropped ? '🔒 non réclamable' : '🎁 à réclamer' })),
  };
});

const claimView = c => {
  const f = fileFor(c);
  return { id: c.id, label: LABEL[c.res], status: c.status, at: c.t, validUntil: DAYS[c.res] ? 0 : endOf(c), file: f ? { name: sentName(f.name, DAYS[c.res]), url: '/api/file/' + c.id + '?k=' + c.secret } : null,
    isFile: !!DAYS[c.res], waSent: !!c.waSent };
};
// Mes gains : le téléphone est reconnu (session du dernier code, sinon identifiant du téléphone). Aucun numéro demandé.
function telOfDevice(dev) {
  if (!dev) return '';
  const c = Object.values(S.codes).filter(c => c.dev === dev && c.tel).sort((a, b) => b.usedAt - a.usedAt)[0];
  if (c) return c.tel;
  return Object.keys(S.players).find(t => (S.players[t].devs || []).includes(dev)) || '';
}
function authTel(b) {
  const tel = telOf(b.token) || telOfDevice(clean(b.dev, 64));
  if (!tel) throw new Refus('Aucun gain sur ce téléphone. Joue d’abord avec un code.', 404);
  if (isBlocked(tel)) throw new Refus('⛔ Ton accès est bloqué.', 403, blockedHelp(tel));
  return tel;
}
route('/api/rewards', async (b, req) => {
  const tel = authTel(b);
  sweep(tel);
  const claims = S.claims.filter(c => c.tel === tel).slice(-20).reverse().map(claimView);
  await save();
  return { token: playerToken(tel), rated: !mustRate(tel, clean(b.dev, 64)), app: player(tel).app, cool: coolView(tel), last: lastView(tel), unfinished: unfinished(tel), wins: openWins(tel).map(w => ({ id: w.id, label: LABEL[w.res], t: w.t, isFile: !!DAYS[w.res] })), claims };
});
route('/api/claim', async (b, req) => {
  const tel = authTel(b);
  needRate(tel, b.dev);
  if (unfinished(tel)) throw new Refus('🎡 Veuillez terminer tous vos tours avant de réclamer vos gains ! ✨');
  sweep(tel);
  const wins = openWins(tel), w = wins.find(x => x.id === Number(b.playId));
  if (!w) throw new Refus(S.claims.some(x => x.tel === tel) ? '✅ Vous avez déjà réclamé votre gain.' : 'Ce gain n’est plus disponible.');
  if (cooldown(tel)) { // il a déjà réclamé : les gains qu'il voulait prendre sont annulés
    wins.forEach(x => cancel(x, blocker(x) || cooldown(tel).c));
    await save();
    throw new Refus('✅ Vous avez déjà réclamé votre gain.', 403, { cool: coolView(tel), last: lastView(tel) });
  }
  const p = player(tel);
  if (DAYS[w.res] && !p.app) {
    if (!APPS[b.app]) throw new Refus('Choisis ton application.', 400, { needApp: true });
    p.app = b.app;
  }
  const c = { id: ++S.seq, ref: crypto.randomBytes(4).toString('hex').toUpperCase(), secret: crypto.randomBytes(16).toString('hex'), tel, nom: w.nom, code: w.code, res: w.res,
    won: w.t, t: Date.now(), app: DAYS[w.res] ? p.app : '', fileId: '', status: 'due' };
  S.claims.push(c);
  w.claim = c.id;
  wins.filter(x => x !== w).forEach(x => (x.dropped = true)); // un seul gain, choix définitif
  const v = claimView(c);
  await save();
  return v;
});
const prepareWa = b => {
  const tel = telOf(b.token), c = S.claims.find(c => c.id === Number(b.claim) && c.tel === tel);
  if (!c) throw new Refus('Reconnecte-toi avec ton code.', 401);
  if (isBlocked(tel)) throw new Refus('⛔ Ton accès est bloqué.', 403, blockedHelp(tel));
  needRate(tel, b.dev);
  if (c.waSent) {
    const k = cooldown(tel);
    return { already: true, label: LABEL[c.res], at: c.waSent, ms: k ? k.until - Date.now() : 0,
      help: helpLink('DEMANDE DÉJÀ ENVOYÉE', c.nom, tel, 'J’ai déjà envoyé ma demande de réclamation sur WhatsApp. Le site ne me permet plus de l’envoyer une deuxième fois'
        + (k ? ' et je ne peux pas réclamer un autre gain avant la fin du délai.' : '.'),
        ['✅ *Gain réclamé :* ' + LABEL[c.res], '🎟️ *Code :* ' + c.code, '📥 *Réclamé le :* ' + when(c.t) + ' (GMT)', '📤 *Demande envoyée le :* ' + when(c.waSent) + ' (GMT)',
          ...(k ? ['⏳ *Réclamation possible à partir du :* ' + when(k.until) + ' (GMT)', '⌛ *Temps restant :* ' + human(k.until - Date.now())] : [])], 'pouvez-vous vérifier ma situation ?') };
  }
  c.waSent = Date.now();
  return save().then(() => ({ id: c.id, text: msgClaim(c) }));
};
/* ---------- notification automatique à l'administrateur (CallMeBot) ---------- */
async function notifyAdmin(text) {
  if (!S.cfg.cmbKey) return false;
  try {
    const url = (process.env.CMB_URL || 'https://api.callmebot.com/whatsapp.php') + '?' + new URLSearchParams({ phone: '+' + S.cfg.wa, text, apikey: S.cfg.cmbKey });
    const r = await fetch(url, { signal: AbortSignal.timeout(12000) });
    const body = await r.text();
    const ok = r.status === 200 && !/apikey is invalid|not activated|ERROR:/i.test(body);
    if (!ok) console.error('CallMeBot ' + r.status + ' ' + body.slice(0, 200));
    return ok;
  } catch (e) { console.error('CallMeBot ' + e.message); return false; }
}
// l'envoi se fait hors du verrou pour ne pas bloquer les autres joueurs
app.post('/api/wa', async (req, res) => {
  try {
    const m = await locked(() => prepareWa(req.body || {}));
    if (!m.text) return res.json(m);
    if (await notifyAdmin(m.text)) {
      await locked(async () => { const c = S.claims.find(c => c.id === m.id); if (c) c.autoSent = true; await save(); });
      return res.json({ sent: true });
    }
    res.json({ url: 'https://wa.me/' + S.cfg.wa + '?text=' + encodeURIComponent(m.text) });
  } catch (e) { if (!(e instanceof Refus)) console.error(e); res.status(e.status || 500).json(Object.assign({ error: e instanceof Refus ? e.message : 'Erreur serveur, réessaie.' }, e.extra)); }
});

app.get('/api/file/:id', async (req, res) => {
  try {
    await locked(rotate);
    const c = S.claims.find(c => c.id === Number(req.params.id));
    if (!c || !same(req.query.k || '', c.secret) || isBlocked(c.tel)) return res.status(403).send('Lien refusé.');
    const f = fileFor(c), buf = f && (await db.get(f.id));
    if (!buf) return res.status(404).send('Fichier expiré ou pas encore disponible.');
    await locked(async () => { if (c.status !== 'done') { c.status = 'done'; c.auto = true; } await save(); });
    res.attachment(sentName(f.name, DAYS[c.res])).type('application/octet-stream').send(buf);
  } catch (e) { console.error(e); res.status(500).send('Erreur.'); }
});
route('/api/feedback', async (b, req) => {
  throttle(req, 10);
  const tel = telOf(b.token), text = clean(b.text, 500), note = Math.min(5, Math.max(0, parseInt(b.note, 10) || 0));
  if (!tel) throw new Refus('Reconnecte-toi avec ton code.', 401);
  if (!note || text.length < 3) throw new Refus('Choisis des étoiles ET écris un commentaire.');
  if (isRated(tel, clean(b.dev, 64))) return { ok: true };
  player(tel).rated = true;
  const dev = clean(b.dev, 64);
  if (dev) S.ratedDevs = [...new Set([...(S.ratedDevs || []), dev])];
  S.feedback.push({ nom: player(tel).nom, tel, text, note, t: Date.now() });
  S.feedback = S.feedback.slice(-5000);
  await save();
  return { ok: true };
});
app.get('/api/leaderboard', (req, res) => {
  const m = {};
  for (const p of S.plays) if (isPrize(p.res) && p.t > (S.cfg.rankSince || 0)) { m[p.tel] = m[p.tel] || { nom: p.nom, n: 0 }; m[p.tel].n++; }
  res.json(Object.values(m).sort((a, b) => b.n - a.n).slice(0, 10));
});

/* ----- webhook WhatsApp ----- */
app.get('/webhook', (req, res) => (BOT && req.query['hub.verify_token'] === WA_VERIFY ? res.send(String(req.query['hub.challenge'] || '')) : res.sendStatus(403)));
app.post('/webhook', (req, res) => {
  const sig = 'sha256=' + crypto.createHmac('sha256', WA_SECRET).update(req.raw || '').digest('hex');
  if (!BOT || !same(sig, req.headers['x-hub-signature-256'] || '')) return res.sendStatus(403);
  res.sendStatus(200);
  const base = process.env.RENDER_EXTERNAL_URL || 'https://' + req.get('host');
  for (const e of req.body.entry || []) for (const ch of e.changes || []) for (const m of (ch.value && ch.value.messages) || []) {
    const ref = /REF:\s*([0-9A-F]{8})/i.exec((m.text && m.text.body) || '');
    const c = ref && S.claims.find(c => c.ref === ref[1].toUpperCase());
    // seul le numéro qui a gagné reçoit le lot ; un même gain n'est pas renvoyé en boucle
    if (!c || c.tel.slice(-8) !== String(m.from).slice(-8) || c.botSent || c.sending || isBlocked(c.tel)) continue;
    c.sending = true;
    deliver(c, m.from, base).catch(e => console.error(e.message)).finally(() => { delete c.sending; });
  }
});

/* ----- admin ----- */
const chal = new Map();
const newChal = () => { const c = crypto.randomBytes(32).toString('base64url'); for (const [k, v] of chal) if (v < Date.now()) chal.delete(k); chal.set(c, Date.now() + 3e5); return c; };
const adminToken = () => { const e = Date.now() + 12 * 36e5; return 'S' + e + '.' + hmac('a' + e + S.adminHash); };
const validAdmin = t => { const m = /^S(\d+)\.([0-9a-f]{40})$/.exec(String(t || '')); return !!m && +m[1] > Date.now() && same(m[2], hmac('a' + m[1] + S.adminHash)); };
const hashCode = c => { const s = crypto.randomBytes(16).toString('hex'); return s + ':' + crypto.scryptSync(c, s, 32).toString('hex'); };
const checkCode = c => { if (!S.adminHash) return same(c, ADMIN); const [s, h] = S.adminHash.split(':'); return same(crypto.scryptSync(c, s, 32).toString('hex'), h); };
const fails = new Map();
const admin = (p, f) => route(p, async (b, req) => {
  if (!validAdmin(b.auth)) throw new Refus('Reconnecte-toi.', 401);
  return f(b, req);
});
route('/api/admin/login', async (b, req) => {
  const l = (fails.get(req.ip) || []).filter(t => Date.now() - t < 9e5);
  if (l.length >= 6) throw new Refus('Trop d’essais. Attends 15 minutes.', 429);
  if (!checkCode(String(b.password || ''))) { fails.set(req.ip, [...l, Date.now()]); throw new Refus('Code incorrect.', 401); }
  return { auth: adminToken() };
});
function playerAdmin(tel) {
  const p = S.players[tel] || {};
  const w = S.players[tel] ? waitFor(tel, '') : 0;
  return { tel, nom: p.nom || '', app: p.app || '', blocked: !!p.blocked, wait: w ? human(w) : '', cool: cooldown(tel) ? human(cooldown(tel).until - Date.now()) : '' };
}
admin('/api/admin/data', async () => {
  const due = S.claims.filter(c => c.status === 'due').map(c => {
    const f = fileFor(c);
    return { id: c.id, nom: c.nom, tel: c.tel, code: c.code, label: detail(c.res).replace(/\*/g, '') + (DAYS[c.res] ? '' : (Date.now() > endOf(c) ? ' — EXPIRÉE' : ' — valable jusqu’au ' + when(endOf(c)))), t: c.t, app: APPS[c.app] || '', isFile: !!DAYS[c.res], file: f ? '/api/file/' + c.id + '?k=' + c.secret : '',
      wa: 'https://wa.me/' + c.tel + '?text=' + encodeURIComponent(msgWin(c)) };
  });
  const groups = {};
  for (const p of S.plays) if (isPrize(p.res) && !p.claim && !p.dropped && !p.seen && !blocker(p)) (groups[p.tel] = groups[p.tel] || []).push(p);
  const waiting = Object.entries(groups).map(([tel, w]) => {
    const all = openWins(tel).filter(p => !blocker(p)), nom = w[w.length - 1].nom;
    const text = all.length > 1 ? msgChoose(nom, all) : msgWin({ nom, tel, code: all[0].code, res: all[0].res, won: all[0].t });
    return { tel, nom, many: all.length > 1, wa: 'https://wa.me/' + tel + '?text=' + encodeURIComponent(text), wins: w.map(x => ({ label: LABEL[x.res], t: x.t, code: x.code })) };
  });
  await save();
  return {
    persist: !!process.env.DATABASE_URL, due, waiting, feedback: S.feedback.slice().reverse().slice(0, 100), cfg: S.cfg, labels: LABEL, bot: BOT,
    players: Object.keys(S.players).map(playerAdmin),
    files: S.files.map(f => ({ id: f.id, app: f.app, days: remaining(f), name: sentName(f.name, remaining(f)) })),
    stats: { codes: Object.keys(S.codes).length, unused: Object.values(S.codes).filter(c => !c.tel).length, plays: S.plays.length, players: Object.keys(S.players).length },
    unused: Object.entries(S.codes).filter(([, c]) => !c.tel).slice(-100).reverse().map(([k, c]) => ({ code: k, spins: c.spins, plan: c.plan ? c.plan.join(', ') : '', limit: c.limit ? c.limit.n + ' / ' + c.limit.val + ' ' + UNIT_NAMES[c.limit.unit] : '', off: !!c.off })),
  };
});
admin('/api/admin/search', async b => {
  const tel = normPhone(b.tel);
  if (!tel) throw new Refus('Numéro invalide.');
  return { player: playerAdmin(tel), plays: S.plays.filter(p => p.tel === tel).reverse().map(p => ({ t: p.t, code: p.code, nom: p.nom, label: LABEL[p.res], type: p.type, state: p.claim ? 'réclamé' : p.dropped ? 'non retenu' : '', claimedAt: p.claim ? (S.claims.find(c => c.id === p.claim) || {}).t || 0 : 0 })),
    codes: Object.entries(S.codes).filter(([, c]) => c.tel === tel).map(([k, c]) => ({ code: k, left: left(c), t: c.usedAt })) };
});
admin('/api/admin/player', async b => {
  const tel = normPhone(b.tel);
  if (!tel) throw new Refus('Numéro invalide.');
  const p = player(tel);
  if (b.action === 'lift') p.lift = Date.now();
  else if (b.action === 'liftgain') p.liftGain = Date.now();
  else if (b.action === 'block') p.blocked = true;
  else if (b.action === 'unblock') p.blocked = false;
  else if (b.action === 'resetapp') p.app = '';
  else throw new Refus('Action inconnue.');
  await save();
  return playerAdmin(tel);
});
admin('/api/admin/done', async b => {
  if (b.claim) { const c = S.claims.find(c => c.id === Number(b.claim)); if (c) c.status = 'done'; }
  else S.plays.filter(p => p.tel === b.tel && !p.claim).forEach(p => (p.seen = true));
  await save();
  return { ok: true };
});
const CHOICES = ['alea', 'gagne', 'perdu', 'R', 'A5', ...Object.keys(LABEL).filter(isPrize)];
admin('/api/admin/gen', async b => {
  const n = Math.min(Math.max(parseInt(b.count, 10) || 0, 1), 500);
  const spins = Math.min(Math.max(parseInt(b.spins, 10) || 0, 1), 1000);
  let plan = null;
  if (Array.isArray(b.plan)) {
    if (b.plan.length !== spins || !b.plan.every(x => CHOICES.includes(x))) throw new Refus('Programmation invalide.');
    plan = b.plan;
  }
  let limit = null;
  if (b.limit) {
    if (!UNITS[b.limit.unit]) throw new Refus('Unité invalide.');
    limit = { n: Math.max(1, parseInt(b.limit.n, 10) || 1), val: Math.max(1, parseInt(b.limit.val, 10) || 1), unit: b.limit.unit };
  }
  const out = [], A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  while (out.length < n) {
    const code = Array.from({ length: 6 }, () => A[crypto.randomInt(A.length)]).join('');
    if (S.codes[code]) continue;
    S.codes[code] = { spins, used: 0, auto: 0, plan, limit, tel: '', usedAt: 0, created: Date.now() };
    out.push(code);
  }
  await save();
  return { codes: out };
});
admin('/api/admin/delcode', async b => { const c = S.codes[b.code]; if (c && !c.tel) delete S.codes[b.code]; await save(); return { ok: true }; });
admin('/api/admin/codeoff', async b => {
  const code = normCode(b.code), c = S.codes[code];
  if (!c) throw new Refus('Code introuvable.');
  c.off = !!b.off;
  await save();
  return { ok: true, code };
});
const RESETS = {
  classement: () => { S.cfg.rankSince = Date.now(); },
  historique: () => { S.plays = []; },
  reclamations: () => { S.claims = []; S.plays.forEach(p => { delete p.claim; p.dropped = true; }); },
  joueurs: () => { for (const t of Object.keys(S.players)) { const p = S.players[t]; S.players[t] = { nom: p.nom, app: '', lift: Date.now(), liftGain: Date.now(), blocked: false, rated: p.rated, devs: p.devs }; } },
  avis: () => { for (const f of S.feedback) player(f.tel).rated = true; S.feedback = []; },
  redemander: () => { S.cfg.askSince = Date.now(); S.ratedDevs = []; Object.values(S.players).forEach(p => (p.rated = false)); },
  leverLimites: () => { Object.values(S.players).forEach(p => (p.lift = Date.now())); },
  leverGains: () => { Object.values(S.players).forEach(p => (p.liftGain = Date.now())); },
  codesOff: () => { Object.values(S.codes).forEach(c => (c.off = true)); },
  codesOn: () => { Object.values(S.codes).forEach(c => (c.off = false)); },
  codes: () => { S.codes = {}; },
};
admin('/api/admin/reset', async b => {
  const parts = Object.keys(RESETS).filter(k => Array.isArray(b.parts) && b.parts.includes(k));
  if (!parts.length) throw new Refus('Coche au moins une case.');
  parts.forEach(k => RESETS[k]());
  await save();
  return { ok: true, parts };
});
admin('/api/admin/cfg', async b => {
  const C = S.cfg;
  if (b.site !== undefined) C.site = clean(b.site, 30).replace(/[^\p{L}\p{N} .\-]/gu, '') || C.site;
  if (b.price !== undefined) C.price = Math.max(0, Math.round(+b.price) || 0);
  if (b.wa !== undefined) C.wa = normPhone(b.wa) || C.wa;
  if (b.bonus !== undefined) C.bonus = Math.min(100, Math.max(0, +b.bonus || 0));
  if (b.coolH !== undefined) C.coolH = Math.max(0, +b.coolH || 0);
  if (b.discH !== undefined) C.discH = Math.max(0, +b.discH || 0);
  if (b.cmbKey !== undefined) C.cmbKey = clean(b.cmbKey, 40).replace(/\s/g, '');
  await save();
  return C;
});
admin('/api/admin/testwa', async () => {
  if (!S.cfg.cmbKey) throw new Refus('Enregistre d’abord ta clé CallMeBot.');
  if (!(await notifyAdmin('✅ Test ' + S.cfg.site + ' : la notification automatique fonctionne.'))) throw new Refus('Envoi refusé. Vérifie la clé et le numéro WhatsApp.');
  return { ok: true };
});

/* ---------- historiques : consulter et supprimer au choix ---------- */
const HIST = {
  plays: { list: () => S.plays, id: p => p.id, text: p => LABEL[p.res] + ' · code ' + p.code },
  claims: { list: () => S.claims, id: c => c.id, text: c => LABEL[c.res] + ' · code ' + c.code },
  avis: { list: () => S.feedback, id: f => f.t, text: f => '⭐'.repeat(f.note) + ' ' + f.text },
};
function histPick(b) {
  const H = HIST[b.type];
  if (!H) throw new Refus('Choisis un type d’historique.');
  const tel = String(b.tel || '').trim() ? normPhone(b.tel) : '';
  if (String(b.tel || '').trim() && !tel) throw new Refus('Numéro invalide.');
  const before = +b.days > 0 ? Date.now() - b.days * 864e5 : Infinity;
  return { H, items: H.list().filter(x => (!tel || x.tel === tel) && x.t < before) };
}
admin('/api/admin/histlist', async b => {
  const { H, items } = histPick(b);
  return { total: items.length, items: items.slice(-200).reverse().map(x => ({ id: H.id(x), t: x.t, tel: x.tel, nom: x.nom, text: H.text(x) })) };
});
admin('/api/admin/histdel', async b => {
  const { H, items } = histPick(b);
  const ids = Array.isArray(b.ids) ? new Set(b.ids.map(Number)) : null;
  if (!ids && b.all !== true) throw new Refus('Coche au moins une ligne.');
  const gone = new Set(ids ? items.filter(x => ids.has(H.id(x))) : items);
  if (b.type === 'plays') S.plays = S.plays.filter(x => !gone.has(x));
  else if (b.type === 'claims') {
    // le gain effacé ne redevient pas réclamable
    const done = new Set([...gone].map(c => c.id));
    S.plays.forEach(p => { if (done.has(p.claim)) { delete p.claim; p.dropped = true; } });
    S.claims = S.claims.filter(x => !gone.has(x));
  } else {
    gone.forEach(f => (player(f.tel).rated = true));
    S.feedback = S.feedback.filter(x => !gone.has(x));
  }
  await save();
  return { deleted: gone.size };
});
admin('/api/admin/upload', async b => {
  const days = Number(b.days), name = clean(b.name, 100).replace(/[\\/:*?"<>|]/g, '_');
  if (!APPS[b.app] || !Object.values(DAYS).includes(days) || !name) throw new Refus('Choisis l’application, la catégorie et le fichier.');
  const buf = Buffer.from(String(b.data || ''), 'base64');
  if (!buf.length || buf.length > 2e6) throw new Refus('Fichier vide ou trop gros (2 Mo maximum).');
  const id = crypto.randomBytes(12).toString('hex');
  await db.put(id, buf);
  const old = S.files.filter(f => f.app === b.app && remaining(f) === days); // remplace la case
  S.files = S.files.filter(f => !old.includes(f));
  S.files.push({ id, app: b.app, days, day: today(), name });
  for (const c of S.claims) if (old.some(f => f.id === c.fileId) && c.status === 'due') c.fileId = id;
  await save();
  for (const f of old) await db.del(f.id);
  return { ok: true };
});
admin('/api/admin/delfile', async b => { if (S.files.some(f => f.id === b.id)) { S.files = S.files.filter(f => f.id !== b.id); await save(); await db.del(b.id); } return { ok: true }; });
admin('/api/admin/password', async b => {
  const n = String(b.next || '');
  if (n.length < 8) throw new Refus('8 caractères minimum.');
  S.adminHash = hashCode(n); S.keys = {};
  await save();
  return { auth: adminToken() };
});
admin('/api/admin/source', async b => {
  if (!['server.js', 'index.html', 'package.json'].includes(b.name)) throw new Refus('Fichier inconnu.');
  return { text: fs.readFileSync(path.join(__dirname, b.name), 'utf8') };
});
admin('/api/admin/restore', async b => {
  const n = b.state, obj = x => x && typeof x === 'object' && !Array.isArray(x);
  if (!obj(n) || !obj(n.cfg) || !obj(n.codes) || !obj(n.players) || !Array.isArray(n.plays) || !Array.isArray(n.claims)) throw new Refus('Ce fichier n’est pas une sauvegarde du site.');
  // le code admin, l'empreinte et les fichiers Dark / NPV actuels sont conservés
  S = Object.assign({}, S, n, { cfg: Object.assign({}, S.cfg, n.cfg, { cmbKey: S.cfg.cmbKey }), files: S.files, adminHash: S.adminHash, keys: S.keys, seq: Math.max(S.seq, n.seq || 0) });
  await save();
  return { ok: true };
});
admin('/api/admin/backup', async () => ({ state: Object.assign({}, S, { cfg: Object.assign({}, S.cfg, { cmbKey: '' }), adminHash: '', keys: {} }) }));

/* ----- empreinte du téléphone (WebAuthn) ----- */
const rpOf = req => String(req.headers.host || '').split(':')[0];
function checkClient(req, b64, type) {
  try {
    const cd = JSON.parse(Buffer.from(String(b64), 'base64url')), u = new URL(cd.origin), exp = chal.get(cd.challenge);
    if (cd.type !== type || !exp || exp < Date.now() || u.hostname !== rpOf(req) || (u.protocol !== 'https:' && rpOf(req) !== 'localhost')) return null;
    chal.delete(cd.challenge);
    return cd;
  } catch (e) { return null; }
}
admin('/api/pk/options-register', async (b, req) => ({ challenge: newChal(), rpId: rpOf(req) }));
admin('/api/pk/register', async (b, req) => {
  if (!checkClient(req, b.clientDataJSON, 'webauthn.create') || ![-7, -257].includes(b.alg)) throw new Refus('Enregistrement refusé.');
  const spki = Buffer.from(String(b.publicKey), 'base64url');
  crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
  S.keys[clean(b.id, 500)] = { pub: spki.toString('base64'), alg: b.alg };
  await save();
  return { ok: true };
});
route('/api/pk/options-login', async (b, req) => {
  if (!Object.keys(S.keys).length) throw new Refus('Aucune empreinte : connecte-toi avec ton code, puis active-la dans Réglages.', 404);
  return { challenge: newChal(), rpId: rpOf(req), ids: Object.keys(S.keys) };
});
route('/api/pk/login', async (b, req) => {
  const k = S.keys[String(b.id)], ad = Buffer.from(String(b.authenticatorData), 'base64url');
  if (!checkClient(req, b.clientDataJSON, 'webauthn.get') || !k || ad.length < 37 || !ad.subarray(0, 32).equals(sha(rpOf(req))) || (ad[32] & 5) !== 5) throw new Refus('Empreinte refusée.', 401);
  const data = Buffer.concat([ad, crypto.createHash('sha256').update(Buffer.from(String(b.clientDataJSON), 'base64url')).digest()]);
  const pub = crypto.createPublicKey({ key: Buffer.from(k.pub, 'base64'), format: 'der', type: 'spki' });
  if (!crypto.verify('sha256', data, pub, Buffer.from(String(b.signature), 'base64url'))) throw new Refus('Empreinte refusée.', 401);
  return { auth: adminToken() };
});

openStore().then(() => app.listen(PORT, () => console.log(S.cfg.site + ' sur le port ' + PORT + (BOT ? ' (WhatsApp automatique activé)' : '')))).catch(e => { console.error(e); process.exit(1); });
