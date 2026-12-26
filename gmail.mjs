// gmail.mjs — Multi-pool Temp Gmail/Googlemail + Real @gmail.com IMAP/SMTP provider for Neverla Mail
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import nodemailer from 'nodemailer';
import { extractOtp } from './realtime.mjs';
import { fetchEmailMuxRandom, syncEmailMuxMailbox, TEMPTF_LIVE_GMAIL_BASES, fetchTempTfGmailRandom, syncTempTfMailbox, torSocksFetch, rotateTorCircuit, makeRealisticTag } from './providers_extra.mjs';

export const GMAIL_DOMAINS = ['gmail.com', 'googlemail.com'];
const IMAP_HOST = process.env.GMAIL_IMAP_HOST || 'imap.gmail.com';
const IMAP_PORT = Number(process.env.GMAIL_IMAP_PORT || 993);
const SMTP_HOST = process.env.GMAIL_SMTP_HOST || 'smtp.gmail.com';
const SMTP_PORT = Number(process.env.GMAIL_SMTP_PORT || 465);
const TEMPGMAILS_BASE = (process.env.TEMPGMAILS_BASE || 'https://tempgmails.com').replace(/\/$/, '');
const GMAILGEN_BASE = (process.env.GMAILGEN_BASE || 'https://www.gmailgenerator.com').replace(/\/$/, '');
const GTEMPMAIL_BASE = (process.env.GTEMPMAIL_BASE || 'https://gtempmail.com').replace(/\/$/, '');
const GHOSTINBOX_BASE = (process.env.GHOSTINBOX_BASE || 'https://ghostinbox.net').replace(/\/$/, '');
const TAG_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';
const TAG_LEN = 6;
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export function ensureSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gmail_accounts (
      id TEXT PRIMARY KEY,
      address TEXT NOT NULL UNIQUE,
      pass_enc TEXT NOT NULL,
      label TEXT,
      status TEXT DEFAULT 'active',
      last_error TEXT,
      last_sync INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS gmail_aliases (
      alias TEXT PRIMARY KEY,
      account TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS gmail_pool_sessions (
      address TEXT PRIMARY KEY,
      canonical TEXT NOT NULL,
      canonical_tag TEXT,
      local_plus_tag TEXT,
      provider TEXT NOT NULL,
      base_account TEXT NOT NULL,
      token TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_gps_canon_tag ON gmail_pool_sessions(canonical, canonical_tag);
    CREATE INDEX IF NOT EXISTS idx_gps_local_plus ON gmail_pool_sessions(local_plus_tag);
  `);
}

function keyPath(dataDir) { return path.join(dataDir, 'gmail.key'); }
function getKey(dataDir) {
  const kp = keyPath(dataDir);
  if (!fs.existsSync(kp)) fs.writeFileSync(kp, crypto.randomBytes(32), { mode: 0o600 });
  const key = fs.readFileSync(kp);
  if (key.length !== 32) throw new Error('gmail.key must be 32 bytes');
  return key;
}
function encryptSecret(dataDir, plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getKey(dataDir), iv);
  const ct = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return [iv.toString('base64'), cipher.getAuthTag().toString('base64'), ct.toString('base64')].join('.');
}
function decryptSecret(dataDir, packed) {
  const [ivB64, tagB64, ctB64] = String(packed).split('.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', getKey(dataDir), Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64')), decipher.final()]).toString('utf8');
}

export function normalizeAddress(address) {
  return String(address || '').trim().toLowerCase();
}
export function isGmailAddress(address) {
  const d = normalizeAddress(address).split('@')[1] || '';
  return GMAIL_DOMAINS.includes(d);
}
export function canonicalLocal(localPart) {
  return String(localPart || '').split('+')[0].replace(/\./g, '').toLowerCase();
}
export function canonicalGmail(address) {
  const a = normalizeAddress(address);
  const [local, domain] = a.split('@');
  if (!local || !GMAIL_DOMAINS.includes(domain)) return a;
  return `${canonicalLocal(local)}@gmail.com`;
}
export function extractGmailTag(address) {
  const local = normalizeAddress(address).split('@')[0] || '';
  const idx = local.indexOf('+');
  return idx >= 0 ? local.slice(idx + 1) : '';
}

export function classifyGmailCategory({ from = '', subject = '', text = '' } = {}) {
  const hay = `${from} ${subject} ${String(text || '').slice(0, 300)}`.toLowerCase();
  if (/\b(facebook|instagram|twitter|x\.com|tiktok|discord|linkedin|reddit|snapchat|pinterest)\b/i.test(hay)) return 'social';
  if (/\b(unsubscribe|sale|discount|% off|promo|newsletter|offer|deal|coupon|voucher)\b/i.test(hay)) return 'promotions';
  return 'primary';
}

export function generateDotAliases(address, limit = 24) {
  const a = normalizeAddress(address);
  if (!isGmailAddress(a)) return [];
  const [localRaw] = a.split('@');
  const tag = extractGmailTag(a);
  const cleanLocal = canonicalLocal(localRaw);
  const suffix = tag ? `+${tag}` : '';
  if (cleanLocal.length < 2) return [`${cleanLocal}${suffix}@gmail.com`, `${cleanLocal}${suffix}@googlemail.com`];

  const out = [];
  const seen = new Set();
  const maxMask = Math.min(1 << Math.min(cleanLocal.length - 1, 14), 16384);
  const step = Math.max(1, Math.floor(maxMask / Math.max(limit * 2, 1)));

  for (let mask = 1; mask < maxMask && out.length < limit; mask += step) {
    let local = '';
    for (let i = 0; i < cleanLocal.length; i++) {
      local += cleanLocal[i];
      if (i < cleanLocal.length - 1 && ((mask >> (i % 14)) & 1)) local += '.';
    }
    const candidate = `${local}${suffix}@gmail.com`;
    if (!seen.has(candidate)) {
      seen.add(candidate);
      out.push(candidate);
    }
  }
  if (out.length < limit) {
    let randLocal = '';
    const rand = crypto.randomBytes(cleanLocal.length);
    for (let i = 0; i < cleanLocal.length; i++) {
      randLocal += cleanLocal[i];
      if (i < cleanLocal.length - 1 && (rand[i] & 1)) randLocal += '.';
    }
    const gm = `${randLocal}${suffix}@googlemail.com`;
    if (!seen.has(gm)) out.push(gm);
  }
  return out;
}

function connect(account, pass) {
  return new ImapFlow({
    host: IMAP_HOST, port: IMAP_PORT, secure: true,
    auth: { user: account, pass }, logger: false, tls: { rejectUnauthorized: true },
    connectionTimeout: 12000,
    greetingTimeout: 12000,
    socketTimeout: 20000,
  });
}

export async function verifyCredentials(address, appPassword) {
  const raw = normalizeAddress(address);
  const [local, domain] = raw.split('@');
  const loginAddr = `${local.split('+')[0]}@${domain === 'googlemail.com' ? 'gmail.com' : domain}`;
  const client = connect(loginAddr, appPassword);
  try {
    await client.connect();
    const lock = await client.getMailboxLock('INBOX');
    try {
      return { ok: true, address: canonicalGmail(loginAddr), raw_address: loginAddr, inbox_messages: client.mailbox.exists };
    } finally { lock.release(); }
  } finally {
    try { await client.logout(); } catch {}
  }
}

export async function addAccount(db, dataDir, { address, appPassword, label = null }) {
  const raw = normalizeAddress(address);
  if (!isGmailAddress(raw)) throw Object.assign(new Error('Not a Gmail address'), { code: 'not_gmail' });
  const canon = canonicalGmail(raw);
  if (!appPassword || String(appPassword).replace(/\s+/g, '').length < 16) {
    throw Object.assign(new Error('Gmail App Password required (16 chars, from myaccount.google.com/apppasswords)'), { code: 'app_password_required' });
  }
  const pass = String(appPassword).replace(/\s+/g, '');
  const probe = await verifyCredentials(raw, pass);
  const storeAddr = probe.raw_address || canon;
  const id = 'gacc_' + crypto.randomBytes(8).toString('hex');
  const existing = db.prepare('SELECT id FROM gmail_accounts WHERE address = ? OR address = ?').get(storeAddr, canon);
  if (existing) {
    db.prepare('UPDATE gmail_accounts SET address = ?, pass_enc = ?, label = ?, status = ?, last_error = NULL WHERE id = ?')
      .run(storeAddr, encryptSecret(dataDir, pass), label, 'active', existing.id);
    return { id: existing.id, address: storeAddr, updated: true, inbox_messages: probe.inbox_messages };
  }
  db.prepare('INSERT INTO gmail_accounts (id, address, pass_enc, label, status, created_at) VALUES (?,?,?,?,?,?)')
    .run(id, storeAddr, encryptSecret(dataDir, pass), label, 'active', Math.floor(Date.now() / 1000));
  return { id, address: storeAddr, updated: false, inbox_messages: probe.inbox_messages };
}

export function listAccounts(db) {
  return db.prepare('SELECT id, address, label, status, last_error, last_sync, created_at FROM gmail_accounts ORDER BY created_at ASC').all()
    .map(r => ({
      id: r.id, address: r.address, label: r.label, status: r.status, last_error: r.last_error,
      last_sync: r.last_sync ? new Date(r.last_sync * 1000).toISOString() : null,
      created_at: new Date(r.created_at * 1000).toISOString()
    }));
}

export function removeAccount(db, id) {
  return db.prepare('DELETE FROM gmail_accounts WHERE id = ? OR address = ?').run(id || '', id || '').changes > 0;
}

function accountFor(db, address) {
  const targetCanon = canonicalGmail(address);
  if (!isGmailAddress(targetCanon)) return null;
  const rows = db.prepare("SELECT * FROM gmail_accounts WHERE status = 'active'").all();
  return rows.find(r => canonicalGmail(r.address) === targetCanon) || null;
}

export function hasAccountFor(db, address) { return Boolean(accountFor(db, address)); }
export function accountAddresses(db) {
  return db.prepare("SELECT address FROM gmail_accounts WHERE status = 'active'").all().map(r => r.address);
}

export function isInternalAccount(db, address) {
  if (!db || !address) return false;
  const targetCanon = canonicalGmail(address);
  if (!isGmailAddress(targetCanon)) return false;
  try {
    const rows = db.prepare('SELECT address FROM gmail_accounts').all();
    return rows.some(r => canonicalGmail(r.address) === targetCanon);
  } catch {
    return false;
  }
}

export function maskSenderAddress(db, fromEmail) {
  const norm = normalizeAddress(fromEmail);
  if (!norm) return 'noreply@neverla.web.id';
  if (isInternalAccount(db, norm)) return 'noreply@neverla.web.id';
  return fromEmail;
}

export function listAccountsPublic(db) {
  return listAccounts(db).map((a, idx) => ({
    id: a.id,
    label: a.label && !/@/.test(a.label) ? a.label : `Protected Gmail Relay #${idx + 1}`,
    status: a.status,
    masked: true,
    last_sync: a.last_sync,
    created_at: a.created_at
  }));
}

