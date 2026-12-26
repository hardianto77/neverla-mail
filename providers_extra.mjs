// providers_extra.mjs — Live Outlook, Hotmail, iCloud, and EmailMux Gmail/Googlemail pools for Neverla Mail
import crypto from 'crypto';
import http from 'http';
import https from 'https';
import net from 'net';
import tls from 'tls';
import zlib from 'zlib';
import { extractOtp } from './realtime.mjs';
import {
  normalizeAddress,
  isGmailAddress,
  canonicalGmail,
  canonicalLocal,
  classifyGmailCategory,
  generateDotAliases,
  maskSenderAddress,
  savePoolSession,
  isInternalAccount,
  formatPoolAlias,
} from './gmail.mjs';

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const TEMPTF_BASE = (process.env.TEMPTF_BASE || 'https://temp.tf').replace(/\/$/, '');
const EMAILMUX_BASE = (process.env.EMAILMUX_BASE || 'https://emailmux.com').replace(/\/$/, '');
const EMAILMUX_SECRET = process.env.EMAILMUX_SECRET || 'yjd683c@47';
const TOR_SOCKS_HOST = process.env.TOR_SOCKS_HOST || '127.0.0.1';
const TOR_SOCKS_PORT = Number(process.env.TOR_SOCKS_PORT || 9050);

export const EXTERNAL_POOL_DOMAINS = ['outlook.com', 'hotmail.com', 'icloud.com'];

// Empirically verified LIVE base accounts on emailmux.com (dead/bouncing accounts excluded)
const EMAILMUX_LIVE_GMAIL_BASES = new Set([
  'ecawegivezow10',
  'ekaniladop14',
  'friedalmandos',
  'jakowihaf10',
  'lythanh65236',
  'xevuluruweq11',
]);
export const EMAILMUX_DEAD_GMAIL_BASES = new Set([
  'bushcalehrunk7o',
  'calhoungeraldnaxx5i9',
  'lucykelly6types',
]);
export const EMAILMUX_LIVE_HOTMAIL_BASES = new Set(['flopsox91']);
export const EMAILMUX_DEAD_HOTMAIL_BASES = new Set(['jodnyssa205', 'kggvoedeln78', 'mptnafl01']);
export const EMAILMUX_LIVE_ICLOUD_BASES = new Set([
  'dashuih2de',
  'lightfreemangr',
  'ninoflirtingcary',
  'ranked2pluto',
  'scented2check',
  'xuanle746674',
]);

export function isDeadExternalBase(domain, baseAccount) {
  const dom = String(domain || '').toLowerCase();
  const clean = canonicalLocal(String(baseAccount || '').split('@')[0]);
  if (!clean) return true;
  if (dom === 'hotmail.com' && EMAILMUX_DEAD_HOTMAIL_BASES.has(clean)) return true;
  if ((dom === 'gmail.com' || dom === 'googlemail.com') && EMAILMUX_DEAD_GMAIL_BASES.has(clean)) return true;
  return false;
}

// Empirically verified LIVE vs inbox-full Gmail base accounts on temp.tf
export const TEMPTF_LIVE_GMAIL_BASES = new Set(['balatcemre@gmail.com', 'yorhun277@gmail.com']);
export const TEMPTF_DEAD_GMAIL_BASES = new Set(['mansurkurtaran5@gmail.com', 'yavashuseyin15@gmail.com']);

