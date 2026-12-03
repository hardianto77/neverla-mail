// gmail.mjs — Complete Temp Gmail + Real @gmail.com IMAP/SMTP provider for Neverla Mail
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import nodemailer from 'nodemailer';
import { extractOtp } from './realtime.mjs';

export const GMAIL_DOMAINS = ['gmail.com', 'googlemail.com'];
const IMAP_HOST = process.env.GMAIL_IMAP_HOST || 'imap.gmail.com';
const IMAP_PORT = Number(process.env.GMAIL_IMAP_PORT || 993);
const SMTP_HOST = process.env.GMAIL_SMTP_HOST || 'smtp.gmail.com';
const SMTP_PORT = Number(process.env.GMAIL_SMTP_PORT || 465);
const TEMPGMAILS_BASE = (process.env.TEMPGMAILS_BASE || 'https://tempgmails.com').replace(/\/$/, '');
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

export function classifyGmailCategory({ from = '', subject = '', text = '' } = {}) {
  const hay = `${from} ${subject} ${String(text || '').slice(0, 300)}`.toLowerCase();
  if (/\b(facebook|instagram|twitter|x\.com|tiktok|discord|linkedin|reddit|snapchat|pinterest)\b/i.test(hay)) return 'social';
  if (/\b(unsubscribe|sale|discount|% off|promo|newsletter|offer|deal|coupon|voucher)\b/i.test(hay)) return 'promotions';
  return 'primary';
}

export function generateDotAliases(address, limit = 24) {
  const a = normalizeAddress(address);
  if (!isGmailAddress(a)) return [];
  const cleanLocal = canonicalLocal(a.split('@')[0]);
  if (cleanLocal.length < 2) return [`${cleanLocal}@gmail.com`, `${cleanLocal}@googlemail.com`];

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
    const candidate = `${local}@gmail.com`;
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
    const gm = `${randLocal}@googlemail.com`;
    if (!seen.has(gm)) out.push(gm);
  }
  return out;
}

function connect(account, pass) {
  return new ImapFlow({
    host: IMAP_HOST, port: IMAP_PORT, secure: true,
    auth: { user: account, pass }, logger: false, tls: { rejectUnauthorized: true }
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
    const rows = db.prepare("SELECT address FROM gmail_accounts").all();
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
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const excludeParam = excludedSet.size ? `&exclude=${encodeURIComponent(Array.from(excludedSet).join(','))}` : '';
      const url = `${TEMPGMAILS_BASE}/api/mail/random?t=${Date.now()}_${attempt}${excludeParam}`;
      const res = await fetch(url, {
        headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' },
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) { lastErr = new Error(`tempgmails HTTP ${res.status}`); continue; }
      const data = await res.json();
      const email = normalizeAddress(data?.account?.email || '');
      const canon = canonicalGmail(email);
      if (!email || !isGmailAddress(email)) continue;
      if (db && isInternalAccount(db, email)) continue;
      if (excludedSet.has(canon) && attempt < 3) continue;

      const rawMessages = Array.isArray(data?.messages) ? data.messages : [];
      const newestMs = rawMessages.reduce((mx, m) => Math.max(mx, parseTs(m?.received_at)), 0);
      const isFresh = newestMs > 0 && (now - newestMs) < 3 * 3600 * 1000;
      const cand = {
        address: email,
        account: email,
        provider: 'tempgmails-pool',
        live: true,
        rawMessages,
        newestMs,
        dot_variations: generateDotAliases(email, 12),
      };
      if (!best || cand.newestMs > best.newestMs) best = cand;
      if (isFresh && !excludedSet.has(canon)) return cand;
      excludedSet.add(canon);
    } catch (err) {
      lastErr = err;
    }
  }
  if (best) return best;
  throw lastErr || new Error('Invalid tempgmails address response');
}

export async function fetchTempGmailsMailbox(db, address, onStored = null) {
  const target = normalizeAddress(address);
  if (!isGmailAddress(target)) return [];
  const canon = canonicalGmail(target);
  // tempgmails.com keys pool accounts strictly by canonical @gmail.com and returns a random fallback account for unknown/dotted queries.
  // Query canonical first and strictly verify data.account.email canonical match.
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
        if (!respEmail || canonicalGmail(respEmail) !== canon) {
          continue;
        }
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

    const senderRaw = String(m.sender || 'unknown@gmail.com');
    const senderMatch = senderRaw.match(/^(?:"?([^"<]*)"?\s*)?<([^>]+)>$/);
    const fromName = senderMatch ? (senderMatch[1] || '').trim() || null : null;
    const rawFromAddr = senderMatch ? ((senderMatch[2] || '').trim() || senderRaw.trim()) : senderRaw.trim();
    const fromAddr = maskSenderAddress(db, rawFromAddr);
    const subject = m.subject || '(no subject)';
    const receivedAt = (() => {
      const r = m.received_at;
      if (r === undefined || r === null || r === '') return new Date();
      const rs = String(r).trim();
      if (/^\d{10,16}$/.test(rs)) {
        const n = Number(rs);
        return new Date(rs.length <= 10 ? n * 1000 : n);
      }
      const d = new Date(r);
      return Number.isNaN(d.getTime()) ? new Date() : d;
    })();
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
    const foldersToScan = ['INBOX', '[Gmail]/Spam'];
    for (const boxName of foldersToScan) {
      let lock;
      try {
        lock = await client.getMailboxLock(boxName);
      } catch {
        continue;
      }
      try {
        const exists = client.mailbox.exists;
        if (!exists) continue;
        const from = Math.max(1, exists - limit + 1);
        const since = new Date(Date.now() - sinceDays * 86400000);

        for await (const msg of client.fetch(`${from}:*`, { uid: true, source: true, flags: true, internalDate: true })) {
          if (boxName === 'INBOX') scanned++;
          scanned++;
          const receivedAt = msg.internalDate ? new Date(msg.internalDate) : new Date();
          if (receivedAt < since) { skipped++; continue; }
          let parsed;
          try { parsed = await simpleParser(msg.source, { skipHtmlToText: false, skipTextToHtml: true }); }
          catch { skipped++; continue; }
          const mid = String((parsed.headers && parsed.headers.get('message-id')) || msg.uid || '').trim().slice(0, 120) || String(msg.uid);
          const idSeed = boxName === 'INBOX' ? `${base}:${mid}` : `${base}:spam:${mid}`;
          const id = 'gm_' + crypto.createHash('sha1').update(idSeed).digest('hex').slice(0, 24);
          if (db.prepare('SELECT id FROM messages WHERE id = ?').get(id)) continue;

          const dest = pickRecipient(recipientList(parsed), base, aliases);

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
  return {
    provider: 'gmail',
    connected: accounts.length,
    relay_active: accounts.some(a => a.status === 'active'),
    tempgmails_pool: true,
    accounts,
    aliases: db.prepare('SELECT COUNT(*) AS n FROM gmail_aliases').get().n,
    domains: GMAIL_DOMAINS,
    modes: ['pool', 'dot-trick', 'plus-address', 'googlemail.com'],
    note: 'Supports instant Temp Gmail pool + Dot-Trick + Plus-Address + @googlemail.com with protected outbound relay.'
  };
}