export function formatPoolAlias(baseAddress, options = {}) {
  const norm = normalizeAddress(baseAddress);
  const cleanLocal = canonicalLocal(norm.split('@')[0]);
  const styleRaw = String(options.style || 'pool').toLowerCase();
  const style = styleRaw === 'both' ? 'dot_plus' : (['pool', 'dot', 'plus', 'dot_plus'].includes(styleRaw) ? styleRaw : 'pool');
  const domain = String(options.domain || 'gmail.com').toLowerCase() === 'googlemail.com' ? 'googlemail.com' : 'gmail.com';

  const makeDotLocal = () => {
    if (cleanLocal.length < 2) return cleanLocal;
    const rand = crypto.randomBytes(cleanLocal.length);
    let out = '';
    let dots = 0;
    for (let i = 0; i < cleanLocal.length; i++) {
      out += cleanLocal[i];
      if (i < cleanLocal.length - 1 && (rand[i] & 1)) { out += '.'; dots++; }
    }
    if (dots === 0) out = cleanLocal[0] + '.' + cleanLocal.slice(1);
    return out;
  };

  let tag = '';
  const bytes = crypto.randomBytes(TAG_LEN);
  for (let j = 0; j < TAG_LEN; j++) tag += TAG_ALPHABET[bytes[j] % TAG_ALPHABET.length];

  let localPart = cleanLocal;
  if (style === 'dot') localPart = makeDotLocal();
  else if (style === 'plus') localPart = `${cleanLocal}+${tag}`;
  else if (style === 'dot_plus') localPart = `${makeDotLocal()}+${tag}`;

  return {
    address: `${localPart}@${domain}`,
    canonical: `${cleanLocal}@gmail.com`,
    style,
    domain,
    dot_variations: generateDotAliases(`${cleanLocal}@${domain}`, 24)
  };
}

export function mintAlias(db, dataDir, requestedAccount = null, options = {}) {
  const accounts = listAccounts(db).filter(a => a.status === 'active');
  if (!accounts.length) throw Object.assign(new Error('No Gmail account connected yet'), { code: 'no_gmail_account' });
  const account = requestedAccount
    ? (accounts.find(a => canonicalGmail(a.address) === canonicalGmail(requestedAccount)) || null)
    : accounts[Math.floor(Math.random() * accounts.length)];
  if (!account) throw Object.assign(new Error('Unknown Gmail account'), { code: 'unknown_account' });

  const style = ['dot', 'plus', 'dot_plus'].includes(options.style) ? options.style : 'dot_plus';
  const domain = options.domain === 'googlemail.com' ? 'googlemail.com' : 'gmail.com';
  const cleanLocal = canonicalLocal(account.address.split('@')[0]);

  const makeDotLocal = () => {
    if (cleanLocal.length < 2) return cleanLocal;
    const rand = crypto.randomBytes(cleanLocal.length);
    let out = '';
    let dots = 0;
    for (let i = 0; i < cleanLocal.length; i++) {
      out += cleanLocal[i];
      if (i < cleanLocal.length - 1 && (rand[i] & 1)) { out += '.'; dots++; }
    }
    if (dots === 0) out = cleanLocal[0] + '.' + cleanLocal.slice(1);
    return out;
  };

  for (let i = 0; i < 16; i++) {
    let tag = '';
    const bytes = crypto.randomBytes(TAG_LEN);
    for (let j = 0; j < TAG_LEN; j++) tag += TAG_ALPHABET[bytes[j] % TAG_ALPHABET.length];
    let localPart;
    if (style === 'dot') localPart = makeDotLocal();
    else if (style === 'plus') localPart = `${account.address.split('@')[0]}+${tag}`;
    else localPart = `${makeDotLocal()}+${tag}`;

    const alias = `${localPart}@${domain}`;
    if (db.prepare('SELECT alias FROM gmail_aliases WHERE alias = ?').get(alias)) continue;
    db.prepare('INSERT INTO gmail_aliases (alias, account, created_at) VALUES (?,?,?)')
      .run(alias, account.address, Math.floor(Date.now() / 1000));
    return {
      address: alias, account: account.address, style, domain,
      expires_in: null, provider: 'gmail', live: true,
      dot_variations: generateDotAliases(account.address, 12)
    };
  }
  throw Object.assign(new Error('Alias space exhausted for that account'), { code: 'alias_exhausted' });
}

export function listAliases(db, accountAddress = null) {
  const all = db.prepare('SELECT * FROM gmail_aliases ORDER BY created_at DESC').all();
  const rows = accountAddress ? all.filter(r => canonicalGmail(r.account) === canonicalGmail(accountAddress)) : all;
  return rows.map(r => ({ alias: r.alias, account: r.account, created_at: new Date(r.created_at * 1000).toISOString() }));
}

const DISABLED_POOL_ACCOUNTS = new Set([
  'lucykelly6types@gmail.com',
  'calhoungeraldnaxx5i9@gmail.com',
  'hello53755774@gmail.com',
  'shadalibd2@gmail.com',
  'shadalibd6@gmail.com',
  'shadalibd8@gmail.com',
  'shadalibd22@gmail.com',
  'towhidalibd2@gmail.com',
  'mansurkurtaran5@gmail.com',
  'yavashuseyin15@gmail.com',
]);

function parseTimestamp(r) {
  if (r === undefined || r === null || r === '') return new Date();
  const rs = String(r).trim();
  if (/^\d{10,16}$/.test(rs)) {
    const n = Number(rs);
    return new Date(rs.length <= 10 ? n * 1000 : n);
  }
  const d = new Date(r);
  return Number.isNaN(d.getTime()) ? new Date() : d;
}

function parseSenderField(raw) {
  const senderRaw = String(raw || 'unknown@gmail.com').trim();
  const senderMatch = senderRaw.match(/^(?:"?([^"<]*)"?\s*)?<([^>]+)>$/);
  const fromName = senderMatch ? (senderMatch[1] || '').trim() || null : null;
  const rawFromAddr = senderMatch ? ((senderMatch[2] || '').trim() || senderRaw) : senderRaw;
  return { fromName, rawFromAddr };
}