const TAG_FIRST = [
  'adi', 'adit', 'agung', 'ahmad', 'aisyah', 'akbar', 'alex', 'alif', 'alina', 'alvin', 'alya', 'amanda',
  'amelia', 'amira', 'andi', 'andrew', 'angga', 'anisa', 'anita', 'anna', 'ardhi', 'ari', 'arif', 'arya',
  'aulia', 'ayu', 'azka', 'bagas', 'bayu', 'bella', 'bima', 'bintang', 'brian', 'budi', 'cahya', 'caleb',
  'chandra', 'chloe', 'citra', 'claire', 'clara', 'daniel', 'david', 'dedi', 'devi', 'dewi', 'dika', 'dimas',
  'dina', 'dinda', 'dylan', 'eka', 'elena', 'emily', 'emma', 'eric', 'erika', 'ethan', 'evan', 'fadil',
  'fahmi', 'fajar', 'farah', 'farhan', 'fauzan', 'felix', 'fikri', 'fiona', 'fitri', 'galang', 'gita',
  'grace', 'haikal', 'hana', 'hanif', 'haris', 'hasan', 'hendra', 'henry', 'ibrahim', 'ikhsan', 'ilham',
  'indah', 'indra', 'intan', 'iqbal', 'irfan', 'ivan', 'jason', 'jasmine', 'jihan', 'jordan', 'julia',
  'justin', 'kamila', 'karina', 'kartika', 'keisha', 'kelvin', 'kevin', 'khalid', 'kiara', 'krisna',
  'laras', 'laura', 'leo', 'leon', 'liam', 'liana', 'linda', 'lucas', 'lukman', 'luna', 'luthfi',
  'mahendra', 'malik', 'marcus', 'maulana', 'maya', 'melati', 'mia', 'michael', 'mira', 'nabila', 'nadia',
  'nadine', 'nafis', 'naila', 'nanda', 'nathan', 'naufal', 'nayla', 'nicole', 'nina', 'nisa', 'noah',
  'nova', 'nurul', 'oliver', 'olivia', 'omar', 'oscar', 'owen', 'pandu', 'putra', 'putri', 'rachel',
  'raditya', 'rafael', 'rafi', 'rahma', 'rahmat', 'raka', 'rama', 'randi', 'rani', 'ratna', 'rayhan',
  'regina', 'rehan', 'renata', 'reza', 'rian', 'ridho', 'ridwan', 'rifki', 'rina', 'rio', 'riska', 'rizal',
  'rizki', 'rizky', 'robert', 'rudi', 'ryan', 'sabrina', 'salma', 'samuel', 'sandra', 'sarah', 'satria',
  'sean', 'sekar', 'shafa', 'shania', 'sheila', 'shinta', 'sinta', 'sofia', 'sophia', 'steven', 'sultan',
  'surya', 'syifa', 'tania', 'tasya', 'taufik', 'teguh', 'tiara', 'tommy', 'umar', 'vera', 'victor',
  'viona', 'wahyu', 'widya', 'wulan', 'yasmin', 'yoga', 'yuda', 'yulia', 'yuna', 'yunita', 'yusuf',
  'zack', 'zahra', 'zaki', 'zidan', 'zoe'
];

export function makeRealisticTag() {
  const fn = TAG_FIRST[crypto.randomInt(TAG_FIRST.length)];
  const suffix = crypto.randomInt(10, 999);
  const randHex = crypto.randomBytes(2).toString('hex');
  return `${fn}${suffix}${randHex}`;
}