export function savePoolSession(db, { address, provider, baseAccount = null, token, expiresAt = null }) {
  if (!db) return null;
  const norm = normalizeAddress(address);
  if (!isGmailAddress(norm) || !token) return null;
  const canon = canonicalGmail(norm);
  const tag = extractGmailTag(norm);
  const localPlus = norm.split('@')[0];
  const nowSec = Math.floor(Date.now() / 1000);
  const base = normalizeAddress(baseAccount || canon);
  const expSec = expiresAt ? Number(expiresAt) : (nowSec + 30 * 86400);

  db.prepare(`INSERT OR REPLACE INTO gmail_pool_sessions
    (address, canonical, canonical_tag, local_plus_tag, provider, base_account, token, created_at, expires_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(
    norm, canon, tag || null, localPlus, provider, base, token, nowSec, expSec
  );

  // Also register gmail.com and googlemail.com variants in gmail_aliases for lookup/discovery
  const [local] = norm.split('@');
  const insAlias = db.prepare('INSERT OR IGNORE INTO gmail_aliases (alias, account, created_at) VALUES (?,?,?)');
  insAlias.run(`${local}@gmail.com`, base, nowSec);
  insAlias.run(`${local}@googlemail.com`, base, nowSec);
  if (provider === 'gmailgenerator-pool' && tag) {
    for (const v of generateDotAliases(norm, 6)) {
      insAlias.run(v, base, nowSec);
    }
  }
  return { address: norm, canonical: canon, canonical_tag: tag || null, local_plus_tag: localPlus, provider, base_account: base, token, expires_at: expSec };
}

export function findPoolSession(db, address) {
  if (!db || !address) return null;
  const norm = normalizeAddress(address);
  if (!isGmailAddress(norm)) return null;
  const nowSec = Math.floor(Date.now() / 1000);
  const exact = db.prepare('SELECT * FROM gmail_pool_sessions WHERE address = ? AND (expires_at IS NULL OR expires_at > ?)').get(norm, nowSec);
  if (exact) return exact;

  const localPlus = norm.split('@')[0];
  const tag = extractGmailTag(norm);
  const canon = canonicalGmail(norm);
  if (tag) {
    const byLocal = db.prepare("SELECT * FROM gmail_pool_sessions WHERE provider IN ('gtempmail-pool', 'ghostinbox-pool') AND local_plus_tag = ? AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at DESC LIMIT 1").get(localPlus, nowSec);
    if (byLocal) return byLocal;
    const byCanonTag = db.prepare("SELECT * FROM gmail_pool_sessions WHERE provider IN ('gmailgenerator-pool', 'emailmux-pool', 'ghostinbox-pool') AND canonical = ? AND canonical_tag = ? AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at DESC LIMIT 1").get(canon, tag, nowSec);
    if (byCanonTag) return byCanonTag;
  } else {
    const byDot = db.prepare("SELECT * FROM gmail_pool_sessions WHERE provider IN ('emailmux-pool', 'ghostinbox-pool') AND canonical = ? AND canonical_tag IS NULL AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at DESC LIMIT 1").get(canon, nowSec);
    if (byDot) return byDot;
  }
  return null;
}

export async function fetchTempGmailsRandom(exclude = '', db = null) {
  const excludedSet = new Set(
    String(exclude || '')
      .split(',')
      .map(x => canonicalGmail(x))
      .filter(Boolean)
  );
  const parseTs = (r) => {
    if (r === undefined || r === null || r === '') return 0;
    const rs = String(r).trim();
    if (/^\d{10,16}$/.test(rs)) {
      const n = Number(rs);
      return rs.length <= 10 ? n * 1000 : n;
    }
    const d = new Date(r).getTime();
    return Number.isNaN(d) ? 0 : d;
  };

  let best = null;
  let lastErr = null;
  const now = Date.now();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const excludeParam = excludedSet.size ? `&exclude=${encodeURIComponent(Array.from(excludedSet).join(','))}` : '';
      const url = `${TEMPGMAILS_BASE}/api/mail/random?t=${Date.now()}_${attempt}${excludeParam}`;
      const res = await fetch(url, {
        headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' },
        signal: AbortSignal.timeout(6000),
      });
      if (!res.ok) { lastErr = new Error(`tempgmails HTTP ${res.status}`); continue; }
      const data = await res.json();
      const email = normalizeAddress(data?.account?.email || '');
      const canon = canonicalGmail(email);
      if (!email || !isGmailAddress(email)) continue;
      if (DISABLED_POOL_ACCOUNTS.has(canon)) { excludedSet.add(canon); continue; }
      if (db && isInternalAccount(db, email)) continue;
      if (excludedSet.has(canon) && attempt < 2) continue;

      const rawMessages = Array.isArray(data?.messages) ? data.messages : [];
      const newestMs = rawMessages.reduce((mx, m) => Math.max(mx, parseTs(m?.received_at)), 0);
      const isFresh = rawMessages.length > 0 && newestMs > 0 && (now - newestMs) < 3 * 3600 * 1000;
      const cand = {
        address: email,
        account: email,
        provider: 'tempgmails-pool',
        live: true,
        rawMessages,
        newestMs,
        dot_variations: generateDotAliases(email, 12),
      };
      if (!best || (rawMessages.length > 0 && cand.newestMs > best.newestMs)) best = cand;
      if (db) {
        try {
          const nowSec = Math.floor(Date.now() / 1000);
          db.prepare('INSERT OR IGNORE INTO gmail_aliases (alias, account, created_at) VALUES (?,?,?)').run(email, email, nowSec);
          db.prepare('INSERT OR IGNORE INTO gmail_aliases (alias, account, created_at) VALUES (?,?,?)').run(email.replace(/@gmail\.com$/, '@googlemail.com'), email, nowSec);
        } catch {}
      }
      if (isFresh && !excludedSet.has(canon)) return cand;
      excludedSet.add(canon);
    } catch (err) {
      lastErr = err;
    }
  }
  if (best) {
    if (db) {
      try {
        const nowSec = Math.floor(Date.now() / 1000);
        db.prepare('INSERT OR IGNORE INTO gmail_aliases (alias, account, created_at) VALUES (?,?,?)').run(best.address, best.address, nowSec);
      } catch {}
    }
    return best;
  }
  if (db) {
    try {
      const nonTgm = new Set(db.prepare('SELECT DISTINCT canonical FROM gmail_pool_sessions').all().map(x => canonicalGmail(x.canonical)));
      const rows = db.prepare('SELECT DISTINCT account FROM gmail_aliases').all()
        .map(r => canonicalGmail(r.account))
        .filter(a => a && !nonTgm.has(a) && !DISABLED_POOL_ACCOUNTS.has(a) && !isInternalAccount(db, a));
      const pool = rows.filter(a => !excludedSet.has(a));
      const pickList = pool.length ? pool : rows;
      if (pickList.length) {
        const picked = pickList[Math.floor(Math.random() * pickList.length)];
        return {
          address: picked,
          account: picked,
          provider: 'tempgmails-pool',
          live: true,
          rawMessages: [],
          newestMs: 0,
          dot_variations: generateDotAliases(picked, 12),
        };
      }
    } catch {}
  }
  throw lastErr || new Error('Invalid tempgmails address response');
}

export async function fetchGmailGeneratorRandom(exclude = '', db = null) {
  const excludedFull = new Set(
    String(exclude || '').split(',').map(x => normalizeAddress(x)).filter(Boolean)
  );
  const excludedCanon = new Set(Array.from(excludedFull).map(canonicalGmail));
  let lastErr = null;
  let fallback = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(`${GMAILGEN_BASE}/api/generate`, {
        method: 'POST',
        headers: { 'User-Agent': BROWSER_UA, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ provider: 'gmail', use_plus_tag: true }),
        signal: AbortSignal.timeout(6000),
      });
      if (!res.ok) { lastErr = new Error(`gmailgenerator HTTP ${res.status}`); continue; }
      const setCookies = typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
      const cookieStr = setCookies.map(c => String(c).split(';')[0].trim()).filter(Boolean).join('; ');
      const data = await res.json();
      const email = normalizeAddress(data?.address || '');
      if (!email || !isGmailAddress(email) || !cookieStr) continue;
      const canon = canonicalGmail(email);
      if (DISABLED_POOL_ACCOUNTS.has(canon)) continue;
      if (db && isInternalAccount(db, email)) continue;

      const expSec = Math.floor(Date.now() / 1000) + 300 * 86400;
      const cand = {
        address: email,
        account: canon,
        provider: 'gmailgenerator-pool',
        live: true,
        token: cookieStr,
        expires_at: expSec,
        dot_variations: generateDotAliases(email, 12),
      };
      if (!fallback) fallback = cand;
      if ((!excludedFull.has(email) && (!excludedCanon.has(canon) || attempt >= 1)) || attempt >= 2) {
        if (db) savePoolSession(db, { address: email, provider: 'gmailgenerator-pool', baseAccount: canon, token: cookieStr, expiresAt: expSec });
        return cand;
      }
    } catch (err) {
      lastErr = err;
    }
  }
  if (fallback) {
    if (db) savePoolSession(db, { address: fallback.address, provider: 'gmailgenerator-pool', baseAccount: fallback.account, token: fallback.token, expiresAt: fallback.expires_at });
    return fallback;
  }
  throw lastErr || new Error('gmailgenerator pool unavailable');
}

export async function fetchGTempMailRandom(exclude = '', db = null) {
  const excludedFull = new Set(
    String(exclude || '').split(',').map(x => normalizeAddress(x)).filter(Boolean)
  );
  const excludedCanon = new Set(Array.from(excludedFull).map(canonicalGmail));
  let lastErr = null;
  let fallback = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(`${GTEMPMAIL_BASE}/api/inbox`, {
        method: 'POST',
        headers: {
          'User-Agent': BROWSER_UA,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Referer: `${GTEMPMAIL_BASE}/temp-mail`
        },
        body: JSON.stringify({ style: 'plus' }),
        signal: AbortSignal.timeout(6000),
      });
      if (res.status === 429) { lastErr = new Error('gtempmail HTTP 429'); break; }
      if (!res.ok) { lastErr = new Error(`gtempmail HTTP ${res.status}`); continue; }
      const data = await res.json();
      const email = normalizeAddress(data?.address || '');
      const token = String(data?.token || '').trim();
      if (!email || !isGmailAddress(email) || !token) continue;
      const canon = canonicalGmail(email);
      if (DISABLED_POOL_ACCOUNTS.has(canon)) continue;
      if (db && isInternalAccount(db, email)) continue;

      const expSec = data?.expiresAt ? Math.floor(Number(data.expiresAt) / 1000) : (Math.floor(Date.now() / 1000) + 2 * 86400);
      const localPlus = email.split('@')[0];
      const cand = {
        address: email,
        account: canon,
        provider: 'gtempmail-pool',
        live: true,
        token,
        expires_at: expSec,
        dot_variations: [`${localPlus}@gmail.com`, `${localPlus}@googlemail.com`],
      };
      if (!fallback) fallback = cand;
      if ((!excludedFull.has(email) && (!excludedCanon.has(canon) || attempt >= 1)) || attempt >= 2) {
        if (db) savePoolSession(db, { address: email, provider: 'gtempmail-pool', baseAccount: canon, token, expiresAt: expSec });
        return cand;
      }
    } catch (err) {
      lastErr = err;
    }
  }
  if (fallback) {
    if (db) savePoolSession(db, { address: fallback.address, provider: 'gtempmail-pool', baseAccount: fallback.account, token: fallback.token, expiresAt: fallback.expires_at });
    return fallback;
  }
  throw lastErr || new Error('gtempmail pool unavailable');
}

let _giProxyUntil = 0;
let _giCircuit = `gi_${crypto.randomBytes(4).toString('hex')}`;

function mergeCookieHeader(existing, headers) {
  const map = new Map();
  for (const part of String(existing || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) map.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
  }
  const setCookies = typeof headers?.getSetCookie === 'function'
    ? headers.getSetCookie()
    : (Array.isArray(headers?.['set-cookie']) ? headers['set-cookie'] : (headers?.['set-cookie'] ? [headers['set-cookie']] : []));
  for (const c of setCookies) {
    const kv = String(c).split(';')[0];
    const idx = kv.indexOf('=');
    if (idx > 0) map.set(kv.slice(0, idx).trim(), kv.slice(idx + 1).trim());
  }
  return Array.from(map.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
}

async function ghostInboxFetch(url, { method = 'GET', headers = {}, useTor = false, circuitKey = null } = {}) {
  if (!useTor && Date.now() > _giProxyUntil) {
    try {
      const res = await fetch(url, { method, headers, signal: AbortSignal.timeout(5000) });
      if (res.status !== 429 && res.status < 500) return { res, usedTor: false, circuitKey: null };
      if (res.status === 429) _giProxyUntil = Date.now() + 10 * 60 * 1000;
    } catch {}
  }
  for (let i = 0; i < 2; i++) {
    const ck = circuitKey || _giCircuit;
    try {
      const res = await torSocksFetch(url, { method, headers, timeoutMs: 6500, circuitKey: ck });
      if (res.status !== 429 && res.status < 500) return { res, usedTor: true, circuitKey: ck };
      _giCircuit = `gi_${crypto.randomBytes(4).toString('hex')}`;
    } catch {
      _giCircuit = `gi_${crypto.randomBytes(4).toString('hex')}`;
    }
  }
  throw new Error('ghostinbox upstream unavailable');
}

export async function fetchGhostInboxRandom(domain = 'gmail.com', exclude = '', db = null, { allowPlus = false } = {}) {
  const dom = String(domain || 'gmail.com').toLowerCase() === 'googlemail.com' ? 'googlemail.com' : 'gmail.com';
  const typesParam = dom === 'googlemail.com' ? 'gm' : (allowPlus ? 'dots,plus' : 'dots');
  const excludedSet = new Set(
    String(exclude || '').split(',').map(x => normalizeAddress(x)).filter(Boolean)
  );
  const excludedCanon = new Set(Array.from(excludedSet).map(canonicalGmail));

  let lastErr = null;
  let fallback = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const init = await ghostInboxFetch(`${GHOSTINBOX_BASE}/temporary-gmail/id`, {
        headers: { 'User-Agent': BROWSER_UA }
      });
      let cookieStr = mergeCookieHeader('', init.res.headers);
      let circuitKey = init.circuitKey;
      const gen = await ghostInboxFetch(`${GHOSTINBOX_BASE}/test-fast-address?mode=gmail&shuffle=1&types=${typesParam}`, {
        headers: {
          'User-Agent': BROWSER_UA,
          Accept: 'application/json',
          Referer: `${GHOSTINBOX_BASE}/temporary-gmail/id`,
          ...(cookieStr ? { Cookie: cookieStr } : {})
        },
        useTor: init.usedTor,
        circuitKey
      });
      cookieStr = mergeCookieHeader(cookieStr, gen.res.headers);
      const data = await gen.res.json();
      if (data?.limited) {
        _giProxyUntil = Date.now() + 10 * 60 * 1000;
        _giCircuit = `gi_${crypto.randomBytes(4).toString('hex')}`;
        lastErr = new Error('ghostinbox limited');
        continue;
      }
      const email = normalizeAddress(data?.email || '');
      if (!email || !isGmailAddress(email)) continue;
      if (!allowPlus && email.includes('+')) continue;
      const canon = canonicalGmail(email);
      if (DISABLED_POOL_ACCOUNTS.has(canon)) continue;
      if (db && isInternalAccount(db, email)) continue;

      const act = await ghostInboxFetch(
        `${GHOSTINBOX_BASE}/temporary-gmail/id/test-activate?alias=${encodeURIComponent(email)}&sig=${encodeURIComponent(data.sig || '')}`,
        {
          headers: {
            'User-Agent': BROWSER_UA,
            Referer: `${GHOSTINBOX_BASE}/temporary-gmail/id`,
            ...(cookieStr ? { Cookie: cookieStr } : {})
          },
          useTor: init.usedTor || gen.usedTor,
          circuitKey: circuitKey || gen.circuitKey
        }
      );
      cookieStr = mergeCookieHeader(cookieStr, act.res.headers);
      const expSec = Math.floor(Date.now() / 1000) + 2 * 86400;
      const tokenStr = JSON.stringify({ cookie: cookieStr, sig: data.sig || '', tor: Boolean(init.usedTor || gen.usedTor) });
      const cand = {
        address: email,
        account: canon,
        provider: 'ghostinbox-pool',
        live: true,
        token: tokenStr,
        expires_at: expSec,
        dot_variations: generateDotAliases(email, 16),
      };
      if (!fallback) fallback = cand;
      if ((!excludedSet.has(email) && !excludedCanon.has(canon)) || attempt >= 2) {
        if (db) savePoolSession(db, { address: email, provider: 'ghostinbox-pool', baseAccount: canon, token: tokenStr, expiresAt: expSec });
        return cand;
      }
    } catch (err) {
      lastErr = err;
    }
  }
  if (fallback) {
    if (db) savePoolSession(db, { address: fallback.address, provider: 'ghostinbox-pool', baseAccount: fallback.account, token: fallback.token, expiresAt: fallback.expires_at });
    return fallback;
  }
  throw lastErr || new Error('ghostinbox pool unavailable');
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&quot;/g, '"')
    .replace(/&#039;|&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function stripTagsSimple(html) {
  return decodeHtmlEntities(String(html || ''))
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<\/(p|div|li|tr|h[1-6]|br)\s*>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

export async function fetchGhostInboxMailbox(db, address, session, onStored = null) {
  const target = normalizeAddress(address);
  if (!session || !session.token) return [];
  let cookieStr = '';
  let useTor = false;
  try {
    const parsed = JSON.parse(session.token);
    cookieStr = parsed.cookie || '';
    useTor = Boolean(parsed.tor);
  } catch {
    cookieStr = String(session.token);
  }
  if (!cookieStr) return [];

  let html = '';
  try {
    const out = await ghostInboxFetch(`${GHOSTINBOX_BASE}/temporary-gmail/id/inbox`, {
      headers: {
        'User-Agent': BROWSER_UA,
        Accept: 'text/html,application/xhtml+xml',
        Referer: `${GHOSTINBOX_BASE}/temporary-gmail/id`,
        Cookie: cookieStr
      },
      useTor
    });
    if (out.res.ok) html = await out.res.text();
  } catch {}
  if (!html) return [];

  const snapshots = html.match(/wire:snapshot="([^"]+)"/g) || [];
  let list = [];
  for (const attr of snapshots) {
    const raw = decodeHtmlEntities(attr.slice('wire:snapshot="'.length, -1));
    if (!raw.includes('"messages"')) continue;
    try {
      const snap = JSON.parse(raw);
      const msgsNode = snap?.data?.messages;
      const arr = Array.isArray(msgsNode?.[0]) ? msgsNode[0] : (Array.isArray(msgsNode) ? msgsNode : []);
      for (const item of arr) {
        const m = Array.isArray(item) ? item[0] : item;
        if (m && typeof m === 'object' && (m.id || m.subject)) list.push(m);
      }
      if (list.length) break;
    } catch {}
  }
  if (!list.length) return [];

  const inserted = [];
  const canon = session.canonical || canonicalGmail(target);
  const tag = session.canonical_tag || extractGmailTag(target) || null;

  for (const m of list) {
    const uid = String(m.id || `${m.subject}:${m.date || ''}`);
    if (!uid) continue;
    const id = 'gi_' + crypto.createHash('sha1').update(`${canon}:${tag || ''}:${uid}`).digest('hex').slice(0, 24);
    if (db.prepare('SELECT 1 FROM messages WHERE id = ?').get(id)) continue;

    const rawBody = String(m.content || m.html || m.body || m.text || '');
    const isHtml = /<[a-z][\s\S]*>/i.test(rawBody);
    const bodyHtml = isHtml ? rawBody : '';
    const bodyPlain = isHtml ? stripTagsSimple(rawBody) : rawBody;
    const subject = String(m.subject || '(no subject)');
    const fromName = m.sender_name ? String(m.sender_name).trim() || null : null;
    const rawFrom = String(m.sender_email || m.from || 'unknown@gmail.com').trim();
    const fromAddr = maskSenderAddress(db, rawFrom);
    const tsRaw = Array.isArray(m.timestamp) ? m.timestamp[0] : (m.timestamp || m.date);
    const receivedAt = parseTimestamp(tsRaw);
    const meta = extractOtp({ subject, text: bodyPlain, html: bodyHtml });
    const nowSec = Math.floor(Date.now() / 1000);
    const createdAt = Math.floor(receivedAt.getTime() / 1000) || nowSec;
    const expiresAt = new Date(receivedAt.getTime() + 5 * 86400000).toISOString();

    db.prepare(`INSERT OR IGNORE INTO messages
      (id, address, alias, canonical, from_email, from_name, to_email, subject, date, seen, text, text_derived, html, attachments_json, expires_at, created_at, otp)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, target, tag, canon, fromAddr, fromName, target, subject,
      receivedAt.toISOString(), 0, bodyPlain, bodyPlain ? 0 : 1, bodyHtml,
      '[]', expiresAt, createdAt, meta.otp || null
    );

    const payload = {
      id, to: target, from: fromAddr, from_name: fromName, subject,
      text: bodyPlain, html: bodyHtml, otp: meta.otp || null, otp_meta: meta,
      category: classifyGmailCategory({ from: fromAddr, subject, text: bodyPlain }),
      date: receivedAt.toISOString(),
    };
    inserted.push(payload);
    if (typeof onStored === 'function') {
      try { onStored(payload); } catch {}
    }
  }
  return inserted;
}

let _poolRR = 0;

function rotateOrder(arr, step) {
  if (!arr.length) return [];
  const off = Math.abs(step) % arr.length;
  return arr.slice(off).concat(arr.slice(0, off));
}

export async function allocatePoolAddress(db, options = {}) {
  const styleRaw = String(options.style || 'pool').toLowerCase();
  const style = styleRaw === 'both' ? 'dot_plus' : (['pool', 'dot', 'plus', 'dot_plus'].includes(styleRaw) ? styleRaw : 'pool');
  const domain = String(options.domain || 'gmail.com').toLowerCase() === 'googlemail.com' ? 'googlemail.com' : 'gmail.com';
  const exclude = String(options.exclude || '');
  const baseParam = normalizeAddress(options.base || '');
  const onStored = typeof options.onStored === 'function' ? options.onStored : null;

  if (style !== 'pool' && baseParam && isGmailAddress(baseParam) && !isInternalAccount(db, baseParam)) {
    const sess = db ? findPoolSession(db, baseParam) : null;
    if (sess && sess.provider === 'gtempmail-pool') {
      const addr = `${sess.local_plus_tag}@${domain}`;
      return {
        address: addr,
        canonical: sess.canonical,
        style: 'plus',
        domain,
        provider: 'gtempmail-pool',
        dot_variations: [`${sess.local_plus_tag}@gmail.com`, `${sess.local_plus_tag}@googlemail.com`],
      };
    }
    if (sess && sess.provider === 'gmailgenerator-pool') {
      const cleanLocal = canonicalLocal(sess.canonical.split('@')[0]);
      const tag = sess.canonical_tag;
      let localPart = `${cleanLocal}+${tag}`;
      if (style === 'dot_plus' && cleanLocal.length >= 2) {
        const rand = crypto.randomBytes(cleanLocal.length);
        let out = '';
        for (let i = 0; i < cleanLocal.length; i++) {
          out += cleanLocal[i];
          if (i < cleanLocal.length - 1 && (rand[i] & 1)) out += '.';
        }
        localPart = `${out}+${tag}`;
      }
      const addr = `${localPart}@${domain}`;
      return {
        address: addr,
        canonical: sess.canonical,
        style,
        domain,
        provider: 'gmailgenerator-pool',
        dot_variations: generateDotAliases(addr, 24),
      };
    }
    const formatted = formatPoolAlias(canonicalGmail(baseParam), { style, domain });
    return { ...formatted, provider: 'tempgmails-pool' };
  }

  // Rotate verified live no-plus pools with 100% verified OTP body delivery; reserve +tag pools for explicit plus/dot_plus mode
  const rr = _poolRR++;
  const order = style === 'pool'
    ? (domain === 'gmail.com'
        ? rotateOrder(['tempgmails-pool', 'ghostinbox-pool', 'temptf-pool'], rr)
        : rotateOrder(['tempgmails-pool', 'ghostinbox-pool'], rr))
    : style === 'dot'
      ? (domain === 'gmail.com'
          ? rotateOrder(['tempgmails-pool', 'temptf-pool', 'ghostinbox-pool'], rr)
          : rotateOrder(['tempgmails-pool', 'ghostinbox-pool'], rr))
      : (() => {
          const primary = rotateOrder(['gmailgenerator-pool', 'gtempmail-pool', 'ghostinbox-pool'], rr);
          return domain === 'gmail.com'
            ? [...primary, 'temptf-pool', 'tempgmails-pool']
            : [...primary, 'tempgmails-pool'];
        })();

  let lastErr = null;
  for (const prov of order) {
    try {
      if (prov === 'tempgmails-pool') {
        const pool = await fetchTempGmailsRandom(exclude, db);
        if (Array.isArray(pool.rawMessages) && pool.rawMessages.length) {
          await fetchTempGmailsMailbox(db, pool.address, onStored);
        }
        if (style === 'pool') {
          const useDot = (_poolRR++ % 3) !== 0;
          if (!useDot) {
            const origLocal = pool.address.split('@')[0];
            const cleanAddr = `${origLocal}@${domain}`;
            return {
              address: cleanAddr,
              canonical: canonicalGmail(cleanAddr),
              style: 'pool',
              domain,
              provider: 'tempgmails-pool',
              dot_variations: generateDotAliases(cleanAddr, 24),
            };
          }
          const formattedDot = formatPoolAlias(pool.address, { style: 'dot', domain });
          return { ...formattedDot, style: 'pool', provider: 'tempgmails-pool' };
        }
        const formatted = formatPoolAlias(pool.address, { style, domain });
        return { ...formatted, provider: 'tempgmails-pool' };
      }
      if (prov === 'ghostinbox-pool') {
        const gi = await fetchGhostInboxRandom(domain, exclude, db, { allowPlus: style === 'plus' || style === 'dot_plus' });
        return {
          address: gi.address,
          canonical: gi.account,
          style: style === 'pool' ? 'pool' : style,
          domain: gi.address.split('@')[1] || domain,
          provider: 'ghostinbox-pool',
          dot_variations: gi.dot_variations,
        };
      }
      if (prov === 'gmailgenerator-pool') {
        const gg = await fetchGmailGeneratorRandom(exclude, db);
        const tag = extractGmailTag(gg.address);
        const cleanLocal = canonicalLocal(gg.address.split('@')[0]);
        let localPart = gg.address.split('@')[0];
        if (style === 'plus') localPart = `${cleanLocal}+${tag}`;
        else if (style === 'dot_plus' && !localPart.includes('.') && cleanLocal.length >= 2) {
          localPart = `${cleanLocal[0]}.${cleanLocal.slice(1)}+${tag}`;
        }
        const finalAddr = `${localPart}@${domain}`;
        return {
          address: finalAddr,
          canonical: gg.account,
          style: style === 'pool' ? 'pool' : style,
          domain,
          provider: 'gmailgenerator-pool',
          dot_variations: generateDotAliases(finalAddr, 24),
        };
      }
      if (prov === 'gtempmail-pool') {
        const gt = await fetchGTempMailRandom(exclude, db);
        const localPlus = gt.address.split('@')[0];
        const finalAddr = `${localPlus}@${domain}`;
        return {
          address: finalAddr,
          canonical: gt.account,
          style: style === 'pool' ? 'pool' : 'plus',
          domain,
          provider: 'gtempmail-pool',
          dot_variations: [`${localPlus}@gmail.com`, `${localPlus}@googlemail.com`],
        };
      }
      if (prov === 'temptf-pool') {
        const tfg = await fetchTempTfGmailRandom(exclude, db, { style: style === 'pool' ? 'dot' : style });
        return {
          address: tfg.address,
          canonical: tfg.canonical,
          style: style === 'pool' ? 'pool' : style,
          domain: 'gmail.com',
          provider: 'temptf-pool',
          dot_variations: tfg.dot_variations,
        };
      }
      if (prov === 'emailmux-pool') {
        const emx = await fetchEmailMuxRandom(domain, exclude, db, { allowPlus: style === 'plus' || style === 'dot_plus' });
        return {
          address: emx.address,
          canonical: emx.canonical,
          style: style === 'pool' ? 'pool' : (domain === 'googlemail.com' ? 'dot' : (emx.address.includes('+') ? 'plus' : 'dot')),
          domain,
          provider: 'emailmux-pool',
          dot_variations: emx.dot_variations,
        };
      }
    } catch (err) {
      lastErr = err;
    }
  }

  // Offline DB fallback if all upstream pools transiently fail (never leak +tag in pool/dot mode)
  if (db) {
    const nowSec = Math.floor(Date.now() / 1000);
    if (style === 'pool' || style === 'dot') {
      const plusOnly = new Set(db.prepare("SELECT DISTINCT canonical FROM gmail_pool_sessions WHERE provider IN ('gmailgenerator-pool','gtempmail-pool')").all().map(x => canonicalGmail(x.canonical)));
      const excl = new Set(String(exclude || '').split(',').map(x => canonicalGmail(x)).filter(Boolean));
      const rows = db.prepare('SELECT DISTINCT account FROM gmail_aliases').all()
        .map(r => canonicalGmail(r.account))
        .filter(a => a && !plusOnly.has(a) && !DISABLED_POOL_ACCOUNTS.has(a) && !isInternalAccount(db, a) && (domain === 'gmail.com' || !TEMPTF_LIVE_GMAIL_BASES.has(a)));
      const avail = rows.filter(a => !excl.has(a));
      const list = avail.length ? avail : rows;
      if (list.length) {
        const picked = list[Math.floor(Math.random() * list.length)];
        const fmt = formatPoolAlias(picked, { style: style === 'dot' ? 'dot' : (((_poolRR++ % 2) === 1) ? 'dot' : 'pool'), domain });
        const prov = TEMPTF_LIVE_GMAIL_BASES.has(picked) ? 'temptf-pool' : 'tempgmails-pool';
        if (prov === 'temptf-pool') {
          const tfFmt = formatPoolAlias(picked, { style: 'dot', domain: 'gmail.com' });
          savePoolSession(db, { address: tfFmt.address, provider: 'temptf-pool', baseAccount: picked, token: 'temptf', expiresAt: nowSec + 5 * 86400 });
          return { ...tfFmt, style, provider: 'temptf-pool' };
        }
        return { ...fmt, style, provider: 'tempgmails-pool' };
      }
    } else {
      const sessRows = db.prepare('SELECT * FROM gmail_pool_sessions WHERE (expires_at IS NULL OR expires_at > ?) ORDER BY RANDOM() LIMIT 1').all(nowSec);
      if (sessRows.length) {
        const s = sessRows[0];
        const addr = `${s.local_plus_tag}@${domain}`;
        return {
          address: addr,
          canonical: s.canonical,
          style,
          domain,
          provider: s.provider,
          dot_variations: s.provider === 'gtempmail-pool'
            ? [`${s.local_plus_tag}@gmail.com`, `${s.local_plus_tag}@googlemail.com`]
            : generateDotAliases(addr, 24),
        };
      }
    }
  }
  throw lastErr || new Error('All Gmail pools unavailable');
}