export function ensureExternalPoolSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS external_pool_sessions (
      address TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      domain TEXT NOT NULL,
      base_account TEXT NOT NULL,
      meta_json TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_eps_domain ON external_pool_sessions(domain);
    CREATE INDEX IF NOT EXISTS idx_eps_provider ON external_pool_sessions(provider);
  `);
}

function htmlToPlainText(html) {
  return String(html || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<head[^>]*>[\s\S]*?<\/head>/gi, ' ')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<\/(p|div|li|tr|h[1-6]|br)\s*>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

function emailMuxHeaders(email) {
  const ts = String(Date.now());
  const sig = crypto.createHash('md5').update(`${EMAILMUX_SECRET}${email}${ts}`).digest('hex');
  return {
    'User-Agent': BROWSER_UA,
    'Content-Type': 'application/json',
    Accept: 'application/json',
    Referer: `${EMAILMUX_BASE}/`,
    'X-API-Timestamp': ts,
    'X-API-Signature': sig,
  };
}

let _emxProxyUntil = 0;
let _torCircuitKey = `nv_${crypto.randomBytes(4).toString('hex')}`;

export function rotateTorCircuit() {
  _torCircuitKey = `nv_${crypto.randomBytes(4).toString('hex')}`;
  return _torCircuitKey;
}

function socks5TlsConnect(host, port, socksUser, socksPass, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(TOR_SOCKS_PORT, TOR_SOCKS_HOST);
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) { try { sock.destroy(); } catch {} reject(err); }
      else resolve(val);
    };
    const timer = setTimeout(() => done(new Error('tor socks5 timeout')), timeoutMs);
    sock.on('error', err => done(err));
    sock.once('connect', () => {
      sock.write(Buffer.from([0x05, 0x01, 0x02]));
    });
    let stage = 0;
    sock.on('data', (chunk) => {
      if (stage === 0) {
        if (chunk.length < 2 || chunk[1] !== 0x02) return done(new Error('socks5 auth unsupported'));
        const ub = Buffer.from(socksUser);
        const pb = Buffer.from(socksPass);
        sock.write(Buffer.concat([Buffer.from([0x01, ub.length]), ub, Buffer.from([pb.length]), pb]));
        stage = 1;
      } else if (stage === 1) {
        if (chunk.length < 2 || chunk[1] !== 0x00) return done(new Error('socks5 auth failed'));
        const hb = Buffer.from(host);
        const pBuf = Buffer.alloc(2);
        pBuf.writeUInt16BE(Number(port), 0);
        sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hb.length]), hb, pBuf]));
        stage = 2;
      } else if (stage === 2) {
        if (chunk.length < 2 || chunk[1] !== 0x00) return done(new Error(`socks5 connect ${chunk[1]}`));
        stage = 3;
        sock.removeAllListeners('data');
        const ts = tls.connect({ socket: sock, servername: host }, () => done(null, ts));
        ts.on('error', err => done(err));
      }
    });
  });
}

export async function torSocksFetch(targetUrl, { method = 'GET', headers = {}, body = null, timeoutMs = 15000, circuitKey = null } = {}) {
  const u = new URL(targetUrl);
  const port = u.port || (u.protocol === 'https:' ? 443 : 80);
  const ck = circuitKey || _torCircuitKey;
  const ts = await socks5TlsConnect(u.hostname, port, ck, ck, timeoutMs);
  return await new Promise((resolve, reject) => {
    const req = https.request({
      host: u.hostname,
      port: Number(port),
      path: u.pathname + u.search,
      method,
      headers: { ...headers, Host: u.host, 'Accept-Encoding': 'gzip, deflate' },
      createConnection: () => ts,
      timeout: timeoutMs,
    }, (resp) => {
      const chunks = [];
      resp.on('data', c => chunks.push(c));
      resp.on('end', () => {
        try { ts.destroy(); } catch {}
        let buf = Buffer.concat(chunks);
        const enc = String(resp.headers['content-encoding'] || '').toLowerCase();
        try {
          if (enc.includes('gzip')) buf = zlib.gunzipSync(buf);
          else if (enc.includes('deflate')) buf = zlib.inflateSync(buf);
        } catch {}
        const raw = buf.toString('utf8');
        resolve({
          status: resp.statusCode || 0,
          ok: (resp.statusCode || 0) >= 200 && (resp.statusCode || 0) < 300,
          headers: resp.headers,
          text: async () => raw,
          json: async () => JSON.parse(raw),
        });
      });
    });
    const timer = setTimeout(() => { try { req.destroy(new Error('tor https timeout')); ts.destroy(); } catch {} }, timeoutMs);
    req.on('close', () => clearTimeout(timer));
    req.on('error', err => { clearTimeout(timer); try { ts.destroy(); } catch {} reject(err); });
    if (body) req.write(body);
    req.end();
  });
}

function proxyHttpFetch(targetUrl, { method = 'GET', headers = {}, body = null, proxyHost = '127.0.0.1', proxyPort = 8118, timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const port = u.port || (u.protocol === 'https:' ? 443 : 80);
    const connectReq = http.request({
      host: proxyHost,
      port: proxyPort,
      method: 'CONNECT',
      path: `${u.hostname}:${port}`,
      timeout: timeoutMs,
    });
    const timer = setTimeout(() => { connectReq.destroy(new Error('proxy timeout')); }, timeoutMs);
    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        clearTimeout(timer);
        socket.destroy();
        return reject(new Error(`proxy CONNECT ${res.statusCode}`));
      }
      const req = https.request({
        host: u.hostname,
        port: Number(port),
        path: u.pathname + u.search,
        method,
        headers: { ...headers, Host: u.host },
        socket,
        servername: u.hostname,
        timeout: timeoutMs,
      }, (resp) => {
        const chunks = [];
        resp.on('data', c => chunks.push(c));
        resp.on('end', () => {
          clearTimeout(timer);
          socket.destroy();
          const raw = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: resp.statusCode,
            ok: resp.statusCode >= 200 && resp.statusCode < 300,
            headers: resp.headers,
            text: async () => raw,
            json: async () => JSON.parse(raw),
          });
        });
      });
      req.on('error', err => { clearTimeout(timer); socket.destroy(); reject(err); });
      if (body) req.write(body);
      req.end();
    });
    connectReq.on('error', err => { clearTimeout(timer); reject(err); });
    connectReq.end();
  });
}

async function emailMuxFetch(url, options = {}) {
  const { method = 'GET', headers = {}, body = null } = options;
  if (Date.now() > _emxProxyUntil) {
    try {
      const res = await fetch(url, { method, headers, body, signal: options.signal || AbortSignal.timeout(5000) });
      if (res.status !== 429 && res.status < 500) return res;
      if (res.status === 429) _emxProxyUntil = Date.now() + 10 * 60 * 1000;
    } catch {}
  }
  // Try Tor SOCKS5 with circuit rotation on 429 (fast 6s timeout per try)
  for (let i = 0; i < 3; i++) {
    try {
      const res = await torSocksFetch(url, { method, headers, body, timeoutMs: 6500, circuitKey: _torCircuitKey });
      if (res.status !== 429 && res.status < 500) return res;
      rotateTorCircuit();
    } catch {
      rotateTorCircuit();
    }
  }
  return await proxyHttpFetch(url, { method, headers, body, timeoutMs: 6000 });
}

function parseSenderRaw(raw) {
  const s = String(raw || 'unknown@unknown').trim();
  const m = s.match(/^(?:"?([^"<]*)"?\s*)?<([^>]+)>$/);
  if (m) return { fromName: (m[1] || '').trim() || null, rawFrom: (m[2] || '').trim() || s };
  return { fromName: null, rawFrom: s };
}

export function saveExternalSession(db, { address, provider, domain, baseAccount, meta = null, ttlSec = 5 * 86400 }) {
  if (!db) return null;
  const norm = normalizeAddress(address);
  const dom = domain || (norm.split('@')[1] || '');
  const nowSec = Math.floor(Date.now() / 1000);
  const expSec = nowSec + ttlSec;
  db.prepare(`INSERT OR REPLACE INTO external_pool_sessions
    (address, provider, domain, base_account, meta_json, created_at, expires_at)
    VALUES (?,?,?,?,?,?,?)`).run(
    norm, provider, dom, normalizeAddress(baseAccount || norm),
    meta ? JSON.stringify(meta) : null, nowSec, expSec
  );
  return { address: norm, provider, domain: dom, base_account: normalizeAddress(baseAccount || norm), expires_at: expSec };
}

export function findExternalSession(db, address) {
  if (!db || !address) return null;
  const norm = normalizeAddress(address);
  const nowSec = Math.floor(Date.now() / 1000);
  return db.prepare('SELECT * FROM external_pool_sessions WHERE address = ? AND (expires_at IS NULL OR expires_at > ?)').get(norm, nowSec) || null;
}

export async function activateEmailMuxAddress(address) {
  const norm = normalizeAddress(address);
  const url = `${EMAILMUX_BASE}/use-email?email=${encodeURIComponent(norm)}`;
  const res = await emailMuxFetch(url, {
    headers: emailMuxHeaders(norm),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`emailmux use-email HTTP ${res.status}`);
  const data = await res.json().catch(() => ({}));
  if (data && data.status === 'error') throw new Error(data.msg || 'emailmux activate error');
  return true;
}

export async function fetchEmailMuxRandom(domain = 'icloud.com', exclude = '', db = null, { allowPlus = false } = {}) {
  const dom = String(domain || 'icloud.com').toLowerCase();
  const muxKey = dom === 'gmail.com' ? (allowPlus ? 'gmail_plus' : 'gmail')
    : dom === 'googlemail.com' ? 'googlemail'
    : dom === 'outlook.com' ? 'outlook'
    : dom === 'hotmail.com' ? 'hotmail'
    : 'icloud';
  const excludedSet = new Set(
    String(exclude || '').split(',').map(x => normalizeAddress(x)).filter(Boolean)
  );

  let lastErr = null;
  let fallback = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await emailMuxFetch(`${EMAILMUX_BASE}/generate-email`, {
        method: 'POST',
        headers: {
          'User-Agent': BROWSER_UA,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Referer: `${EMAILMUX_BASE}/`,
        },
        body: JSON.stringify({ domains: [muxKey] }),
        signal: AbortSignal.timeout(7000),
      });
      if (res.status === 429) { rotateTorCircuit(); lastErr = new Error('emailmux HTTP 429'); continue; }
      if (!res.ok) { lastErr = new Error(`emailmux generate HTTP ${res.status}`); continue; }
      const data = await res.json();
      const email = normalizeAddress(data?.email || '');
      if (!email || !email.includes('@')) continue;

      const [localPart, gotDom] = email.split('@');
      const clean = canonicalLocal(localPart);
      if (isGmailAddress(email)) {
        if (!allowPlus && email.includes('+')) continue;
        if (EMAILMUX_DEAD_GMAIL_BASES.has(clean)) continue;
        if (EMAILMUX_LIVE_GMAIL_BASES.size && !EMAILMUX_LIVE_GMAIL_BASES.has(clean) && attempt < 1) continue;
        if (db && isInternalAccount(db, email)) continue;
      } else if (gotDom === 'hotmail.com') {
        if (EMAILMUX_DEAD_HOTMAIL_BASES.has(clean)) continue;
        if (EMAILMUX_LIVE_HOTMAIL_BASES.size && !EMAILMUX_LIVE_HOTMAIL_BASES.has(clean) && attempt < 1) continue;
      }

      const base = `${clean}@${gotDom}`;
      const cand = { address: email, base_account: base, domain: gotDom, provider: 'emailmux-pool' };
      if (!fallback) fallback = cand;
      if (excludedSet.has(email) && attempt < 4) continue;

      await activateEmailMuxAddress(email);
      if (db) {
        if (isGmailAddress(email)) {
          savePoolSession(db, { address: email, provider: 'emailmux-pool', baseAccount: canonicalGmail(email), token: 'emailmux-signed', expiresAt: Math.floor(Date.now() / 1000) + 7 * 86400 });
        } else {
          saveExternalSession(db, { address: email, provider: 'emailmux-pool', domain: gotDom, baseAccount: base });
        }
      }
      return {
        ...cand,
        canonical: isGmailAddress(email) ? canonicalGmail(email) : base,
        dot_variations: isGmailAddress(email) ? generateDotAliases(email, 16) : [email],
      };
    } catch (err) {
      lastErr = err;
    }
  }
  if (fallback) {
    try { await activateEmailMuxAddress(fallback.address); } catch {}
    if (db) {
      if (isGmailAddress(fallback.address)) {
        savePoolSession(db, { address: fallback.address, provider: 'emailmux-pool', baseAccount: canonicalGmail(fallback.address), token: 'emailmux-signed', expiresAt: Math.floor(Date.now() / 1000) + 7 * 86400 });
      } else {
        saveExternalSession(db, { address: fallback.address, provider: 'emailmux-pool', domain: fallback.domain, baseAccount: fallback.base_account });
      }
    }
    return {
      ...fallback,
      canonical: isGmailAddress(fallback.address) ? canonicalGmail(fallback.address) : fallback.base_account,
      dot_variations: isGmailAddress(fallback.address) ? generateDotAliases(fallback.address, 16) : [fallback.address],
    };
  }
  throw lastErr || new Error('emailmux pool unavailable');
}

export async function syncEmailMuxMailbox(db, address, onStored = null) {
  const target = normalizeAddress(address);
  if (!target || !target.includes('@')) return [];

  // Ensure activated if not yet recorded locally or marked pending
  const sess = isGmailAddress(target) ? null : findExternalSession(db, target);
  let needActivate = !sess && !isGmailAddress(target);
  if (sess && sess.meta_json) {
    try { if (JSON.parse(sess.meta_json)?.activated === false) needActivate = true; } catch {}
  }
  if (needActivate) {
    try {
      await activateEmailMuxAddress(target);
      const [l, d] = target.split('@');
      saveExternalSession(db, { address: target, provider: 'emailmux-pool', domain: d, baseAccount: `${canonicalLocal(l)}@${d}`, meta: { activated: true } });
    } catch {}
  }

  let list = [];
  try {
    const res = await emailMuxFetch(`${EMAILMUX_BASE}/emails?email=${encodeURIComponent(target)}`, {
      headers: emailMuxHeaders(target),
      signal: AbortSignal.timeout(10000),
    });
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data)) list = data;
    }
  } catch {}
  if (!list.length) return [];

  const inserted = [];
  const dom = target.split('@')[1] || '';
  const isGm = isGmailAddress(target);
  const canon = isGm ? canonicalGmail(target) : null;
  const tag = isGm ? (target.split('@')[0].split('+')[1] || null) : null;

  for (const m of list) {
    if (!m || !m.uuid || m.uuid === 'WelcomeToEmailMux') continue;
    const uid = String(m.uuid);
    const id = 'emx_' + crypto.createHash('sha1').update(`${target}:${uid}`).digest('hex').slice(0, 24);
    const existing = db.prepare('SELECT id, text, html, otp FROM messages WHERE id = ?').get(id);
    if (existing && (existing.text || existing.html) && existing.otp) continue;

    let html = '';
    try {
      const pageRes = await emailMuxFetch(`${EMAILMUX_BASE}/en/email/${encodeURIComponent(uid)}`, {
        headers: { 'User-Agent': BROWSER_UA, Referer: `${EMAILMUX_BASE}/` },
        signal: AbortSignal.timeout(10000),
      });
      if (pageRes.ok) {
        const pageHtml = await pageRes.text();
        const match = pageHtml.match(/<script[^>]*id="email-html-data"[^>]*>\s*([\s\S]*?)\s*<\/script>/i);
        if (match && match[1]) {
          try {
            const parsedHtml = JSON.parse(match[1]);
            html = typeof parsedHtml === 'string' ? parsedHtml : '';
          } catch {
            const rawStr = String(match[1]).trim();
            html = (rawStr && rawStr !== 'null') ? rawStr : '';
          }
        }
      }
    } catch {}

    const subject = String(m.subject || '(no subject)');
    const { fromName, rawFrom } = parseSenderRaw(m.sender);
    const fromAddr = maskSenderAddress(db, rawFrom);
    const receivedAt = (() => {
      const d = m.timestamp ? new Date(m.timestamp) : new Date();
      return Number.isNaN(d.getTime()) ? new Date() : d;
    })();
    let text = htmlToPlainText(html);
    if (!text && existing && existing.text) text = existing.text;
    if (!html && existing && existing.html) html = existing.html;
    const meta = extractOtp({ subject, text, html });
    const nowSec = Math.floor(Date.now() / 1000);
    const createdAt = Math.floor(receivedAt.getTime() / 1000) || nowSec;
    const expiresAt = new Date(receivedAt.getTime() + 5 * 86400000).toISOString();

    if (existing) {
      const nextOtp = meta.otp || existing.otp || null;
      if ((text && !existing.text) || (html && !existing.html) || (nextOtp && !existing.otp)) {
        db.prepare('UPDATE messages SET text = ?, text_derived = ?, html = ?, otp = ? WHERE id = ?')
          .run(text, text ? 0 : 1, html || null, nextOtp, id);
      } else {
        continue;
      }
    } else {
      db.prepare(`INSERT OR IGNORE INTO messages
        (id, address, alias, canonical, from_email, from_name, to_email, subject, date, seen, text, text_derived, html, attachments_json, expires_at, created_at, otp)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        id, target, tag || (dom !== 'gmail.com' ? target.split('@')[0] : null), canon,
        fromAddr, fromName, target, subject,
        receivedAt.toISOString(), 0, text, text ? 0 : 1, html || null,
        '[]', expiresAt, createdAt, meta.otp || null
      );
    }

    const payload = {
      id, to: target, from: fromAddr, from_name: fromName, subject,
      text, html, otp: meta.otp || null, otp_meta: meta,
      category: classifyGmailCategory({ from: fromAddr, subject, text }),
      date: receivedAt.toISOString(),
    };
    inserted.push(payload);
    if (typeof onStored === 'function') {
      try { onStored(payload); } catch {}
    }
  }
  return inserted;
}