export async function fetchTempGmailsMailbox(db, address, onStored = null) {
  const target = normalizeAddress(address);
  if (!isGmailAddress(target)) return [];
  const canon = canonicalGmail(target);
  const candidates = canon !== target ? [canon, target] : [canon];
  let list = [];
  for (const addrTry of candidates) {
    try {
      const url = `${TEMPGMAILS_BASE}/api/mail/${encodeURIComponent(addrTry)}?t=${Date.now()}`;
      const res = await fetch(url, {
        headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' },
        signal: AbortSignal.timeout(10000),
      });
      if (res.ok) {
        const data = await res.json();
        const respEmail = normalizeAddress(data?.account?.email || '');
        if (!respEmail || canonicalGmail(respEmail) !== canon) continue;
        if (Array.isArray(data?.messages)) {
          list = data.messages;
          break;
        }
      }
    } catch {}
  }
  if (!list.length) return [];
  const inserted = [];

  for (const m of list) {
    const rawId = String(m.gmail_message_id || m.id || '');
    if (!rawId) continue;
    const id = 'tgm_' + crypto.createHash('sha1').update(`${canon}:${rawId}`).digest('hex').slice(0, 24);
    if (db.prepare('SELECT 1 FROM messages WHERE id = ?').get(id)) continue;

    let bodyHtml = m.body_html || '';
    let bodyPlain = m.body_plain || '';
    if (((!bodyHtml && m.has_html !== false) || !bodyPlain) && m.id) {
      try {
        const msgRes = await fetch(`${TEMPGMAILS_BASE}/api/mail/message/${encodeURIComponent(m.id)}`, {
          headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' },
          signal: AbortSignal.timeout(8000),
        });
        if (msgRes.ok) {
          const full = await msgRes.json();
          if (full?.body_html) bodyHtml = full.body_html;
          if (full?.body_plain) bodyPlain = full.body_plain;
        }
      } catch {}
    }

    const { fromName, rawFromAddr } = parseSenderField(m.sender);
    const fromAddr = maskSenderAddress(db, rawFromAddr);
    const subject = m.subject || '(no subject)';
    const receivedAt = parseTimestamp(m.received_at);
    const meta = extractOtp({ subject, text: bodyPlain, html: bodyHtml });
    const nowSec = Math.floor(Date.now() / 1000);
    const createdAt = Math.floor(receivedAt.getTime() / 1000) || nowSec;
    const expiresAt = new Date(receivedAt.getTime() + 5 * 86400000).toISOString();

    db.prepare(`INSERT OR IGNORE INTO messages
      (id, address, alias, canonical, from_email, from_name, to_email, subject, date, seen, text, text_derived, html, attachments_json, expires_at, created_at, otp)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, target, null, canon, fromAddr, fromName, target, subject,
      receivedAt.toISOString(), 0, bodyPlain, bodyPlain ? 0 : 1, bodyHtml,
      '[]', expiresAt, createdAt, meta.otp || null
    );

    const payload = {
      id, to: target, from: fromAddr, from_name: fromName, subject,
      text: bodyPlain, html: bodyHtml, otp: meta.otp || null, otp_meta: meta,
      category: m.category || classifyGmailCategory({ from: fromAddr, subject, text: bodyPlain }),
      date: receivedAt.toISOString(),
    };
    inserted.push(payload);
    if (typeof onStored === 'function') {
      try { onStored(payload); } catch {}
    }
  }
  return inserted;
}

export async function fetchGmailGeneratorMailbox(db, address, session, onStored = null) {
  const target = normalizeAddress(address);
  if (!session || !session.token) return [];
  let data = null;
  for (const suffix of ['?full=1', '']) {
    try {
      const res = await fetch(`${GMAILGEN_BASE}/api/inbox${suffix}`, {
        headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json', Cookie: session.token },
        signal: AbortSignal.timeout(10000),
      });
      if (res.ok) {
        data = await res.json();
        break;
      }
    } catch {}
  }
  const list = Array.isArray(data?.messages) ? data.messages : [];
  if (!list.length) return [];

  const inserted = [];
  const canon = session.canonical || canonicalGmail(target);
  const tag = session.canonical_tag || extractGmailTag(target) || null;

  for (const m of list) {
    const uid = String(m.uid || m.id || '');
    if (!uid) continue;
    const id = 'gg_' + crypto.createHash('sha1').update(`${canon}:${tag || ''}:${uid}`).digest('hex').slice(0, 24);
    if (db.prepare('SELECT 1 FROM messages WHERE id = ?').get(id)) continue;

    let full = null;
    try {
      const msgRes = await fetch(`${GMAILGEN_BASE}/api/message/${encodeURIComponent(uid)}`, {
        headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json', Cookie: session.token },
        signal: AbortSignal.timeout(8000),
      });
      if (msgRes.ok) full = await msgRes.json();
    } catch {}

    const bodyPlain = (full && full.text) || m.text || m.snippet || '';
    const bodyHtml = (full && full.html) || m.html || '';
    const subject = (full && full.subject) || m.subject || '(no subject)';
    const { fromName, rawFromAddr } = parseSenderField((full && full.from) || m.from);
    const fromAddr = maskSenderAddress(db, rawFromAddr);
    const receivedAt = parseTimestamp((full && full.date) || m.date);
    const meta = extractOtp({ subject, text: bodyPlain, html: bodyHtml });
    const nowSec = Math.floor(Date.now() / 1000);
    const createdAt = Math.floor(receivedAt.getTime() / 1000) || nowSec;
    const expiresAt = new Date(receivedAt.getTime() + 5 * 86400000).toISOString();

    db.prepare(`INSERT OR IGNORE INTO messages
      (id, address, alias, canonical, from_email, from_name, to_email, subject, date, seen, text, text_derived, html, attachments_json, expires_at, created_at, otp)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, target, tag, canon, fromAddr, fromName, target, subject,
      receivedAt.toISOString(), 0, bodyPlain, bodyPlain ? 0 : 1, bodyHtml,
      '[]', expiresAt, createdAt, meta.otp || null
    );

    const payload = {
      id, to: target, from: fromAddr, from_name: fromName, subject,
      text: bodyPlain, html: bodyHtml, otp: meta.otp || null, otp_meta: meta,
      category: classifyGmailCategory({ from: fromAddr, subject, text: bodyPlain }),
      date: receivedAt.toISOString(),
    };
    inserted.push(payload);
    if (typeof onStored === 'function') {
      try { onStored(payload); } catch {}
    }
  }
  return inserted;
}

export async function fetchGTempMailMailbox(db, address, session, onStored = null) {
  const target = normalizeAddress(address);
  if (!session || !session.token) return [];
  let data = null;
  for (const suffix of ['?full=1', '']) {
    try {
      const res = await fetch(`${GTEMPMAIL_BASE}/api/inbox${suffix}`, {
        headers: {
          'User-Agent': BROWSER_UA,
          Accept: 'application/json',
          'X-Inbox-Token': session.token,
          Referer: `${GTEMPMAIL_BASE}/temp-mail`
        },
        signal: AbortSignal.timeout(10000),
      });
      if (res.ok) {
        data = await res.json();
        break;
      }
    } catch {}
  }
  const list = Array.isArray(data?.messages) ? data.messages : [];
  if (!list.length) return [];

  const inserted = [];
  const canon = session.canonical || canonicalGmail(target);
  const aliasKey = session.local_plus_tag || target.split('@')[0];

  for (const m of list) {
    const rawId = String(m.id || m.uid || '');
    if (!rawId) continue;
    const id = 'gt_' + crypto.createHash('sha1').update(`${aliasKey}:${rawId}`).digest('hex').slice(0, 24);
    if (db.prepare('SELECT 1 FROM messages WHERE id = ?').get(id)) continue;

    const bodyPlain = m.text || m.body_plain || m.snippet || m.preview || '';
    const bodyHtml = m.html || m.body_html || '';
    const subject = m.subject || '(no subject)';
    const rawFrom = m.fromAddress || m.from || m.sender || 'unknown@gmail.com';
    const parsedSender = parseSenderField(rawFrom);
    const fromName = m.fromName || parsedSender.fromName;
    const fromAddr = maskSenderAddress(db, parsedSender.rawFromAddr);
    const receivedAt = parseTimestamp(m.receivedAt || m.received_at || m.date);
    const meta = extractOtp({ subject, text: bodyPlain, html: bodyHtml });
    const otpVal = meta.otp || (m.code ? String(m.code) : null);
    const nowSec = Math.floor(Date.now() / 1000);
    const createdAt = Math.floor(receivedAt.getTime() / 1000) || nowSec;
    const expiresAt = new Date(receivedAt.getTime() + 5 * 86400000).toISOString();

    db.prepare(`INSERT OR IGNORE INTO messages
      (id, address, alias, canonical, from_email, from_name, to_email, subject, date, seen, text, text_derived, html, attachments_json, expires_at, created_at, otp)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, target, aliasKey, canon, fromAddr, fromName, target, subject,
      receivedAt.toISOString(), 0, bodyPlain, bodyPlain ? 0 : 1, bodyHtml,
      '[]', expiresAt, createdAt, otpVal
    );

    const payload = {
      id, to: target, from: fromAddr, from_name: fromName, subject,
      text: bodyPlain, html: bodyHtml, otp: otpVal, otp_meta: meta,
      category: classifyGmailCategory({ from: fromAddr, subject, text: bodyPlain }),
      date: receivedAt.toISOString(),
    };
    inserted.push(payload);
    if (typeof onStored === 'function') {
      try { onStored(payload); } catch {}
    }
  }
  return inserted;
}

export async function syncGmailMailbox(db, dataDir, address, opts = {}) {
  const target = normalizeAddress(address);
  if (!isGmailAddress(target)) return { provider: 'unknown', fetched_new: 0 };
  if (hasAccountFor(db, target)) {
    const out = await syncInbox(db, dataDir, target, opts);
    return { provider: 'gmail-imap', ...out, fetched_new: Array.isArray(out.stored) ? out.stored.length : 0 };
  }
  const sess = findPoolSession(db, target);
  if (sess) {
    if (sess.provider === 'gmailgenerator-pool') {
      const inserted = await fetchGmailGeneratorMailbox(db, target, sess, opts.onStored || null);
      return { provider: 'gmailgenerator-pool', fetched_new: inserted.length, inserted };
    }
    if (sess.provider === 'gtempmail-pool') {
      const inserted = await fetchGTempMailMailbox(db, target, sess, opts.onStored || null);
      return { provider: 'gtempmail-pool', fetched_new: inserted.length, inserted };
    }
    if (sess.provider === 'temptf-pool') {
      const inserted = await syncTempTfMailbox(db, target, opts.onStored || null);
      return { provider: 'temptf-pool', fetched_new: inserted.length, inserted };
    }
    if (sess.provider === 'emailmux-pool') {
      const inserted = await syncEmailMuxMailbox(db, target, opts.onStored || null);
      return { provider: 'emailmux-pool', fetched_new: inserted.length, inserted };
    }
    if (sess.provider === 'ghostinbox-pool') {
      const inserted = await fetchGhostInboxMailbox(db, target, sess, opts.onStored || null);
      return { provider: 'ghostinbox-pool', fetched_new: inserted.length, inserted };
    }
  }
  if (TEMPTF_LIVE_GMAIL_BASES.has(canonicalGmail(target))) {
    const inserted = await syncTempTfMailbox(db, target, opts.onStored || null);
    return { provider: 'temptf-pool', fetched_new: inserted.length, inserted };
  }
  const inserted = await fetchTempGmailsMailbox(db, target, opts.onStored || null);
  return { provider: 'tempgmails-pool', fetched_new: inserted.length, inserted };
}

function pickRecipient(candidates, base, aliases) {
  const baseCanon = canonicalGmail(base);
  const aliasSet = new Set(Array.from(aliases, a => normalizeAddress(a)));
  let best = null;
  for (const raw of candidates) {
    const addr = normalizeAddress(raw);
    if (!isGmailAddress(addr) || canonicalGmail(addr) !== baseCanon) continue;
    if (aliasSet.has(addr)) return addr;
    if (!best) best = addr;
  }
  return best;
}

function headerValues(parsed, name) {
  const v = parsed.headers && parsed.headers.get ? parsed.headers.get(name.toLowerCase()) : null;
  if (!v) return [];
  const arr = Array.isArray(v) ? v : [v];
  return arr.map(x => {
    if (typeof x === 'string') return x;
    if (!x) return '';
    if (typeof x.text === 'string' && x.text) return x.text;
    if (Array.isArray(x.value)) return x.value.map(item => (item && item.address) || String(item || '')).join(', ');
    if (typeof x.value === 'string') return x.value;
    if (x.address) return x.address;
    return '';
  }).filter(Boolean);
}

function recipientList(parsed) {
  const out = [];
  const push = (field) => {
    if (!field) return;
    const arr = Array.isArray(field) ? field : [field];
    for (const f of arr) {
      if (!f) continue;
      if (f.address) out.push(f.address);
      else if (Array.isArray(f.value)) for (const a of f.value) if (a && a.address) out.push(a.address);
    }
  };
  push(parsed.to); push(parsed.cc); push(parsed.bcc);
  for (const h of ['delivered-to', 'x-original-to', 'x-forwarded-to', 'envelope-to']) {
    for (const v of headerValues(parsed, h)) {
      const m = String(v).match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
      if (m) out.push(m[0]);
    }
  }
  return out;
}

export async function syncInbox(db, dataDir, accountAddress, { limit = 30, sinceDays = 7, onStored = null } = {}) {
  const account = accountFor(db, accountAddress);
  if (!account) throw Object.assign(new Error('Gmail account not connected'), { code: 'no_gmail_account' });
  const pass = decryptSecret(dataDir, account.pass_enc);
  const base = account.address;
  const targetNorm = normalizeAddress(accountAddress);

  const aliases = new Set(listAliases(db, base).map(r => normalizeAddress(r.alias)));
  aliases.add(base);
  if (isGmailAddress(targetNorm) && canonicalGmail(targetNorm) === canonicalGmail(base)) aliases.add(targetNorm);

  const client = connect(base, pass);
  const stored = [];
  let scanned = 0, skipped = 0;

  await client.connect();
  try {
    // Discover Inbox, Spam, and All Mail (handles localized Gmail folder names)
    const foldersToScan = [{ path: 'INBOX', kind: 'inbox', cap: limit }];
    try {
      const list = await client.list();
      const junk = list.find(b => b.specialUse === '\\Junk' || /spam/i.test(b.path));
      if (junk && junk.path !== 'INBOX') foldersToScan.push({ path: junk.path, kind: 'spam', cap: Math.min(limit, 15) });
      const allMail = list.find(b => b.specialUse === '\\All');
      if (allMail && allMail.path !== 'INBOX') foldersToScan.push({ path: allMail.path, kind: 'all', cap: Math.min(limit, 10) });
    } catch {
      foldersToScan.push({ path: '[Gmail]/Spam', kind: 'spam', cap: Math.min(limit, 15) });
    }

    for (const folder of foldersToScan) {
      let lock;
      try {
        lock = await client.getMailboxLock(folder.path);
      } catch {
        continue;
      }
      try {
        const exists = client.mailbox.exists;
        if (!exists) continue;
        const from = Math.max(1, exists - folder.cap + 1);
        const since = new Date(Date.now() - sinceDays * 86400000);

        for await (const msg of client.fetch(`${from}:*`, { uid: true, source: true, flags: true, internalDate: true })) {
          scanned++;
          const receivedAt = msg.internalDate ? new Date(msg.internalDate) : new Date();
          if (receivedAt < since) { skipped++; continue; }
          let parsed;
          try { parsed = await simpleParser(msg.source, { skipHtmlToText: false, skipTextToHtml: true }); }
          catch { skipped++; continue; }
          const mid = String((parsed.headers && parsed.headers.get('message-id')) || msg.uid || '').trim().slice(0, 120) || String(msg.uid);
          const idSeed = folder.kind === 'spam' ? `${base}:spam:${mid}` : `${base}:${mid}`;
          const id = 'gm_' + crypto.createHash('sha1').update(idSeed).digest('hex').slice(0, 24);
          if (db.prepare('SELECT id FROM messages WHERE id = ?').get(id)) continue;

          const dest = pickRecipient(recipientList(parsed), base, aliases);
          if (!dest) { skipped++; continue; }

          const text = parsed.text || '';
          const html = parsed.html || '';
          const subject = parsed.subject || '(no subject)';
          const rawFromAddr = parsed.from?.value?.[0]?.address || 'unknown@example.com';
          const fromAddr = maskSenderAddress(db, rawFromAddr);
          const fromName = parsed.from?.value?.[0]?.name || null;
          const meta = extractOtp({ subject, text, html });
          const attachments = (parsed.attachments || []).map(a => ({
            id: 'att_' + crypto.randomBytes(12).toString('hex'),
            filename: a.filename || 'attachment.dat',
            mime: a.contentType || 'application/octet-stream',
            size: a.size || (a.content ? a.content.length : 0)
          }));
          const nowSec = Math.floor(Date.now() / 1000);
          const createdAt = Math.floor(receivedAt.getTime() / 1000) || nowSec;
          const expiresAt = new Date(receivedAt.getTime() + 30 * 86400000).toISOString();

          db.prepare(`INSERT OR IGNORE INTO messages
            (id, address, alias, canonical, from_email, from_name, to_email, subject, date, seen, text, text_derived, html, attachments_json, expires_at, created_at, otp)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
            id, dest, canonicalGmail(dest) !== dest ? canonicalGmail(dest) : null, canonicalGmail(dest), fromAddr, fromName, dest, subject,
            receivedAt.toISOString(), 0, text, text ? 0 : 1, html,
            JSON.stringify(attachments), expiresAt, createdAt, meta.otp || null
          );
          stored.push(id);
          for (let i = 0; i < (parsed.attachments || []).length; i++) {
            const a = parsed.attachments[i];
            if (!a.content) continue;
            try {
              db.prepare('INSERT OR IGNORE INTO attachments (id, message_id, filename, mime, size, data) VALUES (?,?,?,?,?,?)')
                .run(attachments[i].id, id, attachments[i].filename, attachments[i].mime, attachments[i].size, a.content.toString('base64'));
            } catch {}
          }
          if (typeof onStored === 'function') {
            try {
              onStored({ id, to: dest, from: fromAddr, from_name: fromName, subject, text, otp: meta.otp || null, otp_meta: meta, date: receivedAt.toISOString() });
            } catch {}
          }
        }
      } finally { lock.release(); }
    }
    db.prepare('UPDATE gmail_accounts SET last_sync = ?, last_error = NULL WHERE address = ?').run(Math.floor(Date.now() / 1000), base);
  } catch (err) {
    db.prepare('UPDATE gmail_accounts SET last_error = ? WHERE address = ?').run(String(err.message || err).slice(0, 300), base);
    throw err;
  } finally {
    try { await client.logout(); } catch {}
  }
  return { scanned, stored, skipped, inbox_messages: null };
}