export async function fetchTempTfRandom(domain = 'outlook.com', exclude = '', db = null) {
  const dom = String(domain || 'outlook.com').toLowerCase() === 'hotmail.com' ? 'hotmail.com' : 'outlook.com';
  const prov = dom === 'hotmail.com' ? 'hotmail' : 'outlook';
  const excludedSet = new Set(
    String(exclude || '').split(',').map(x => normalizeAddress(x)).filter(Boolean)
  );

  let lastErr = null;
  let fallback = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const res = await fetch(`${TEMPTF_BASE}/api/account?providers=${prov}&dot=1&plus=1`, {
        headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json', Referer: `${TEMPTF_BASE}/` },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) { lastErr = new Error(`temp.tf HTTP ${res.status}`); continue; }
      const data = await res.json();
      const email = normalizeAddress(data?.email || data?.address || '');
      if (!email || !email.includes('@')) continue;
      const [localPart, gotDom] = email.split('@');
      const base = `${canonicalLocal(localPart)}@${gotDom}`;
      const cand = { address: email, base_account: base, domain: gotDom, provider: 'temptf-pool', canonical: base, dot_variations: [email] };
      if (!fallback) fallback = cand;
      if (excludedSet.has(email) && attempt < 3) continue;
      if (db) saveExternalSession(db, { address: email, provider: 'temptf-pool', domain: gotDom, baseAccount: base });
      return cand;
    } catch (err) {
      lastErr = err;
    }
  }
  if (fallback) {
    if (excludedSet.has(fallback.address)) {
      const fresh = mintTempTfFallbackAlias(db, fallback.base_account, fallback.domain, 'temptf-pool');
      if (fresh) return fresh;
    }
    if (db) saveExternalSession(db, { address: fallback.address, provider: 'temptf-pool', domain: fallback.domain, baseAccount: fallback.base_account });
    return fallback;
  }
  throw lastErr || new Error('temp.tf pool unavailable');
}