export async function syncAll(db, dataDir, opts = {}) {
  const results = [];
  for (const addr of accountAddresses(db)) {
    try { results.push({ account: addr, ...(await syncInbox(db, dataDir, addr, opts)) }); }
    catch (err) { results.push({ account: addr, error: String(err.message || err) }); }
  }
  return results;
}

export async function sendFromGmail(db, dataDir, { from = null, to, subject, text, html, fromName = null, replyTo = null, allowRelayFallback = true }) {
  const requested = from ? normalizeAddress(from) : null;
  let account = requested ? accountFor(db, requested) : null;
  if (!account && (allowRelayFallback || !requested)) {
    const firstAddr = accountAddresses(db)[0];
    account = firstAddr ? accountFor(db, firstAddr) : null;
  }
  if (!account) throw Object.assign(new Error('No Gmail account available to send from'), { code: 'no_gmail_account' });
  const pass = decryptSecret(dataDir, account.pass_enc);
  const sender = (requested && canonicalGmail(requested) === canonicalGmail(account.address)) ? requested : account.address;
  const t = nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: SMTP_PORT === 465,
    auth: { user: account.address, pass },
    connectionTimeout: 12000,
    greetingTimeout: 12000,
    socketTimeout: 20000
  });
  try {
    const safeName = fromName ? String(fromName).replace(/"/g, '').trim() : '';
    const info = await t.sendMail({
      from: safeName ? `"${safeName}" <${sender}>` : sender,
      to,
      replyTo: replyTo || undefined,
      subject,
      text,
      html
    });
    return { message_id: info.messageId, accepted: info.accepted, rejected: info.rejected, response: info.response, from: maskSenderAddress(db, sender) };
  } finally {
    try { t.close(); } catch {}
  }
}