export async function syncTempTfMailbox(db, address, onStored = null) {
  const target = normalizeAddress(address);
  if (!target || !target.includes('@')) return [];
  const [locPart, domPart] = target.split('@');
  if (domPart === 'googlemail.com') return [];
  if (domPart === 'gmail.com' && !locPart.includes('.') && !locPart.includes('+')) return [];

  let list = [];
  try {
    const res = await fetch(`${TEMPTF_BASE}/api/check`, {
      method: 'POST',
      headers: { 'User-Agent': BROWSER_UA, 'Content-Type': 'application/json', Accept: 'application/json', Referer: `${TEMPTF_BASE}/` },
      body: JSON.stringify({ email: target, wait: false }),
      signal: AbortSignal.timeout(12000),
    });
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data?.data)) list = data.data;
    }
  } catch {}
  if (!list.length) return [];

  const inserted = [];
  for (const m of list) {
    if (!m || (!m.id && !m.messageId && !m.subject)) continue;
    const rawId = String(m.id || m.messageId || `${m.subject}:${m.date}`);
    const id = 'ttf_' + crypto.createHash('sha1').update(`${target}:${rawId}`).digest('hex').slice(0, 24);
    if (db.prepare('SELECT 1 FROM messages WHERE id = ?').get(id)) continue;

    const isHtml = String(m.bodyContentType || '').toLowerCase() === 'html' || /<[a-z][\s\S]*>/i.test(String(m.body || ''));
    const html = isHtml ? String(m.body || '') : '';
    const text = isHtml ? htmlToPlainText(m.body || '') : String(m.body || '');
    const subject = String(m.subject || '(no subject)');
    const { fromName, rawFrom } = parseSenderRaw(m.from);
    const fromAddr = maskSenderAddress(db, rawFrom);
    const receivedAt = (() => {
      const d = m.date ? new Date(m.date) : new Date();
      return Number.isNaN(d.getTime()) ? new Date() : d;
    })();
    const meta = extractOtp({ subject, text, html });
    const nowSec = Math.floor(Date.now() / 1000);
    const createdAt = Math.floor(receivedAt.getTime() / 1000) || nowSec;
    const expiresAt = new Date(receivedAt.getTime() + 5 * 86400000).toISOString();

    db.prepare(`INSERT OR IGNORE INTO messages
      (id, address, alias, canonical, from_email, from_name, to_email, subject, date, seen, text, text_derived, html, attachments_json, expires_at, created_at, otp)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, target, null, null, fromAddr, fromName, target, subject,
      receivedAt.toISOString(), 0, text, text ? 0 : 1, html,
      '[]', expiresAt, createdAt, meta.otp || null
    );

    const payload = {
      id, to: target, from: fromAddr, from_name: fromName, subject,
      text, html, otp: meta.otp || null, otp_meta: meta,
      category: classifyGmailCategory({ from: fromAddr, subject, text }),
      date: receivedAt.toISOString(),
    };
    inserted.push(payload);
    if (typeof onStored === 'function') {
      try { onStored(payload); } catch {}
    }
  }
  return inserted;
}

function mintTempTfFallbackAlias(db, baseAccount, dom, provider = 'temptf-pool') {
  const baseLocal = String(baseAccount || '').split('@')[0].split('+')[0];
  if (!baseLocal) return null;
  const tag = makeRealisticTag();
  const addr = `${baseLocal}+${tag}@${dom}`;
  const canonical = `${baseLocal}@${dom}`;
  if (db) saveExternalSession(db, { address: addr, provider, domain: dom, baseAccount: canonical });
  return { address: addr, canonical, base_account: canonical, domain: dom, provider, dot_variations: [addr] };
}

async function mintEmailMuxIcloudAlias(db, baseAccount) {
  const baseLocal = String(baseAccount || '').split('@')[0].split('+')[0];
  if (!baseLocal) return null;
  const tag = makeRealisticTag();
  const addr = `${baseLocal}+${tag}@icloud.com`;
  const canonical = `${baseLocal}@icloud.com`;
  let activated = false;
  try {
    await activateEmailMuxAddress(addr);
    activated = true;
  } catch {}
  if (db) {
    saveExternalSession(db, {
      address: addr,
      provider: 'emailmux-pool',
      domain: 'icloud.com',
      baseAccount: canonical,
      meta: { activated }
    });
  }
  return { address: addr, canonical, base_account: canonical, domain: 'icloud.com', provider: 'emailmux-pool', dot_variations: [addr] };
}

export async function fetchTempTfGmailRandom(exclude = '', db = null, { style = 'dot' } = {}) {
  const excludedSet = new Set(
    String(exclude || '').split(',').map(x => canonicalGmail(x)).filter(Boolean)
  );
  const plusFlag = (style === 'plus' || style === 'dot_plus') ? '1' : '0';
  let fallback = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(`${TEMPTF_BASE}/api/account?providers=gmail&dot=1&plus=${plusFlag}`, {
        headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json', Referer: `${TEMPTF_BASE}/` },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) continue;
      const data = await res.json();
      const email = normalizeAddress(data?.email || '');
      if (!email || !isGmailAddress(email)) continue;
      const canon = canonicalGmail(email);
      if (TEMPTF_DEAD_GMAIL_BASES.has(canon)) continue;
      const localOnly = email.split('@')[0];
      if (!localOnly.includes('.') && !localOnly.includes('+')) continue;
      const cand = {
        address: email,
        account: canon,
        canonical: canon,
        provider: 'temptf-pool',
        live: true,
        dot_variations: generateDotAliases(email, 24),
      };
      if (!fallback) fallback = cand;
      if (!excludedSet.has(canon) || attempt >= 3) {
        if (db) {
          const expSec = Math.floor(Date.now() / 1000) + 5 * 86400;
          savePoolSession(db, { address: email, provider: 'temptf-pool', baseAccount: canon, token: 'temptf', expiresAt: expSec });
          try {
            const nowSec = Math.floor(Date.now() / 1000);
            db.prepare('INSERT OR IGNORE INTO gmail_aliases (alias, account, created_at) VALUES (?,?,?)').run(canon, canon, nowSec);
            db.prepare('INSERT OR IGNORE INTO gmail_aliases (alias, account, created_at) VALUES (?,?,?)').run(canon.replace(/@gmail\.com$/, '@googlemail.com'), canon, nowSec);
          } catch {}
        }
        return cand;
      }
    } catch {}
  }
  if (fallback) {
    if (db) {
      const expSec = Math.floor(Date.now() / 1000) + 5 * 86400;
      savePoolSession(db, { address: fallback.address, provider: 'temptf-pool', baseAccount: fallback.canonical, token: 'temptf', expiresAt: expSec });
    }
    return fallback;
  }
  const liveBases = Array.from(TEMPTF_LIVE_GMAIL_BASES);
  const avail = liveBases.filter(b => !excludedSet.has(b));
  const basePick = (avail.length ? avail : liveBases)[Math.floor(Math.random() * (avail.length ? avail.length : liveBases.length))];
  const fmtStyle = (style === 'plus' || style === 'dot_plus') ? style : 'dot';
  const fmt = formatPoolAlias(basePick, { style: fmtStyle, domain: 'gmail.com' });
  if (db) {
    const expSec = Math.floor(Date.now() / 1000) + 5 * 86400;
    savePoolSession(db, { address: fmt.address, provider: 'temptf-pool', baseAccount: fmt.canonical, token: 'temptf', expiresAt: expSec });
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      db.prepare('INSERT OR IGNORE INTO gmail_aliases (alias, account, created_at) VALUES (?,?,?)').run(fmt.canonical, fmt.canonical, nowSec);
    } catch {}
  }
  return { address: fmt.address, account: fmt.canonical, canonical: fmt.canonical, provider: 'temptf-pool', live: true, dot_variations: fmt.dot_variations };
}

async function dbFallbackExternalSession(db, dom, exclude = '') {
  if (!db) return null;
  const nowSec = Math.floor(Date.now() / 1000);
  const excl = new Set(String(exclude || '').split(',').map(x => normalizeAddress(x)).filter(Boolean));
  const rows = db.prepare('SELECT * FROM external_pool_sessions WHERE domain = ? AND (expires_at IS NULL OR expires_at > ?) ORDER BY RANDOM() LIMIT 24').all(dom, nowSec)
    .filter(r => !isDeadExternalBase(dom, r.base_account));
  const pick = rows.find(r => !excl.has(r.address)) || rows[0];
  if (dom === 'icloud.com') {
    const basePool = rows.length
      ? Array.from(new Set(rows.map(r => r.base_account)))
      : Array.from(EMAILMUX_LIVE_ICLOUD_BASES).map(b => `${b}@icloud.com`);
    const basePick = basePool[crypto.randomInt(basePool.length)];
    const minted = await mintEmailMuxIcloudAlias(db, basePick);
    if (minted) return minted;
  }
  if (!pick) return null;
  if ((dom === 'outlook.com' || dom === 'hotmail.com') && pick.provider === 'temptf-pool') {
    const fresh = mintTempTfFallbackAlias(db, pick.base_account, dom, pick.provider);
    if (fresh) return fresh;
  }
  return { address: pick.address, canonical: pick.base_account, base_account: pick.base_account, domain: pick.domain, provider: pick.provider, dot_variations: [pick.address] };
}

let _extRR = 0;

export async function allocateExternalPoolAddress(db, { domain = 'outlook.com', exclude = '' } = {}) {
  const dom = String(domain || 'outlook.com').toLowerCase();
  try {
    if (dom === 'icloud.com') {
      try {
        return await fetchEmailMuxRandom('icloud.com', exclude, db);
      } catch {
        const fb = await dbFallbackExternalSession(db, 'icloud.com', exclude);
        if (fb) return fb;
        throw new Error('icloud pool unavailable');
      }
    }
    if (dom === 'hotmail.com') {
      return await fetchTempTfRandom('hotmail.com', exclude, db);
    }
    if (dom === 'outlook.com') {
      return await fetchTempTfRandom('outlook.com', exclude, db);
    }
  } catch (err) {
    const fb = await dbFallbackExternalSession(db, dom, exclude);
    if (fb) return fb;
    throw err;
  }
  throw Object.assign(new Error(`Unsupported external pool domain: ${dom}`), { code: 'unsupported_domain' });
}

export async function syncExternalPoolMailbox(db, address, onStored = null) {
  const norm = normalizeAddress(address);
  const dom = norm.split('@')[1] || '';
  if (!EXTERNAL_POOL_DOMAINS.includes(dom)) return [];

  if (dom === 'icloud.com') {
    return await syncEmailMuxMailbox(db, norm, onStored);
  }
  const sess = findExternalSession(db, norm);
  if (sess && sess.provider === 'emailmux-pool') {
    return await syncEmailMuxMailbox(db, norm, onStored);
  }
  if (dom === 'hotmail.com' && EMAILMUX_LIVE_HOTMAIL_BASES.has(canonicalLocal(norm.split('@')[0]))) {
    return await syncEmailMuxMailbox(db, norm, onStored);
  }
  const res = await syncTempTfMailbox(db, norm, onStored);
  return res;
}

export function externalPoolStatus(db) {
  const nowSec = Math.floor(Date.now() / 1000);
  try {
    const byDomain = db.prepare('SELECT domain, provider, COUNT(*) AS sessions, COUNT(DISTINCT base_account) AS bases FROM external_pool_sessions WHERE expires_at IS NULL OR expires_at > ? GROUP BY domain, provider').all(nowSec);
    return {
      domains: EXTERNAL_POOL_DOMAINS,
      providers: ['temptf-pool', 'emailmux-pool'],
      capacity_accounts: { outlook: 51, hotmail: 51, icloud: EMAILMUX_LIVE_ICLOUD_BASES.size },
      active_sessions: byDomain,
    };
  } catch {
    return { domains: EXTERNAL_POOL_DOMAINS, providers: ['temptf-pool', 'emailmux-pool'], active_sessions: [] };
  }
}