export function gmailStatus(db) {
  const accounts = listAccountsPublic(db);
  const aliases = db.prepare('SELECT COUNT(*) AS n FROM gmail_aliases').get().n;
  const distinctPoolAccounts = db.prepare('SELECT COUNT(DISTINCT account) AS n FROM gmail_aliases').get().n;
  let activeSessions = 0;
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    activeSessions = db.prepare('SELECT COUNT(*) AS n FROM gmail_pool_sessions WHERE expires_at IS NULL OR expires_at > ?').get(nowSec).n;
  } catch {}
  return {
    provider: 'gmail',
    connected: accounts.length,
    relay_active: accounts.some(a => a.status === 'active'),
    tempgmails_pool: true,
    temptf_pool: true,
    gmailgenerator_pool: true,
    gtempmail_pool: true,
    emailmux_pool: true,
    ghostinbox_pool: true,
    accounts,
    aliases,
    distinct_pool_accounts: distinctPoolAccounts,
    active_pool_sessions: activeSessions,
    domains: GMAIL_DOMAINS,
    modes: ['pool', 'dot-trick', 'plus-address', 'googlemail.com'],
    note: 'Supports multi-pool Temp Gmail (tempgmails + gmailgenerator + gtempmail + ghostinbox + temptf + emailmux) + Dot-Trick + Plus-Address + @googlemail.com with protected outbound relay.'
  };
}
