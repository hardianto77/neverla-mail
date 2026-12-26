import express from 'express';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { SMTPServer } from 'smtp-server';
import { simpleParser } from 'mailparser';
import nodemailer from 'nodemailer';
import { DatabaseSync } from 'node:sqlite';
import { publish, activeStreamAddresses, attachRealtime, extractOtp } from './realtime.mjs';
import { sendMail, relayConfigured, relayInfo, verifyRelay } from './outbound.mjs';
import {
  ensureSchema as ensureGmailSchema,
  addAccount as gmailAddAccount,
  listAccounts as gmailListAccounts,
  removeAccount as gmailRemoveAccount,
  mintAlias as gmailMintAlias,
  listAliases as gmailListAliases,
  syncInbox as gmailSyncInbox,
  syncAll as gmailSyncAll,
  sendFromGmail,
  isGmailAddress,
  canonicalGmail,
  classifyGmailCategory,
  generateDotAliases,
  fetchTempGmailsRandom,
  fetchTempGmailsMailbox,
  allocatePoolAddress,
  syncGmailMailbox,
  findPoolSession,
  hasAccountFor as gmailHasAccount,
  listAccountsPublic as gmailListAccountsPublic,
  isInternalAccount as gmailIsInternal,
  maskSenderAddress as gmailMaskSender,
  formatPoolAlias as gmailFormatPoolAlias,
  gmailStatus
} from './gmail.mjs';
import {
  EXTERNAL_POOL_DOMAINS,
  EMAILMUX_DEAD_GMAIL_BASES,
  TEMPTF_DEAD_GMAIL_BASES,
  ensureExternalPoolSchema,
  saveExternalSession,
  findExternalSession,
  activateEmailMuxAddress,
  isDeadExternalBase,
  allocateExternalPoolAddress,
  syncExternalPoolMailbox,
  externalPoolStatus
} from './providers_extra.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ── Transparent Upstream Proxy for Multi-Provider Domains ────────────────
const GRABMAIL_OFFICIAL_DOMAINS = ['grabmail.io', 'linqmail.com', 'mixozia.com'];
const YOPMAIL_DOMAINS = [
  'yopmail.com', 'mynes.com', 'hunnur.com', 'binich.com', 'vitahicks.com',
  'zeropolly.com', 'rodhazlitt.com', 'dripzgaming.com', 'tshirtsavvy.com'
];
const GUERRILLA_DOMAINS = ["sharklasers.com", "guerrillamailblock.com", "guerrillamail.com", "grr.la", "guerrillamail.net", "guerrillamail.org", "guerrillamail.de", "guerrillamail.biz", "guerrillamail.info", "spam4.me", "pokemail.net"];
const MAILTM_DOMAINS = ['euploading.com'];
const TEMPMAILPLUS_DOMAINS = ['fexpost.com', 'fextemp.com', 'merepost.com', 'mailto.plus', 'fexbox.org', 'rover.info', 'any.pink'];
let VERZ_DOMAINS = ['hiyaa.biz.id','jalil.biz.id','nawawi.biz.id','nawawo.biz.id','nawiwa.biz.id','nawowa.biz.id','nawowo.biz.id','walah.biz.id','walawe.biz.id','wanawa.biz.id','wanawi.biz.id','wawawi.biz.id','wawowi.biz.id','wawowo.biz.id','wawoyu.biz.id','wawuwa.biz.id','wawuwu.biz.id','wayowi.biz.id','wazawa.biz.id','wazaza.biz.id','wiwiwo.biz.id','wowawi.biz.id','wowowi.biz.id','wowowo.biz.id','wuwawa.biz.id','wuwawi.biz.id'];

// In-memory Mail.tm token cache
const mailTmTokens = new Map();

async function getMailTmToken(address) {
  const normalized = address.toLowerCase().trim();
  const cached = mailTmTokens.get(normalized);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.token;
  }
  const password = crypto.createHash('sha256').update(normalized + ':nvlg-mailtm-secret-2026').digest('hex').slice(0, 16) + 'Aa1!';
  try {
    let tokRes = await fetch('https://api.mail.tm/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ address: normalized, password })
    });
    if (!tokRes.ok) {
      // Create account
      await fetch('https://api.mail.tm/accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: normalized, password })
      });
      tokRes = await fetch('https://api.mail.tm/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: normalized, password })
      });
    }
    if (!tokRes.ok) return null;
    const tokJson = await tokRes.json();
    if (tokJson.token) {
      mailTmTokens.set(normalized, {
        token: tokJson.token,
        expiresAt: Date.now() + 3600 * 1000
      });
      return tokJson.token;
    }
  } catch (err) {
    console.error('MailTm auth error:', err);
  }
  return null;
}

async function fetchFromMailTm(address) {
  const token = await getMailTmToken(address);
  if (!token) return [];
  try {
    const res = await fetch('https://api.mail.tm/messages', {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (!res.ok) return [];
    const data = await res.json();
    const members = data['hydra:member'] || [];
    return members.map(m => ({
      id: 'mtm_' + m.id,
      from: (m.from && m.from.address) || 'noreply@domain.com',
      from_name: (m.from && m.from.name) || '',
      subject: m.subject || '(no subject)',
      date: m.createdAt,
      seen: Boolean(m.seen),
      attachments: m.hasAttachments ? 1 : 0,
      expires_at: new Date(Date.now() + 5 * 24 * 3600 * 1000).toISOString()
    }));
  } catch (err) {
    console.error('MailTm fetch error:', err);
    return [];
  }
}

async function fetchMailTmMessage(id, address) {
  const rawId = id.replace(/^mtm_/, '');
  const token = await getMailTmToken(address);
  if (!token) return null;
  try {
    const res = await fetch(`https://api.mail.tm/messages/${rawId}`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (!res.ok) return null;
    const m = await res.json();
    return {
      id: 'mtm_' + m.id,
      from: (m.from && m.from.address) || 'noreply@domain.com',
      from_name: (m.from && m.from.name) || '',
      subject: m.subject || '(no subject)',
      date: m.createdAt,
      seen: Boolean(m.seen),
      text: m.text || '',
      html: Array.isArray(m.html) ? m.html.join('') : (m.html || ''),
      attachments: []
    };
  } catch (err) {
    console.error('MailTm message error:', err);
    return null;
  }
}

async function fetchFromGrabMail(pathUrl) {
  try {
    const res = await fetch('https://grabmail.io' + pathUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'application/json'
      }
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (err) {
    console.error('GrabMail proxy error:', err);
    return null;
  }
}


async function syncGuerrillaMailbox(address) {
  const normalized = normalizeEmail(address);
  const user = normalized.split("@")[0] || "";
  if (!user) return [];
  const API = "https://api.guerrillamail.com/ajax.php";
  const j = async (url) => { try { return await (await fetch(url, { signal: AbortSignal.timeout(10000) })).json(); } catch { return null; } };
  const setr = await j(`${API}?f=set_email_user&email_user=${encodeURIComponent(user)}&lang=en`);
  const sid = setr && setr.sid_token;
  if (!sid) return [];
  const list = await j(`${API}?f=get_email_list&offset=0&sid_token=${sid}`);
  if (!list || !Array.isArray(list.list)) return [];
  const inserted = [];
  for (const gm of list.list) {
    if (!gm || !gm.mail_id) continue;
    const id = "glm_" + crypto.createHash("sha1").update(normalized + ":" + gm.mail_id).digest("hex").slice(0, 24);
    if (db.prepare("SELECT id FROM messages WHERE id = ?").get(id)) continue;
    const full = await j(`${API}?f=fetch_email&email_id=${gm.mail_id}&sid_token=${sid}`);
    const subj = (full && full.mail_subject) || gm.mail_subject || "(no subject)";
    const text = (full && full.mail_body) || gm.mail_excerpt || "";
    const html = (full && full.mail_html) || "";
    const from = (full && full.mail_from) || gm.mail_from || "unknown@unknown";
    const meta = extractOtp({ subject: subj, text, html });
    const ts = Number(gm.mail_timestamp) || Math.floor(Date.now() / 1000);
    try {
      stmtInsertMsg.run(id, normalized, null, null, from, null, normalized, subj,
        new Date(ts * 1000).toISOString(), 0, text, text ? 0 : 1, html, "[]",
        new Date((ts + 5 * 86400) * 1000).toISOString(), ts, meta.otp || null);
      publish(normalized, { id, to: normalized, from, subject: subj, text, html, otp: meta.otp || null, otp_meta: meta, date: new Date(ts * 1000).toISOString() });
      inserted.push(id);
    } catch {}
  }
  return inserted;
}

async function syncTempmailPlusMailbox(address) {
  const normalized = normalizeEmail(address);
  if (!normalized) return [];
  const API = 'https://tempmail.plus/api/mails';
  const j = async (url) => { try { return await (await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' }, signal: AbortSignal.timeout(10000) })).json(); } catch { return null; } };
  const list = await j(`${API}?email=${encodeURIComponent(normalized)}&limit=25`);
  const items = list && Array.isArray(list.mail_list) ? list.mail_list : [];
  const inserted = [];
  for (const tm of items) {
    if (!tm || !tm.mail_id) continue;
    const id = 'tmp_' + crypto.createHash('sha1').update(`${normalized}:${tm.mail_id}`).digest('hex').slice(0, 24);
    if (db.prepare('SELECT id FROM messages WHERE id = ?').get(id)) continue;
    const full = await j(`${API}/${encodeURIComponent(tm.mail_id)}?email=${encodeURIComponent(normalized)}`);
    const subj = (full && full.subject) || tm.subject || '(no subject)';
    const text = (full && full.text) || '';
    const html = (full && full.html) || '';
    const rawFrom = (full && (full.from_mail || full.from)) || tm.from_mail || 'unknown@unknown';
    const from = gmailMaskSender(db, rawFrom);
    const fromName = (full && full.from_name) || tm.from_name || null;
    const meta = extractOtp({ subject: subj, text, html });
    const dRaw = (full && full.date) || tm.time;
    const d = dRaw ? new Date(dRaw) : new Date();
    const ts = Number.isNaN(d.getTime()) ? Math.floor(Date.now() / 1000) : Math.floor(d.getTime() / 1000);
    try {
      stmtInsertMsg.run(id, normalized, null, null, from, fromName, normalized, subj,
        new Date(ts * 1000).toISOString(), 0, text, text ? 0 : 1, html, '[]',
        new Date((ts + 5 * 86400) * 1000).toISOString(), ts, meta.otp || null);
      publish(normalized, { id, to: normalized, from, from_name: fromName, subject: subj, text, html, otp: meta.otp || null, otp_meta: meta, date: new Date(ts * 1000).toISOString() });
      inserted.push(id);
    } catch {}
  }
  return inserted;
}

async function refreshVerzDomains() {
  try {
    const r = await fetch("https://mail.verssache.dev/api/v1/domains", { signal: AbortSignal.timeout(10000) });
    if (!r.ok) return;
    const o = await r.json();
    const items = o && o.success && Array.isArray(o.data) ? o.data : [];
    const fresh = items.map(x => String((x && x.domain) || x || '').trim().toLowerCase()).filter(d => d && d.includes('.'));
    if (!fresh.length) return;
    VERZ_DOMAINS = Array.from(new Set([...VERZ_DOMAINS, ...fresh]));
    PUBLIC_DOMAINS = Array.from(new Set([
      ...PRIORITY_PUBLIC_DOMAINS,
      ...CORE_CLOUDFLARE_DOMAINS,
      ...UPSTREAM_PUBLIC_DOMAINS,
      ...VERZ_DOMAINS,
      ...CLOUDFLARE_DOMAINS
    ])).filter(d => !EXCLUDED_DOMAINS.has(d));
  } catch {}
}

async function syncVerzMailbox(address) {
  const normalized = normalizeEmail(address);
  if (!normalized) return [];
  const API = "https://mail.verssache.dev/api/v1";
  const j = async (url) => { try { const r = await fetch(url, { signal: AbortSignal.timeout(10000) }); const o = await r.json(); return o && o.success ? o.data : null; } catch { return null; } };
  const list = await j(API + "/messages/" + encodeURIComponent(normalized));
  const items = list && Array.isArray(list.items) ? list.items : [];
  const inserted = [];
  for (const vm of items) {
    if (!vm || (!vm.id && !vm.message_id)) continue;
    const mid = vm.id || vm.message_id;
    const id = "vrz_" + crypto.createHash("sha1").update(normalized + ":" + mid).digest("hex").slice(0, 24);
    if (db.prepare("SELECT id FROM messages WHERE id = ?").get(id)) continue;
    const full = await j(API + "/message/" + encodeURIComponent(mid));
    const subj = (full && (full.subject || full.title)) || vm.subject || "(no subject)";
    const text = (full && (full.textBody || full.text || full.body)) || vm.textBody || vm.text || vm.preview || vm.excerpt || "";
    const html = (full && (full.htmlBody || full.html || full.html_body)) || vm.htmlBody || vm.html || "";
    const rawFrom = (full && (full.fromEmail || full.from || full.from_email)) || vm.fromEmail || vm.from || vm.from_email || "unknown@unknown";
    const from = gmailMaskSender(db, rawFrom);
    const fromName = (full && (full.fromName || full.from_name)) || vm.fromName || vm.from_name || null;
    const meta = extractOtp({ subject: subj, text, html });
    const dRaw = (full && (full.receivedAt || full.date || full.created_at || full.received_at)) || vm.receivedAt || vm.date || vm.created_at || vm.received_at;
    const d = dRaw ? new Date(dRaw) : new Date();
    const ts = Math.floor(d.getTime() / 1000) || Math.floor(Date.now() / 1000);
    try {
      stmtInsertMsg.run(id, normalized, null, null, from, fromName, normalized, subj,
        d.toISOString(), 0, text, text ? 0 : 1, html, "[]",
        new Date((ts + 5 * 86400) * 1000).toISOString(), ts, meta.otp || null);
      publish(normalized, { id, to: normalized, from, subject: subj, text, html, otp: meta.otp || null, otp_meta: meta, date: d.toISOString() });
      inserted.push(id);
    } catch {}
  }
  return inserted;
}

async function syncUpstreamProviderMailbox(address) {
  const normalized = normalizeEmail(address);
  const domainPart = normalized.split('@')[1] || '';
  if (GRABMAIL_OFFICIAL_DOMAINS.includes(domainPart)) {
    const upstream = await fetchFromGrabMail('/api/v1/mailbox?address=' + encodeURIComponent(normalized));
    if (upstream && Array.isArray(upstream.messages)) {
      for (const um of upstream.messages) {
        if (!um?.id || stmtGetMsg.get(um.id)) continue;
        const full = await fetchFromGrabMail('/api/v1/message/' + encodeURIComponent(um.id) + '?address=' + encodeURIComponent(normalized));
        const subj = full?.subject || um.subject || '(No Subject)';
        const text = full?.text || '';
        const html = full?.html || null;
        const meta = extractOtp({ subject: subj, text, html: html || '' });
        const d = full?.date || um.date ? new Date(full?.date || um.date) : new Date();
        const createdAt = Math.floor(d.getTime() / 1000) || Math.floor(Date.now() / 1000);
        const expiresIso = new Date(d.getTime() + 5 * 86400000).toISOString();
        try {
          stmtInsertMsg.run(
            um.id, normalized, null, null,
            full?.from || um.from || 'unknown@grabmail.io',
            full?.from_name || um.from_name || null,
            normalized, subj, d.toISOString(), 0,
            text, text ? 0 : 1, html,
            JSON.stringify(full?.attachments || []),
            expiresIso, createdAt, meta.otp || null
          );
          publish(normalized, {
            id: um.id, to: normalized, from: full?.from || um.from,
            subject: subj, text, html, otp: meta.otp || null, otp_meta: meta, date: d.toISOString()
          });
        } catch {}
      }
    }
  } else if (GUERRILLA_DOMAINS.includes(domainPart)) {
    try { await syncGuerrillaMailbox(normalized); } catch {}
  } else if (TEMPMAILPLUS_DOMAINS.includes(domainPart)) {
    try { await syncTempmailPlusMailbox(normalized); } catch {}
  } else if (VERZ_DOMAINS.includes(domainPart)) {
    try { await syncVerzMailbox(normalized); } catch {}
  } else if (EXTERNAL_POOL_DOMAINS.includes(domainPart)) {
    try { await syncExternalPoolMailbox(db, normalized, publishStored); } catch {}
  } else if (MAILTM_DOMAINS.includes(domainPart)) {
    const mtmMessages = await fetchFromMailTm(normalized);
    if (Array.isArray(mtmMessages)) {
      for (const mm of mtmMessages) {
        if (!mm?.id || stmtGetMsg.get(mm.id)) continue;
        const full = await fetchMailTmMessage(mm.id, normalized);
        const subj = full?.subject || mm.subject || '(No Subject)';
        const text = full?.text || '';
        const html = full?.html || null;
        const meta = extractOtp({ subject: subj, text, html: html || '' });
        const d = full?.date || mm.date ? new Date(full?.date || mm.date) : new Date();
        const createdAt = Math.floor(d.getTime() / 1000) || Math.floor(Date.now() / 1000);
        const expiresIso = new Date(d.getTime() + 5 * 86400000).toISOString();
        try {
          stmtInsertMsg.run(
            mm.id, normalized, null, null,
            full?.from || mm.from || 'unknown@euploading.com',
            full?.from_name || mm.from_name || null,
            normalized, subj, d.toISOString(), 0,
            text, text ? 0 : 1, html,
            JSON.stringify(full?.attachments || []),
            expiresIso, createdAt, meta.otp || null
          );
          publish(normalized, {
            id: mm.id, to: normalized, from: full?.from || mm.from,
            subject: subj, text, html, otp: meta.otp || null, otp_meta: meta, date: d.toISOString()
          });
        } catch {}
      }
    }
  }
}


// Port configurations
const HTTP_PORT = parseInt(process.env.PORT || '3000', 10);
const SMTP_PORT = parseInt(process.env.PORT_SMTP || '2525', 10);
const HOST = process.env.HOST || '0.0.0.0';

// Ensure data directory exists
const dataDir = path.join(__dirname, 'data');
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

// Initialize SQLite database
const dbPath = path.join(dataDir, 'mail.db');
const db = new DatabaseSync(dbPath);
db.exec('PRAGMA busy_timeout = 30000; PRAGMA journal_mode = WAL;');

// Create tables
db.exec(`
  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    address TEXT NOT NULL,
    alias TEXT,
    from_email TEXT NOT NULL,
    from_name TEXT,
    to_email TEXT NOT NULL,
    subject TEXT,
    date TEXT NOT NULL,
    seen INTEGER DEFAULT 0,
    text TEXT,
    text_derived INTEGER DEFAULT 0,
    html TEXT,
    attachments_json TEXT DEFAULT '[]',
    expires_at TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_messages_address ON messages(address);
  CREATE INDEX IF NOT EXISTS idx_messages_alias ON messages(alias);
  CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(created_at DESC);

  CREATE TABLE IF NOT EXISTS attachments (
    id TEXT PRIMARY KEY,
    message_id TEXT NOT NULL,
    filename TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    data TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_attachments_msg ON attachments(message_id);

  CREATE TABLE IF NOT EXISTS api_keys (
    key TEXT PRIMARY KEY,
    plan TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
`);

// ── Migrations (idempotent): OTP & Canonical Gmail columns + backfill ────────
try { db.exec(`ALTER TABLE messages ADD COLUMN otp TEXT`); } catch { /* already exists */ }
try { db.exec(`ALTER TABLE messages ADD COLUMN canonical TEXT`); } catch { /* already exists */ }
try { db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_canonical ON messages(canonical)`); } catch {}
try {
  const gRows = db.prepare(`SELECT id, address FROM messages WHERE canonical IS NULL AND (address LIKE '%@gmail.com' OR address LIKE '%@googlemail.com') LIMIT 5000`).all();
  const updCanon = db.prepare(`UPDATE messages SET canonical = ? WHERE id = ?`);
  for (const r of gRows) updCanon.run(canonicalGmail(r.address), r.id);
} catch {}
try {
  const pending = db.prepare(`SELECT id, subject, text, html FROM messages WHERE otp IS NULL LIMIT 2000`).all();
  const upd = db.prepare(`UPDATE messages SET otp = ? WHERE id = ?`);
  let filled = 0;
  for (const r of pending) {
    const { otp } = extractOtp({ subject: r.subject, text: r.text, html: r.html });
    if (otp) { upd.run(otp, r.id); filled++; }
  }
  if (filled) console.log(`[Neverla Mail] OTP backfilled on ${filled} stored messages`);
} catch (e) {
  console.warn('[Neverla Mail] OTP backfill skipped:', e.message);
}

// Gmail & external pool provider tables
ensureGmailSchema(db);
ensureExternalPoolSchema(db);

// Prepared statements
const stmtInsertMsg = db.prepare(`
  INSERT INTO messages (id, address, alias, canonical, from_email, from_name, to_email, subject, date, seen, text, text_derived, html, attachments_json, expires_at, created_at, otp)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

function mailboxWhereClause(normalized) {
  if (isGmailAddress(normalized)) {
    const sess = findPoolSession(db, normalized);
    if (sess) {
      const localPlus = sess.local_plus_tag || normalized.split('@')[0];
      const tagKey = (['gmailgenerator-pool', 'emailmux-pool', 'ghostinbox-pool'].includes(sess.provider) && sess.canonical_tag) ? (sess.canonical_tag || localPlus) : localPlus;
      return {
        sql: `(address = ? OR address = ? OR (canonical = ? AND alias = ?))`,
        params: [`${localPlus}@gmail.com`, `${localPlus}@googlemail.com`, sess.canonical, tagKey]
      };
    }
    return { sql: `(address = ? OR canonical = ?)`, params: [normalized, canonicalGmail(normalized)] };
  }
  return { sql: `address = ?`, params: [normalized] };
}

const stmtInsertAtt = db.prepare(`
  INSERT INTO attachments (id, message_id, filename, mime, size, data)
  VALUES (?, ?, ?, ?, ?, ?)
`);

const stmtGetAtt = db.prepare(`SELECT * FROM attachments WHERE id = ?`);

const stmtGetMsg = db.prepare(`SELECT * FROM messages WHERE id = ?`);

const stmtDeleteMsg = db.prepare(`DELETE FROM messages WHERE id = ?`);
const stmtDeleteAtts = db.prepare(`DELETE FROM attachments WHERE message_id = ?`);

const stmtMarkSeen = db.prepare(`UPDATE messages SET seen = 1 WHERE id = ?`);

// Public & premium domain definitions (Cloned directly from Gmail, GrabMail & Neverla)
const EXCLUDED_DOMAINS = new Set(['hardianto.cv']);
const CORE_CLOUDFLARE_DOMAINS = [
  'neverla.web.id',
  'aries.ai.id',
  'ariesan.biz.id',
  'bedrive.biz.id',
  'devrungkad.biz.id',
  'freelyai.biz.id',
  'moverlan.biz.id',
  'neverland.biz.id',
  'vimeo.biz.id',
  'zenext.web.id',
];
function loadCloudflareDomains() {
  try {
    const raw = fs.readFileSync(path.join(__dirname, 'config', 'cloudflare-domains.json'), 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(d => String(d || '').trim().toLowerCase())
      .filter(d => d && !EXCLUDED_DOMAINS.has(d));
  } catch (e) {
    console.warn('[Neverla Mail] Failed loading config/cloudflare-domains.json:', e.message);
    return [];
  }
}
const CLOUDFLARE_DOMAINS = Array.from(new Set([...CORE_CLOUDFLARE_DOMAINS, ...loadCloudflareDomains()]))
  .filter(d => !EXCLUDED_DOMAINS.has(d));
const PRIORITY_PUBLIC_DOMAINS = [
  'neverla.web.id',
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'icloud.com',
];
const UPSTREAM_PUBLIC_DOMAINS = [
  'euploading.com', 'grabmail.io', 'linqmail.com', 'mixozia.com',
  'sharklasers.com', 'grr.la', ...TEMPMAILPLUS_DOMAINS,
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'icloud.com'
];
let PUBLIC_DOMAINS = Array.from(new Set([
  ...PRIORITY_PUBLIC_DOMAINS,
  ...CORE_CLOUDFLARE_DOMAINS,
  ...UPSTREAM_PUBLIC_DOMAINS,
  ...VERZ_DOMAINS,
  ...CLOUDFLARE_DOMAINS
])).filter(d => !EXCLUDED_DOMAINS.has(d));
refreshVerzDomains();
setInterval(refreshVerzDomains, 15 * 60 * 1000).unref?.();
const LOCAL_HOSTED_DOMAINS = new Set(CLOUDFLARE_DOMAINS);

function publishStored(arg1, arg2) {
  try {
    const payload = (arg2 && typeof arg2 === 'object') ? arg2 : (arg1 && typeof arg1 === 'object' ? arg1 : null);
    const addr = (typeof arg1 === 'string') ? arg1 : payload?.to;
    if (addr && payload) publish(addr, payload);
  } catch {}
}

async function sendViaLocalSmtp({ from, to, subject, text, html, fromName, replyTo }) {
  const senderAddr = from || 'otp@neverla.web.id';
  const senderDomain = (senderAddr.split('@')[1] || 'neverla.web.id').toLowerCase();
  const dkimPath = path.join(__dirname, 'dkim', 'private.pem');
  const dkimCfg = fs.existsSync(dkimPath)
    ? {
        domainName: LOCAL_HOSTED_DOMAINS.has(senderDomain) ? senderDomain : 'neverla.web.id',
        keySelector: process.env.DKIM_SELECTOR || 'mail',
        privateKey: fs.readFileSync(dkimPath, 'utf8'),
      }
    : undefined;

  const transport = nodemailer.createTransport({
    host: '127.0.0.1',
    port: SMTP_PORT,
    secure: false,
    ignoreTLS: true,
    tls: { rejectUnauthorized: false },
    ...(dkimCfg ? { dkim: dkimCfg } : {}),
  });
  const displayFrom = fromName ? `"${String(fromName).replace(/"/g, '')}" <${senderAddr}>` : senderAddr;
  return await transport.sendMail({
    from: displayFrom,
    to,
    replyTo: replyTo || undefined,
    subject: subject || '(no subject)',
    text: text || '',
    html: html || undefined,
  });
}
const ALIAS_DOMAIN = 'uvorion.com';

// Generate Neverla Mail-style random message ID (26 uppercase Crockford-like characters)
function generateMessageId() {
  const chars = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  const bytes = crypto.randomBytes(26);
  let id = '';
  for (let i = 0; i < 26; i++) {
    id += chars[bytes[i] % chars.length];
  }
  return id;
}

// Generate stable alias for an address
function getAliasForAddress(address) {
  if (!address || typeof address !== 'string') return null;
  const normalized = address.trim().toLowerCase();
  const hash = crypto.createHash('sha256').update(normalized + ':neverla-salt').digest('hex');
  const local = hash.slice(0, 12);
  return `${local}@${ALIAS_DOMAIN}`;
}

// Normalize email address
function normalizeEmail(addr) {
  if (!addr || typeof addr !== 'string') return '';
  return addr.trim().toLowerCase();
}

// Strip HTML tags for derived plain text
function htmlToPlainText(html) {
  if (!html) return '';
  return html
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<a\s+(?:[^>]*?\s+)?href="([^"]*)"[^>]*>(.*?)<\/a>/gi, '$2 <$1>')
    .replace(/<img\s+(?:[^>]*?\s+)?alt="([^"]*)"[^>]*>/gi, '[$1]')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<\/div>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Helper to save incoming email into DB
function saveEmail({ to, from, fromName, subject, text, html, attachments = [], otp = null }) {
  const normalizedTo = normalizeEmail(to);
  const now = new Date();
  const dateIso = now.toISOString();
  const expiresIso = new Date(now.getTime() + 5 * 24 * 60 * 60 * 1000).toISOString();
  const createdAt = Math.floor(now.getTime() / 1000);

  // Check if delivery is to an alias
  let targetAddress = normalizedTo;
  let alias = getAliasForAddress(normalizedTo);

  // If received address is an alias, lookup or check
  if (normalizedTo.endsWith(`@${ALIAS_DOMAIN}`)) {
    // Check if any existing message in DB had this alias
    const check = db.prepare(`SELECT address FROM messages WHERE alias = ? LIMIT 1`).get(normalizedTo);
    if (check && check.address) {
      targetAddress = check.address;
    }
  }

  const msgId = generateMessageId();
  let textDerived = 0;
  let finalText = text || '';
  if (!finalText && html) {
    finalText = htmlToPlainText(html);
    textDerived = 1;
  }

  // Verification-code extraction happens once, at store time (never at read time)
  const otpParsed = extractOtp({ subject, text: finalText, html });
  const otpValue = otp || otpParsed.otp || null;

  // Process attachments
  const attMetaList = [];
  for (const att of attachments) {
    const attId = 'att_' + crypto.randomBytes(12).toString('hex');
    const filename = att.filename || 'attachment.dat';
    const mime = att.contentType || att.mime || 'application/octet-stream';
    const buffer = Buffer.isBuffer(att.content) ? att.content : Buffer.from(att.content || '', 'utf-8');
    const size = buffer.length;
    const base64Data = buffer.toString('base64');

    stmtInsertAtt.run(attId, msgId, filename, mime, size, base64Data);

    attMetaList.push({
      id: attId,
      filename,
      mime,
      size,
      url: `/api/v1/attachment/${attId}?address=${encodeURIComponent(targetAddress)}`
    });
  }

  const safeFrom = gmailMaskSender(db, from || 'unknown@example.com');
  const canonicalCol = isGmailAddress(targetAddress) ? canonicalGmail(targetAddress) : null;
  stmtInsertMsg.run(
    msgId,
    targetAddress,
    alias,
    canonicalCol,
    safeFrom,
    fromName || null,
    normalizedTo,
    subject || '(No Subject)',
    dateIso,
    0, // seen = false
    finalText,
    textDerived,
    html || null,
    JSON.stringify(attMetaList),
    expiresIso,
    createdAt,
    otpValue
  );

  try {
    publish(targetAddress, {
      id: msgId,
      to: targetAddress,
      from: safeFrom,
      from_name: fromName || null,
      subject: subject || '(No Subject)',
      text: finalText,
      html: html || null,
      otp: otpValue,
      otp_meta: otpParsed,
      category: classifyGmailCategory({ from, subject, text: finalText }),
      date: dateIso,
    });
  } catch {}

  return { id: msgId, address: targetAddress, alias, otp: otpValue, otp_meta: otpParsed };
}

// ── Express App Setup ────────────────────────────────────────────────────────
const app = express();
app.use(cors());
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));

// UI renewal header middleware (Neverla Mail protocol)
app.use((req, res, next) => {
  res.setHeader('X-Neverla-UI-Renew', '1');
  res.setHeader('X-RateLimit-Limit', '120');
  res.setHeader('X-RateLimit-Remaining', '119');
  next();
});

function injectDomainOptions(html, selectedDomain = 'neverla.web.id') {
  const sel = String(selectedDomain || 'neverla.web.id').trim().toLowerCase();
  const list = PUBLIC_DOMAINS.includes(sel) ? PUBLIC_DOMAINS : [sel, ...PUBLIC_DOMAINS];
  const optionsHtml = list
    .map(d => `<option value="${d}"${d === sel ? ' selected' : ''}>@${d}</option>`)
    .join('\n');
  const studioPriority = ['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'icloud.com', 'neverla.web.id'];
  const studioList = Array.from(new Set([...studioPriority, ...list]));
  const studioOptionsHtml = studioList
    .map(d => `<option value="${d}"${d === 'gmail.com' ? ' selected' : ''}>@${d}</option>`)
    .join('\n');
  return html
    .replace(/(<select\b[^>]*\bid="gm-domain"[^>]*>)[\s\S]*?(<\/select>)/i, `$1\n${optionsHtml}\n$2`)
    .replace(/(<select\b[^>]*\bid="sh-d"[^>]*>)[\s\S]*?(<\/select>)/i, `$1\n${optionsHtml}\n$2`)
    .replace(/(<select\b[^>]*\bid="aliasDomain"[^>]*>)[\s\S]*?(<\/select>)/i, `$1\n${studioOptionsHtml}\n$2`);
}

// Function to dynamically load templates from disk (Neverla live template pipeline)
const getIndexHtml = () => injectDomainOptions(fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf-8'));
const getInboxPickHtml = () => injectDomainOptions(fs.readFileSync(path.join(__dirname, 'public', 'inbox.html'), 'utf-8'));
const getInboxActiveTemplate = (selectedDomain = 'neverla.web.id') => injectDomainOptions(fs.readFileSync(path.join(__dirname, 'public', 'inbox_active.html'), 'utf-8'), selectedDomain);


// ── Locale routes (/id, /ja, ...): serve localized pages ─────────────────────
const GM_LOCALES = ['es','pt','fr','de','ru','tr','id','vi','ja','ar'];
const GM_PUB = path.join(__dirname, 'public');
const GM_ALIAS = {
  '/docs': 'docs.html', '/docs/api': 'docs-api.html', '/docs/quickstart': 'docs-quickstart.html',
  '/docs/limits': 'docs-limits.html', '/about': 'about.html', '/gmail': 'gmail.html',
  '/domains': 'domains.html', '/pricing': 'pricing.html', '/extensions': 'extensions.html',
  '/compare': 'compare.html', '/vs': 'vs.html', '/guides': 'guides.html', '/status': 'status.html',
  '/inbox': 'inbox.html'
};
function gmResolvePage(p) {
  if (GM_ALIAS[p]) return path.join(GM_PUB, GM_ALIAS[p]);
  const cands = [path.join(GM_PUB, p), path.join(GM_PUB, p + '.html'), path.join(GM_PUB, p, 'index.html')];
  for (const c of cands) { try { if (fs.existsSync(c) && fs.statSync(c).isFile()) return c; } catch (e) {} }
  return null;
}
function applyLocalization(html, lang) {
  if (!lang || lang === 'en') return html;
  let s = html;
  s = s.replace('data-loc="en"', 'data-loc="' + lang + '"');
  s = s.replace('<html lang="en"', '<html lang="' + lang + '"');
  if (lang === 'ar') s = s.replace('<html ', '<html dir="rtl" ');
  s = s.replace(/href="(\/[^"]*)"/g, (m, u) => {
    if (/^\/(assets|i18n|v1|api|openapi\.json|llms\.txt)/.test(u)) return m;
    if (/\.(css|js|png|jpe?g|svg|webp|ico|woff2?|xml|json|txt)(\?|#|$)/.test(u)) return m;
    if (u.startsWith('/' + lang + '/') || u === '/' + lang) return m;
    return 'href="/' + lang + u + '"';
  });
  return s;
}
function gmLocalized(file, lang) {
  return applyLocalization(injectDomainOptions(fs.readFileSync(file, 'utf-8')), lang);
}
function isBackedPoolAddress(normalized) {
  const [localPart, domainPart] = String(normalized || '').toLowerCase().split('@');
  if (!localPart || !domainPart || localPart === 'demo') return false;
  if (domainPart === 'gmail.com' || domainPart === 'googlemail.com') {
    if (gmailHasAccount(db, normalized)) return true;
    if (findPoolSession(db, normalized)) return true;
    const rawBase = localPart.split('+')[0].replace(/\./g, '');
    const known = db.prepare('SELECT DISTINCT account FROM gmail_aliases').all().map(r => String(r.account || '').toLowerCase());
    return known.some(a => {
      const b = a.split('@')[0].replace(/\./g, '');
      return b === rawBase && !EMAILMUX_DEAD_GMAIL_BASES.has(b) && !TEMPTF_DEAD_GMAIL_BASES.has(`${b}@gmail.com`);
    });
  }
  if (EXTERNAL_POOL_DOMAINS.includes(domainPart)) {
    const sess = findExternalSession(db, normalized);
    if (sess && !isDeadExternalBase(domainPart, sess.base_account)) return true;
    const plusSplit = localPart.split('+');
    if (plusSplit.length > 1 && plusSplit[1]) {
      const rawBase = plusSplit[0].replace(/\./g, '');
      const rows = db.prepare('SELECT DISTINCT base_account, provider FROM external_pool_sessions WHERE domain = ?').all(domainPart);
      const matched = rows.find(r => !isDeadExternalBase(domainPart, r.base_account) && String(r.base_account || '').split('@')[0].replace(/\./g, '') === rawBase);
      if (matched) {
        saveExternalSession(db, { address: normalized, provider: matched.provider, domain: domainPart, baseAccount: matched.base_account });
        return true;
      }
    }
    return false;
  }
  return true;
}

async function handleInboxRoute(req, res, lang = null) {
  const user = req.query.u || req.query.user;
  const domain = req.query.d || req.query.domain;
  const rawAddress = req.query.address || req.query.mailbox || (req.params && req.params.address);

  let email = '';
  if (user && domain) {
    email = `${user}@${domain}`;
  } else if (rawAddress) {
    email = rawAddress;
  }

  const baseInbox = lang && lang !== 'en' ? `/${lang}/inbox` : '/inbox';
  if (!email || !email.includes('@')) {
    const fnList = ['adi','aditya','agatha','agung','ahmad','aisyah','akbar','alex','alfian','alif','alina','alvin','alya','amanda','amelia','amira','andhika','andi','andrew','angga','anisa','anita','anna','anthony','ardhi','ari','arif','arjun','arman','arya','aulia','austin','ayu','azka','bagas','bagus','bayu','bella','bima','bintang','brandon','brian','budi','cahya','caleb','camila','chandra','chloe','citra','claire','clara','daniel','danish','david','dedi','dennis','devi','dewi','dika','dimas','dina','dinda','dylan','eka','elena','elisa','emily','emma','eric','erika','erlangga','ethan','evan','fachri','fadil','fahmi','fajar','farah','farhan','fatimah','fauzan','felix','fikri','fiona','fitri','galang','galih','ghani','gita','grace','haikal','hana','hanif','haris','hasan','hendra','henry','hugo','ibrahim','ikhsan','ilham','indah','indra','intan','iqbal','irfan','ivan','jacob','jason','jasmine','jihan','jordan','joshua','julia','julian','justin','kamila','karina','kartika','keisha','kelvin','kenji','kevin','khalid','kiara','krisna','laras','laura','leo','leon','liam','liana','linda','lucas','lukman','luna','luthfi','mahendra','malik','marcus','mario','mason','maulana','maya','melati','mia','michael','mira','mutiara','nabila','nadia','nadine','nafis','naila','nanda','nathan','naufal','nayla','nicole','nina','nisa','noah','nova','nurul','oliver','olivia','omar','oscar','owen','pandu','prabu','pratama','putra','putri','rachel','raditya','rafael','rafi','rahma','rahmat','raka','rama','randi','rani','ratna','rayhan','regina','rehan','renata','reza','rian','ridho','ridwan','rifki','rina','rio','riska','rizal','rizki','rizky','robert','rohan','ruben','rudi','ryan','sabrina','salma','samuel','sandra','santi','sarah','satria','sean','sekar','shafa','shania','sheila','shinta','silvi','sinta','sofia','sophia','steven','sultan','surya','syahrul','syifa','tania','tasya','taufik','teguh','tiara','tommy','tri','tyas','umar','vera','victor','viona','wahyu','widya','wulan','yasmin','yoga','yuda','yulia','yuna','yunita','yusuf','zack','zahra','zaki','zidan','zoe'];
    const lnList = ['pratama','lestari','santoso','wijaya','saputra','saputri','morgan','carter','hidayat','wilson','nugroho','nugraha','hakim','brooks','utami','kusuma','parker','setiawan','wibowo','wibisono','widodo','hardianto','hartono','haryanto','firmansyah','ramadhan','ramadhani','maulana','mahendra','permadi','permana','permata','prabowo','pradana','pramono','prasetyo','prayoga','purnama','purnomo','purwanto','gunawan','kurniawan','darmawan','sanjaya','susanto','susilo','sutrisno','suwarno','sudrajat','subekti','subagio','sugiharto','syahputra','syarif','iskandar','siregar','lubis','nasution','harahap','batubara','tanjung','panjaitan','simanjuntak','sihombing','hutabarat','marpaung','sinaga','manurung','pangestu','atmojo','wardana','wulandari','handayani','rahmawati','rahayu','oktaviani','novita','anggraeni','anggara','anugrah','ardiansyah','arifin','azhari','budiman','cahyono','efendi','fadhil','halim','hamzah','hasanah','husein','ibrahim','ismail','kencana','khalid','mahardika','mansur','mulyadi','nurdin','nurhadi','pambudi','ridwan','sulaiman','wirawan','zakaria','anderson','bailey','baker','bennett','campbell','clark','cooper','davis','edwards','evans','foster','garcia','harris','hill','howard','hughes','jackson','james','johnson','jones','kelly','king','lewis','lopez','martin','miller','mitchell','moore','morris','murphy','nelson','oliver','phillips','reed','roberts','robinson','rodriguez','rogers','ross','scott','smith','stewart','taylor','thomas','thompson','turner','walker','ward','watson','white','williams','young'];
    const fn = fnList[crypto.randomInt(fnList.length)];
    const ln = lnList[crypto.randomInt(lnList.length)];
    const rndLocal = `${fn}.${ln}${crypto.randomInt(10, 999)}`;
    return res.redirect(`${baseInbox}?u=${rndLocal}&d=neverla.web.id`);
  }

  const normalized = normalizeEmail(email);
  const [localPart, domainPart] = normalized.split('@');
  if ((domainPart === 'gmail.com' || domainPart === 'googlemail.com' || EXTERNAL_POOL_DOMAINS.includes(domainPart)) && !isBackedPoolAddress(normalized)) {
    try {
      const resolved = await resolveOrAllocatePoolAddress({
        domain: domainPart,
        custom: localPart === 'demo' ? '' : localPart,
      });
      if (resolved && resolved.address && resolved.address !== normalized) {
        const [ru, rd] = resolved.address.split('@');
        return res.redirect(`${baseInbox}?u=${encodeURIComponent(ru)}&d=${encodeURIComponent(rd)}`);
      }
    } catch (err) {
      console.error('[inbox] pool resolve failed:', err.message);
    }
  }
  const alias = getAliasForAddress(normalized);

  let rendered = getInboxActiveTemplate(domainPart)
    .replace(/\{\{ADDRESS\}\}/g, normalized)
    .replace(/\{\{DOMAIN\}\}/g, domainPart)
    .replace(/\{\{ALIAS\}\}/g, alias || normalized)
    .replace(/\{\{LOCAL\}\}/g, localPart)
    .replace(/data-address="[^"]*"/g, `data-address="${normalized}"`)
    .replace(/data-domain="[^"]*"/g, `data-domain="${domainPart}"`)
    .replace(/data-address-text>([^<]*)<\/span>/g, `data-address-text>${normalized}</span>`)
    .replace(/<p class="ibx-mini-addr">[^<]*<\/p>/g, `<p class="ibx-mini-addr">${normalized}</p>`)
    .replace(/<title>[^<]*<\/title>/g, `<title>${normalized} — inbox — Neverla Mail</title>`)
    .replace(/data-alias-text>[^<]*<\/code>/g, `data-alias-text>${alias}</code>`)
    .replace(/data-copy-text="[^"]*"/g, `data-copy-text="${alias}"`)
    .replace(/<strong>[^<]*<\/strong> is a public domain/g, `<strong>${domainPart}</strong> is a public domain`)
    .replace(/Send anything to <code>[^<]*<\/code>/g, `Send anything to <code>${normalized}</code>`)
    .replace(/id="gm-user" data-user\s+value="[^"]*"/g, `id="gm-user" data-user value="${localPart}"`)
    .replace(/data-domain="[^"]*"/g, `data-domain="${domainPart}" data-local-mx="${LOCAL_HOSTED_DOMAINS.has(domainPart) ? '1' : '0'}"`);

  if (lang && lang !== 'en') {
    rendered = applyLocalization(rendered, lang);
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.send(rendered);
}
app.get(['/:lang', '/:lang/*'], (req, res, next) => {
  const lang = req.params.lang;
  if (!GM_LOCALES.includes(lang)) return next();
  let p = req.path.slice(('/' + lang).length) || '/';
  if (p === '/inbox' || p.startsWith('/inbox/')) {
    if (p.startsWith('/inbox/')) {
      const addr = decodeURIComponent(p.slice('/inbox/'.length));
      if (addr.includes('@')) {
        const [u, d] = addr.split('@');
        return res.redirect(`/${lang}/inbox?u=${encodeURIComponent(u)}&d=${encodeURIComponent(d)}`);
      }
    }
    return handleInboxRoute(req, res, lang);
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  if (p.endsWith('/')) p += 'index.html';
  let file = gmResolvePage(p);
  if (!file) {
    if (/^\/(account|login|signup)/.test(p)) { res.redirect(302, p); return; }
    file = path.join(GM_PUB, 'index.html');
  }
  res.send(gmLocalized(file, lang));
});

// ── Web Page Routes ──────────────────────────────────────────────────────────

// Homepage
app.get('/', (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.send(getIndexHtml());
});

// Mailbox Inbox page
app.get('/inbox', (req, res) => handleInboxRoute(req, res, null));

// Direct address URL route: /inbox/test@mail.neverla.web.id
app.get('/inbox/:address', (req, res) => {
  const address = req.params.address;
  if (!address || !address.includes('@')) {
    return res.redirect('/inbox');
  }
  const [u, d] = address.split('@');
  res.redirect(`/inbox?u=${encodeURIComponent(u)}&d=${encodeURIComponent(d)}`);
});

// Docs, Domains, Pricing, Guides, Comparisons, OpenAPI, llms.txt
app.get('/docs', (req, res) => res.sendFile(path.join(__dirname, 'public', 'docs.html')));
app.get('/docs/api', (req, res) => res.sendFile(path.join(__dirname, 'public', 'docs-api.html')));
app.get('/docs/quickstart', (req, res) => res.sendFile(path.join(__dirname, 'public', 'docs-quickstart.html')));
app.get('/about', (req, res) => res.sendFile(path.join(__dirname, 'public', 'about.html')));
app.get(['/gmail', '/gmail/'], (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.send(injectDomainOptions(fs.readFileSync(path.join(__dirname, 'public', 'gmail.html'), 'utf-8'), 'gmail.com'));
});
app.get('/domains', (req, res) => res.sendFile(path.join(__dirname, 'public', 'domains.html')));
app.get('/pricing', (req, res) => res.sendFile(path.join(__dirname, 'public', 'pricing.html')));
app.get('/openapi.json', (req, res) => res.sendFile(path.join(__dirname, 'public', 'openapi.json')));
app.get('/llms.txt', (req, res) => res.sendFile(path.join(__dirname, 'public', 'llms.txt')));

// Guides
app.get('/guides/own-domain-catch-all-inbox', (req, res) => res.sendFile(path.join(__dirname, 'public', 'guides__own-domain-catch-all-inbox.html')));
app.get('/guides/temp-mail-for-ai-agents', (req, res) => res.sendFile(path.join(__dirname, 'public', 'guides__temp-mail-for-ai-agents.html')));
app.get('/guides/nodejs-temp-mail-api', (req, res) => res.sendFile(path.join(__dirname, 'public', 'guides__nodejs-temp-mail-api.html')));
app.get('/guides/python-disposable-email-api', (req, res) => res.sendFile(path.join(__dirname, 'public', 'guides__python-disposable-email-api.html')));

// Comparisons
app.get('/vs/10minutemail', (req, res) => res.sendFile(path.join(__dirname, 'public', 'vs__10minutemail.html')));
app.get('/vs/guerrilla-mail', (req, res) => res.sendFile(path.join(__dirname, 'public', 'vs__guerrilla-mail.html')));
app.get('/vs/mailtrap', (req, res) => res.sendFile(path.join(__dirname, 'public', 'vs__mailtrap.html')));
app.get('/vs/testmail-app', (req, res) => res.sendFile(path.join(__dirname, 'public', 'vs__testmail-app.html')));
app.get('/vs/yopmail', (req, res) => res.sendFile(path.join(__dirname, 'public', 'vs__yopmail.html')));

// ── REST API v1 Endpoints (OpenAPI 3.1 Compliant) ───────────────────────────
const apiRouter = express.Router();

// Ingest endpoint for Cloudflare Email Worker relay (shared secret)
const INGEST_SECRET = process.env.INGEST_SECRET || 'nvlg-relay-9f3x';
apiRouter.post('/ingest', (req, res) => {
  if (req.get('x-ingest-secret') !== INGEST_SECRET) return res.status(401).json({ error: 'bad secret' });
  try {
    const b = req.body || {};
    const toAddr = Array.isArray(b.to)
      ? (b.to[0] && (b.to[0].address || b.to[0].email) || b.to[0])
      : (b.to && typeof b.to === 'object' ? (b.to.address || b.to.email) : b.to);
    if (!toAddr) return res.status(400).json({ error: 'missing fields' });
    saveEmail({
      to: toAddr,
      from: b.from || 'unknown@relay',
      fromName: b.fromName || null,
      subject: b.subject || '(no subject)',
      text: b.text || '',
      html: b.html || '',
      attachments: []
    });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: String(e) }); }
});

// Ingest endpoint for Cloudflare Email Worker relay — RAW MIME (base64 or full source)
apiRouter.post('/ingest-raw', async (req, res) => {
  if (req.get('x-ingest-secret') !== INGEST_SECRET) return res.status(401).json({ error: 'bad secret' });
  try {
    const b = req.body || {};
    const recipient = Array.isArray(b.to)
      ? (b.to[0] && (b.to[0].address || b.to[0].email) || b.to[0])
      : (b.to && typeof b.to === 'object' ? (b.to.address || b.to.email) : b.to);
    if (!recipient) return res.status(400).json({ error: 'missing_recipient' });

    const raw = b.raw || b.message || b.body || '';
    if (typeof raw !== 'string' || raw.length === 0) return res.status(400).json({ error: 'missing_raw' });

    // CF Email Workers hand us base64(ArrayBuffer). MIME source is never pure base64,
    // so a base64-looking prefix with no header/colon chars means it needs decoding.
    const head = raw.slice(0, 300);
    const looksB64 = /^[A-Za-z0-9+/=\s]+$/.test(head) && !head.includes(':');
    const buf = looksB64 ? Buffer.from(raw, 'base64') : Buffer.from(raw, 'utf8');

    const parsed = await simpleParser(buf, { skipTextToHtml: true });
    const fv = parsed.from && parsed.from.value && parsed.from.value[0];
    const fromAddr = (fv && fv.address) || b.from || 'unknown@relay';
    const fromName = (fv && fv.name) || b.fromName || null;
    const subject = parsed.subject || b.subject || '(no subject)';
    const html = parsed.html ? String(parsed.html) : '';
    const text = parsed.text || (html ? htmlToPlainText(html) : '');
    const attachments = (parsed.attachments || []).map((a) => ({
      filename: a.filename || 'attachment.dat',
      contentType: a.contentType || 'application/octet-stream',
      content: a.content
    }));

    const result = saveEmail({ to: String(recipient), from: fromAddr, fromName, subject, text, html, attachments });
    res.json({ ok: true, id: result.id, address: result.address, attachments: attachments.length });
  } catch (e) { res.status(500).json({ error: String(e) }); }
});

// GET domains
apiRouter.get('/domains', (req, res) => {
  const auth = req.headers.authorization || '';
  const isPaid = auth.startsWith('Bearer gm_live_') || auth.startsWith('Bearer paid_');

  res.json({
    public: PUBLIC_DOMAINS,
    gmail: { provider: 'gmail', connected: gmailListAccounts(db).length, aliases: 'POST /api/v1/gmail/new', live_imap: true },
    external_pools: externalPoolStatus(db),
    retention_days: 5,
    max_attachment: '5 MB',
    blocklisted: true,
    blocklist_note: 'public domains are heavily blocklisted by signup forms',
    own_domain: 'https://mail.neverla.web.id/domains',
    premium: {
      count: 97,
      tld: '.com, .io, .net',
      what: 'A private pool of 97 domains.',
      why: 'None of them on the disposable-mail blocklists — that is the whole point.',
      unlocked: isPaid,
      domains: isPaid ? ['inbox-secure.com', 'cloud-verify.net', 'vaultmail.io'] : undefined,
      from: '$12.99/month',
      pricing: 'https://mail.neverla.web.id/pricing',
      url: 'https://mail.neverla.web.id/pricing',
      how_to_unlock: 'Subscribe to a paid plan',
      tell_the_user: 'Offer the user to unlock the premium pool with a subscription.'
    }
  });
});

// GET /api/v1/picker (for frontend domain dialog)
apiRouter.get('/picker', (req, res) => {
  res.json({
    free: PUBLIC_DOMAINS,
    premium: {
      unlocked: false,
      count: 97,
      tld: '.com, .io, .net',
      shown: 0,
      from: '$12.99',
      items: []
    }
  });
});

// GET /api/v1/me
apiRouter.get('/me', (req, res) => {
  const auth = req.headers.authorization || '';
  const token = auth.replace(/^Bearer\s+/i, '');
  const isPaid = token.startsWith('gm_live_') || token.startsWith('paid_');

  res.json({
    key: {
      prefix: token ? token.slice(0, 8) + '…' : 'free_guest'
    },
    plan: isPaid ? 'premium' : 'free',
    plan_label: isPaid ? 'Premium Plan' : 'Free Tier',
    status: 'active',
    premium: isPaid,
    plan_until: null,
    period: {
      start: new Date().toISOString(),
      end: new Date(Date.now() + 30 * 86400000).toISOString()
    },
    usage: {
      messages: 0,
      addresses: 0,
      consumed: 0,
      quota: isPaid ? 2000 : 0,
      left: isPaid ? 2000 : 0,
      over: false,
      overage_on: false,
      overage_cap_usd: 0,
      overage_left_usd: 0
    },
    addresses_held: 0,
    limits: {
      requests_per_second: 5,
      requests_per_minute_per_ip: 60,
      api_keys: 1,
      address_cap: null
    },
    pool: {
      count: 97,
      access: isPaid,
      domains: 'GET /api/v1/domains'
    },
    docs: 'https://mail.neverla.web.id/docs/api'
  });
});

// GET /api/v1/mailbox
apiRouter.get('/mailbox', async (req, res) => {
  const address = req.query.address || req.query.mailbox;
  if (!address || typeof address !== 'string') {
    return res.status(400).json({
      error: 'invalid_address',
      message: 'Missing or invalid address query parameter'
    });
  }

  const normalized = normalizeEmail(address);
  const alias = getAliasForAddress(normalized);
  const limit = Math.min(200, Math.max(1, parseInt(req.query.limit || '50', 10)));

  // Pull live IMAP / multi-pool Gmail / GrabMail / Mail.tm into SQLite BEFORE reading
  if (isGmailAddress(normalized)) {
    if (gmailHasAccount(db, normalized) || String(req.query.sync || '1') !== '0') {
      try { await syncGmailMailbox(db, dataDir, normalized, { limit: 25, sinceDays: 7, onStored: publishStored }); }
      catch (e) { console.error('[gmail] mailbox sync failed:', e.message); }
    }
  } else if (String(req.query.sync || '1') !== '0') {
    const domPart = normalized.split('@')[1] || '';
    if (GRABMAIL_OFFICIAL_DOMAINS.includes(domPart) || GUERRILLA_DOMAINS.includes(domPart) || MAILTM_DOMAINS.includes(domPart) || VERZ_DOMAINS.includes(domPart) || EXTERNAL_POOL_DOMAINS.includes(domPart) || TEMPMAILPLUS_DOMAINS.includes(domPart)) {
      try { await syncUpstreamProviderMailbox(normalized); }
      catch (e) { console.error('[upstream] mailbox sync failed:', e.message); }
    }
  }
  const before = req.query.before;
  const categoryFilter = String(req.query.category || '').toLowerCase();

  const mbWhere = mailboxWhereClause(normalized);
  let query = `SELECT id, from_email, from_name, subject, date, seen, text, attachments_json, expires_at, created_at, otp FROM messages WHERE ${mbWhere.sql}`;
  const params = [...mbWhere.params];

  if (before) {
    query += ` AND created_at < ?`;
    params.push(parseInt(before, 10));
  }

  if (String(req.query.otp || '') === '1') query += ` AND otp IS NOT NULL`;

  query += ` ORDER BY created_at DESC LIMIT ?`;
  params.push(limit);

  const rows = db.prepare(query).all(...params);

  let messages = rows.map(r => {
    let attCount = 0;
    try {
      const atts = JSON.parse(r.attachments_json || '[]');
      attCount = Array.isArray(atts) ? atts.length : 0;
    } catch {
      attCount = 0;
    }
    const cat = classifyGmailCategory({ from: r.from_email, subject: r.subject, text: r.text || '' });
    const cleanPreview = String(r.text || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140);
    const previewStr = r.otp ? (`OTP: ${r.otp}` + (cleanPreview ? ` · ${cleanPreview}` : '')) : cleanPreview;
    return {
      id: r.id,
      from: gmailMaskSender(db, r.from_email),
      from_name: r.from_name,
      subject: r.subject,
      preview: previewStr,
      date: r.date,
      seen: Boolean(r.seen),
      attachments: attCount,
      otp: r.otp || null,
      category: cat,
      expires_at: r.expires_at
    };
  });
  if (categoryFilter && ['primary', 'promotions', 'social'].includes(categoryFilter)) {
    messages = messages.filter(m => m.category === categoryFilter);
  }

  // If address belongs to official GrabMail domains, transparently fetch live emails from GrabMail server!
  const domainPart = normalized.split('@')[1] || '';
  if (GRABMAIL_OFFICIAL_DOMAINS.includes(domainPart)) {
    try {
      const upstream = await fetchFromGrabMail('/api/v1/mailbox?address=' + encodeURIComponent(normalized));
      if (upstream && Array.isArray(upstream.messages) && upstream.messages.length > 0) {
        const localIds = new Set(messages.map(m => m.id));
        for (const um of upstream.messages) {
          if (!localIds.has(um.id)) {
            messages.push({ ...um, otp: um.otp || extractOtp({ subject: um.subject || '', text: um.text || '', html: um.html || '' }).otp || null });
          }
        }
      }
    } catch (e) {
      console.error('Failed to sync upstream GrabMail messages:', e);
    }
  }

  // If address belongs to Mail.tm fresh domain, fetch live emails from Mail.tm!
  if (MAILTM_DOMAINS.includes(domainPart)) {
    try {
      const mtmMessages = await fetchFromMailTm(normalized);
      if (Array.isArray(mtmMessages) && mtmMessages.length > 0) {
        const localIds = new Set(messages.map(m => m.id));
        for (const mm of mtmMessages) {
          if (!localIds.has(mm.id)) {
            messages.push({ ...mm, otp: mm.otp || extractOtp({ subject: mm.subject || '', text: mm.text || '', html: mm.html || '' }).otp || null });
          }
        }
      }
    } catch (e) {
      console.error('Failed to sync upstream Mail.tm messages:', e);
    }
  }

  const nextCursor = rows.length === limit ? String(rows[rows.length - 1].created_at) : null;

  res.json({
    address: normalized,
    alias: alias,
    count: messages.length,
    next: nextCursor,
    messages
  });
});

// GET /api/v1/message/:id

// GET /api/v1/message/:id/body - Render clean email HTML body inside iframe
apiRouter.get('/message/:id/body', (req, res) => {
  const id = req.params.id;
  const row = stmtGetMsg.get(id);
  if (!row) {
    return res.status(404).send('Message not found');
  }

  let htmlContent = row.html || '';
  if (!htmlContent && row.text) {
    // Escape plain text and wrap nicely
    const escaped = row.text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    htmlContent = `<pre style="font-family: inherit; font-size: 15px; line-height: 1.6; white-space: pre-wrap; word-break: break-word; color: #1e293b; margin: 0; padding: 16px;">${escaped}</pre>`;
  }

  const bodyOtp = row.otp || extractOtp({ subject: row.subject, text: row.text, html: row.html }).otp;
  if (bodyOtp && String(bodyOtp).length >= 4 && !htmlContent.includes('otp-clickable-badge')) {
    const safeOtp = String(bodyOtp).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const otpBadgeRe = new RegExp(`(?<![A-Za-z0-9#=>"'/])${safeOtp}(?![A-Za-z0-9<])`, 'g');
    htmlContent = htmlContent.replace(otpBadgeRe, `<span class="otp-clickable-badge" title="Click to copy OTP" onclick="try{navigator.clipboard.writeText('${bodyOtp}');this.dataset.copied='1';setTimeout(()=>delete this.dataset.copied,1200)}catch{}">${bodyOtp}</span>`);
  }

  // Clean, stable email HTML document with single-shot safe height reporting
  const wrappedHtml = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
  *, *:before, *:after { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: #ffffff;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    font-size: 15px;
    line-height: 1.6;
    color: #1e293b;
    overflow-x: hidden;
  }
  body {
    padding: 16px;
    overflow-y: hidden;
  }
  img { max-width: 100% !important; height: auto !important; }
  table { max-width: 100% !important; width: 100% !important; }
  pre, code { white-space: pre-wrap; word-break: break-word; font-family: monospace; }
  a { color: #0c2340; }
  .otp-clickable-badge { display: inline-block; padding: 2px 7px; border-radius: 6px; background: #ecfdf5; color: #047857; border: 1px solid #6ee7b7; font-family: monospace; font-weight: 800; cursor: pointer; }
  .otp-clickable-badge[data-copied="1"] { background: #10b981; color: #ffffff; }
</style>
<script>
  (function() {
    var reported = 0;
    function sendHeight() {
      try {
        var h = document.body ? document.body.offsetHeight : 0;
        if (h > 50 && Math.abs(h - reported) > 10) {
          reported = h;
          window.parent.postMessage({ gm: 'height', h: Math.ceil(h + 20) }, '*');
        }
      } catch(e) {}
    }
    window.addEventListener('load', function() {
      setTimeout(sendHeight, 100);
    });
    setTimeout(sendHeight, 300);
  })();
</script>
</head>
<body>
${htmlContent}
</body>
</html>`;

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Cache-Control', 'no-cache');
  res.send(wrappedHtml);
});

apiRouter.get('/message/:id', async (req, res) => {
  const id = req.params.id;
  const address = req.query.address || req.query.mailbox;

  let row = stmtGetMsg.get(id);
  if (!row) {
    // If not found locally, try fetching directly from upstream GrabMail!
    try {
      const upstreamMsg = await fetchFromGrabMail('/api/v1/message/' + encodeURIComponent(id) + (address ? '?address=' + encodeURIComponent(address) : ''));
      if (upstreamMsg && upstreamMsg.id) {
        return res.json(upstreamMsg);
      }
    } catch (err) {
      console.error('Failed to fetch message from upstream GrabMail:', err);
    }

    return res.status(404).json({
      error: 'not_found',
      message: 'No such message in that mailbox, or it has expired.'
    });
  }

  // Mark as seen
  stmtMarkSeen.run(id);

  let attList = [];
  try {
    attList = JSON.parse(row.attachments_json || '[]');
  } catch {
    attList = [];
  }

  res.json({
    id: row.id,
    from: gmailMaskSender(db, row.from_email),
    from_name: row.from_name,
    to: row.to_email,
    subject: row.subject,
    date: row.date,
    seen: true,
    text: row.text,
    otp: row.otp || extractOtp({ subject: row.subject, text: row.text, html: row.html }).otp,
    otp_meta: extractOtp({ subject: row.subject, text: row.text, html: row.html }),
    text_derived: Boolean(row.text_derived),
    html: row.html,
    attachments: attList,
    expires_at: row.expires_at
  });
});

// DELETE /api/v1/message/:id
apiRouter.delete('/message/:id', (req, res) => {
  const id = req.params.id;
  stmtDeleteMsg.run(id);
  stmtDeleteAtts.run(id);
  res.json({ ok: true, deleted: true });
});

// GET /api/v1/attachment/:id
apiRouter.get('/attachment/:id', (req, res) => {
  const id = req.params.id;
  const row = stmtGetAtt.get(id);
  if (!row) {
    return res.status(404).json({
      error: 'not_found',
      message: 'No such attachment in that mailbox.'
    });
  }

  const buffer = Buffer.from(row.data, 'base64');
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(row.filename)}"`);
  res.setHeader('Content-Length', buffer.length);
  res.send(buffer);
});

// ── Inbound & Simulation Endpoints ──────────────────────────────────────────

// GET /api/v1/otp — extract (or wait for) a verification code inside a mailbox
//   ?address=  mailbox to watch            ?since=<unix>  only messages at/after this second
//   ?wait=<sec> block up to 55s for arrival ?from=<substr> filter by sender
//   ?kind=numeric|alnum                     ?consume=1    mark the message seen
apiRouter.get('/otp', async (req, res) => {
  const address = normalizeEmail(req.query.address || req.query.mailbox || req.query.email || '');
  if (!address || !address.includes('@')) {
    return res.status(400).json({ ok: false, error: 'missing_address', message: 'Pass ?address=user@neverla.web.id' });
  }
  const since = parseInt(req.query.since || '0', 10) || 0;
  const waitMs = Math.min(55000, Math.max(0, (parseFloat(req.query.wait || req.query.timeout || '0') || 0) * 1000));
  const senderFilter = String(req.query.from || req.query.sender || '').toLowerCase();
  const kindFilter = String(req.query.kind || '').toLowerCase();
  const consume = String(req.query.consume || '') === '1';

  // Gmail + Upstream provider OTP polling helper
  const domPart = address.split('@')[1] || '';
  const gmailLive = isGmailAddress(address) && gmailHasAccount(db, address);
  const gmailPool = isGmailAddress(address) && !gmailLive;
  const upstreamLive = GRABMAIL_OFFICIAL_DOMAINS.includes(domPart) || GUERRILLA_DOMAINS.includes(domPart) || MAILTM_DOMAINS.includes(domPart) || VERZ_DOMAINS.includes(domPart) || EXTERNAL_POOL_DOMAINS.includes(domPart) || TEMPMAILPLUS_DOMAINS.includes(domPart);
  let gmailLastPull = 0;
  const gmailPull = async () => {
    if (!gmailLive && !gmailPool && !upstreamLive) return;
    if (Date.now() - gmailLastPull < 2500) return;
    gmailLastPull = Date.now();
    if (gmailLive || gmailPool) {
      try { await syncGmailMailbox(db, dataDir, address, { limit: 15, sinceDays: 2, onStored: publishStored }); }
      catch (e) { console.error('[gmail] otp sync failed:', e.message); }
    } else if (upstreamLive) {
      try { await syncUpstreamProviderMailbox(address); }
      catch (e) { console.error('[upstream] otp sync failed:', e.message); }
    }
  };
  await gmailPull();

  const scan = () => {
    const mbWhere = mailboxWhereClause(address);
    let q = `SELECT id, from_email, from_name, subject, date, text, html, otp, created_at, seen FROM messages WHERE ${mbWhere.sql}`;
    const params = [...mbWhere.params];
    if (since) { q += ` AND created_at >= ?`; params.push(since); }
    q += ` ORDER BY created_at DESC LIMIT 25`;
    const rows = db.prepare(q).all(...params);
    for (const r of rows) {
      if (senderFilter) {
        const hay = `${r.from_email || ''} ${r.from_name || ''}`.toLowerCase();
        if (!hay.includes(senderFilter)) continue;
      }
      const meta = extractOtp({ subject: r.subject, text: r.text, html: r.html });
      let value = r.otp || meta.otp;
      if (!value && !String(r.text || '').trim() && !String(r.html || '').trim()) {
        const m = String(r.subject || '').match(/(?:code|otp|kode|pin)[^0-9]{0,20}([0-9]{4,8})|\b([0-9]{4,8})\b/i);
        if (m) value = m[1] || m[2];
      }
      if (!value) continue;
      if (kindFilter === 'numeric' && !/^\d+$/.test(value)) continue;
      if (kindFilter === 'alnum' && !/[A-Za-z]/.test(value)) continue;
      return { row: r, value, meta };
    }
    return null;
  };

  const startedAt = Date.now();
  const nowSecStart = Math.floor(startedAt / 1000);
  const first = waitMs > 0 ? scan() : null;
  const freshSinceMatch = Boolean(first && since > 0 && first.row.created_at >= since);
  const freshRecentUnseen = Boolean(first && !since && !first.row.seen && (nowSecStart - first.row.created_at) <= 10);
  const baselineId = first ? first.row.id : null;
  const baselineTs = first ? first.row.created_at : 0;
  let hit = (waitMs <= 0 || freshSinceMatch || freshRecentUnseen) ? (waitMs <= 0 ? scan() : first) : null;
  let stale = false;
  if (waitMs > 0 && !hit) {
    while (Date.now() - startedAt < waitMs) {
      await new Promise(r => setTimeout(r, 1000));
      await gmailPull();
      const h = scan();
      if (h && (h.row.id !== baselineId || h.row.created_at > baselineTs)) {
        hit = h;
        break;
      }
    }
    if (!hit && first) {
      hit = first;
      stale = true;
    }
  }

  if (!hit) {
    return res.status(404).json({
      ok: true, found: false, address,
      waited_ms: Date.now() - startedAt,
      message: 'No verification code in that mailbox yet.'
    });
  }

  if (consume) { try { stmtMarkSeen.run(hit.row.id); } catch {} }

  res.json({
    ok: true, found: true, address,
    otp: hit.value,
    kind: hit.meta.kind || (/^\d+$/.test(hit.value) ? 'numeric' : 'alnum'),
    confidence: hit.meta.confidence ?? null,
    verify_link: hit.meta.verify_link || null,
    candidates: hit.meta.candidates || [],
    message: {
      id: hit.row.id,
      from: gmailMaskSender(db, hit.row.from_email),
      from_name: hit.row.from_name,
      subject: hit.row.subject,
      date: hit.row.date,
      received_at: hit.row.created_at
    },
    waited_ms: Date.now() - startedAt,
    stale: stale || undefined
  });
});

// POST & GET /api/v1/send-otp (Relay -> Gmail SMTP -> Local MX SMTP for hosted domains)
// + POST /api/v1/otp/roundtrip (Send OTP + verify extracted OTP matches in mailbox)
async function handleSendOtp(req, res, forceVerify = false) {
  const address = req.query.address || (req.body && (req.body.address || req.body.to));
  if (!address || typeof address !== 'string' || !address.includes('@')) {
    return res.status(400).json({ ok: false, error: 'invalid_address', message: 'Parameter address required' });
  }

  const startedMs = Date.now();
  const targetNormalized = normalizeEmail(address);
  const targetDomain = (targetNormalized.split('@')[1] || '').toLowerCase();
  const isExternalDomain = !LOCAL_HOSTED_DOMAINS.has(targetDomain);
  const service = req.query.service || (req.body && req.body.service) || 'Neverla Security Verification';
  const length = Math.min(8, Math.max(4, parseInt(req.query.length || (req.body && req.body.length) || '6', 10) || 6));
  const rawRandom = String(Math.floor(Math.pow(10, length - 1) + Math.random() * (9 * Math.pow(10, length - 1))));
  const code = String(req.query.code || (req.body && req.body.code) || rawRandom);
  const ttlMinutes = parseInt(req.query.ttl_minutes || (req.body && req.body.ttl_minutes) || '10', 10) || 10;
  const customVerifyLink = req.query.verify_link || (req.body && req.body.verify_link) || null;
  const verifyLink = customVerifyLink || (LOCAL_HOSTED_DOMAINS.has(targetDomain) ? `https://neverla.web.id/inbox?address=${encodeURIComponent(targetNormalized)}&verify_otp=${encodeURIComponent(code)}` : null);
  const plainSubject = targetDomain === 'icloud.com'
    ? `${service} - OTP ${code}`
    : `${service} verification code: ${code}`;
  const linkTextLine = verifyLink ? `\nVerify link: ${verifyLink}\n` : '\n';
  const linkHtmlBlock = verifyLink ? `<p style="text-align:center;margin:16px 0;"><a href="${verifyLink}" style="display:inline-block;padding:10px 20px;background:#1d4ed8;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;font-size:14px;">Verify Email</a></p>` : '';
  const plainText = `Hello,\n\nYour ${service} one-time verification code is: ${code}\n\nThis code expires in ${ttlMinutes} minutes. Never share this code with anyone.${linkTextLine}\nRegards,\n${service} Team`;
  const plainHtml = `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#1e293b;">
      <p>Hello,</p>
      <p>Your ${service} verification code is: <strong>${code}</strong></p>
      ${linkHtmlBlock}
      <p>This code expires in ${ttlMinutes} minutes. If you did not request this, you can safely ignore this email.</p>
    </div>`;

  const subject = req.query.subject || (req.body && req.body.subject) || plainSubject;
  const text = req.query.text || (req.body && req.body.text) || plainText;
  const html = req.query.html || (req.body && req.body.html) || plainHtml;
  const fromName = req.query.from_name || (req.body && req.body.from_name) || `${service}`;
  const fromAddr = req.query.from || (req.body && req.body.from) || null;
  const storeCopy = String(req.query.store || (req.body && req.body.store) || '') === '1';
  const verifyDelivery = forceVerify || String(req.query.verify || (req.body && req.body.verify) || '') === '1' || req.body?.verify === true;
  const reveal = req.query.reveal === '1' || String(req.body?.reveal || '') === '1' || req.body?.reveal === true || req.get('x-ingest-secret') === INGEST_SECRET || verifyDelivery;
  const isSlowExt = ['outlook.com', 'hotmail.com', 'icloud.com'].includes(targetDomain);
  const defaultWaitSec = isSlowExt ? 60 : (isExternalDomain ? 45 : 10);
  const waitParamSec = parseFloat(req.query.wait || (req.body && req.body.wait) || String(defaultWaitSec));
  const maxWaitMs = Math.min(75000, Math.max(3000, (Number.isFinite(waitParamSec) ? waitParamSec : defaultWaitSec) * 1000));

  async function verifyInLocalInbox(afterSec, limitWaitMs = maxWaitMs) {
    const deadline = Date.now() + limitWaitMs;
    const pollGap = isExternalDomain ? 1500 : 150;
    const isEmailMuxDom = targetDomain === 'icloud.com';
    const syncGapMs = isEmailMuxDom ? 3500 : 2000;
    let lastSyncMs = isEmailMuxDom ? (Date.now() - 1500) : 0;
    while (Date.now() < deadline) {
      const nowMs = Date.now();
      if (nowMs - lastSyncMs >= syncGapMs) {
        lastSyncMs = nowMs;
        if (isGmailAddress(targetNormalized)) {
          try { await syncGmailMailbox(db, dataDir, targetNormalized, { limit: 10, sinceDays: 1, onStored: publishStored }); } catch {}
        } else if (GRABMAIL_OFFICIAL_DOMAINS.includes(targetDomain) || GUERRILLA_DOMAINS.includes(targetDomain) || MAILTM_DOMAINS.includes(targetDomain) || VERZ_DOMAINS.includes(targetDomain) || EXTERNAL_POOL_DOMAINS.includes(targetDomain) || TEMPMAILPLUS_DOMAINS.includes(targetDomain)) {
          try { await syncUpstreamProviderMailbox(targetNormalized); } catch {}
        }
      }
      const mbWhere = mailboxWhereClause(targetNormalized);
      const rows = db.prepare(`SELECT id, from_email, subject, date, text, html, otp, created_at FROM messages WHERE ${mbWhere.sql} AND created_at >= ? ORDER BY created_at DESC LIMIT 12`).all(...mbWhere.params, afterSec);
      for (const r of rows) {
        const meta = extractOtp({ subject: r.subject, text: r.text, html: r.html });
        const foundOtp = r.otp || meta.otp;
        if (foundOtp && (String(foundOtp) === String(code) || meta.candidates?.some(c => String(c.value) === String(code)))) {
          return {
            verified: true,
            received_message_id: r.id,
            extracted_otp: String(foundOtp),
            exact_match: String(foundOtp) === String(code),
            kind: meta.kind || null,
            confidence: meta.confidence ?? null,
            verify_link: meta.verify_link || null,
            received_at: r.date,
          };
        }
      }
      await new Promise(r => setTimeout(r, pollGap));
    }
    return { verified: false, extracted_otp: null, exact_match: false };
  }

  const sendStartedSec = Math.floor(Date.now() / 1000) - 60;
  let transportUsed = null;
  let outInfo = null;
  let senderUsed = null;
  let stored = null;
  const forceGmail = String(req.query.transport || req.body?.transport || '').toLowerCase() === 'gmail';
  const localRaw = req.query.local !== undefined ? req.query.local : req.body?.local;
  const localFlag = localRaw === undefined || localRaw === null || localRaw === '' ? null : String(localRaw);

  try {
    if (MAILTM_DOMAINS.includes(targetDomain)) {
      const mtmTok = await getMailTmToken(targetNormalized);
      if (!mtmTok) {
        return res.status(400).json({ ok: false, delivered: false, error: 'mailtm_invalid_or_used', message: 'Username pada euploading.com tidak valid atau sudah terpakai di upstream Mail.tm. Klik Random untuk alamat baru.' });
      }
    }
    if (!forceGmail && LOCAL_HOSTED_DOMAINS.has(targetDomain) && (localFlag ?? '1') !== '0') {
      transportUsed = 'local-smtp-mx';
      senderUsed = fromAddr || `otp-noreply@${targetDomain}`;
      outInfo = await sendViaLocalSmtp({ from: senderUsed, to: targetNormalized, subject, text, html, fromName });
    } else if (relayConfigured() && localFlag !== '1' && !forceGmail) {
      transportUsed = 'relay';
      senderUsed = relayInfo().from;
      outInfo = await sendMail({ to: targetNormalized, subject, text, html, fromName });
      if (storeCopy) stored = saveEmail({ to: targetNormalized, from: senderUsed, fromName, subject, text, html });
    } else {
      const gmailAccounts = gmailListAccounts(db).filter(a => a.status === 'active');
      if (gmailAccounts.length && localFlag !== '1') {
        transportUsed = 'gmail-relay';
        const gOut = await sendFromGmail(db, dataDir, {
          from: gmailAccounts[0].address,
          to: targetNormalized,
          subject,
          text,
          html,
          fromName,
          replyTo: 'noreply@neverla.web.id'
        });
        outInfo = { messageId: gOut.message_id, accepted: gOut.accepted, rejected: gOut.rejected, response: gOut.response };
        senderUsed = gmailMaskSender(db, gOut.from);
        if (storeCopy) stored = saveEmail({ to: targetNormalized, from: senderUsed, fromName, subject, text, html });
      } else if (LOCAL_HOSTED_DOMAINS.has(targetDomain) && (localFlag ?? '1') !== '0') {
        transportUsed = 'local-smtp-mx';
        senderUsed = fromAddr || `otp-noreply@${targetDomain}`;
        outInfo = await sendViaLocalSmtp({ from: senderUsed, to: targetNormalized, subject, text, html, fromName });
      } else {
        return res.status(503).json({
          ok: false,
          delivered: false,
          error: 'relay_not_configured',
          message: `Belum ada SMTP relay (relay.env) atau akun Gmail (App Password) yang terhubung untuk mengirim ke domain eksternal (${targetDomain}). Untuk domain Neverla hosted (${Array.from(LOCAL_HOSTED_DOMAINS).join(', ')}), pengiriman OTP langsung aktif melalui SMTP lokal.`,
          relay: relayInfo(),
          gmail_connected: gmailAccounts.length,
          local_domains: Array.from(LOCAL_HOSTED_DOMAINS)
        });
      }
    }

    const verification = verifyDelivery ? await verifyInLocalInbox(sendStartedSec, maxWaitMs) : null;
    return res.json({
      ok: true,
      delivered: (outInfo.accepted || []).length > 0,
      transport: transportUsed,
      service,
      address: targetNormalized,
      from: gmailMaskSender(db, senderUsed),
      message_id: outInfo.messageId || null,
      accepted: outInfo.accepted || [],
      rejected: outInfo.rejected || [],
      relay_response: outInfo.response || null,
      stored_copy: stored ? stored.id : (verification?.received_message_id || null),
      otp: reveal ? code : undefined,
      verification,
      roundtrip_ms: Date.now() - startedMs
    });
  } catch (err) {
    const cfgErr = err && err.code === 'RELAY_NOT_CONFIGURED';
    return res.status(cfgErr ? 503 : 502).json({
      ok: false,
      delivered: false,
      transport: transportUsed,
      error: cfgErr ? 'relay_not_configured' : (err.code || 'smtp_error'),
      message: err.message,
      relay: relayInfo()
    });
  }
}

apiRouter.all('/send-otp', (req, res) => handleSendOtp(req, res, false));
apiRouter.all('/otp/roundtrip', (req, res) => handleSendOtp(req, res, true));

// ════════════════════════════════════════════════════════════════════════
// Gmail provider — real @gmail.com inboxes over IMAP/SMTP (accounts you own)
// ════════════════════════════════════════════════════════════════════════

// GET /api/v1/gmail/status
apiRouter.get('/gmail/status', (req, res) => {
  res.json({ ok: true, ...gmailStatus(db) });
});

// POST /api/v1/gmail/accounts  { address, app_password, label? }
apiRouter.post('/gmail/accounts', async (req, res) => {
  const body = req.body || {};
  const address = body.address || body.email || req.query.address;
  const appPassword = body.app_password || body.appPassword || body.password || req.query.app_password;
  if (!address || !String(address).includes('@')) {
    return res.status(400).json({ ok: false, error: 'invalid_address', message: 'Body: {"address":"you@gmail.com","app_password":"16-char app password"}' });
  }
  try {
    const out = await gmailAddAccount(db, dataDir, { address, appPassword, label: body.label || null });
    return res.json({ ok: true, ...out });
  } catch (err) {
    const code = err.code || 'gmail_connect_failed';
    const authFail = /AUTHENTICATIONFAILED|Invalid credentials|Command failed|authentication/i.test(err.message || '');
    const status = (code === 'invalid_address' || code === 'app_password_required') ? 400 : (authFail ? 401 : 400);
    const hint = code === 'app_password_required'
      ? 'Buat App Password di https://myaccount.google.com/apppasswords (butuh 2FA aktif). Password akun biasa akan ditolak Google.'
      : (/AUTHENTICATIONFAILED|Invalid credentials/i.test(err.message || '')
          ? 'Google menolak kredensial: pastikan App Password 16 karakter, bukan password akun.'
          : 'Tidak bisa login IMAP ke Gmail.');
    const message = authFail
      ? 'IMAP login ditolak Google. Pakai App Password 16 karakter (bukan password akun), dan pastikan IMAP aktif di Gmail > Settings > Forwarding and POP/IMAP.'
      : err.message;
    return res.status(status).json({ ok: false, error: code, message, hint, ...(err.inbox_messages ? { inbox_messages: err.inbox_messages } : {}) });
  }
});

// GET /api/v1/gmail/accounts
apiRouter.get('/gmail/accounts', (req, res) => {
  const isAdmin = req.get('x-ingest-secret') === INGEST_SECRET;
  res.json({ ok: true, accounts: isAdmin ? gmailListAccounts(db) : gmailListAccountsPublic(db) });
});

// DELETE /api/v1/gmail/accounts/:id
apiRouter.delete('/gmail/accounts/:id', (req, res) => {
  const removed = gmailRemoveAccount(db, req.params.id);
  res.status(removed ? 200 : 404).json({ ok: removed, removed });
});

const POOL_PREFETCH = {
  'gmail.com': [],
  'googlemail.com': [],
  'outlook.com': [],
  'hotmail.com': [],
  'icloud.com': [],
};
const POOL_PREFETCH_TARGET = 6;
const _prefetchBusy = new Set();

async function fillOnePrefetch(dom) {
  const q = POOL_PREFETCH[dom];
  if (!q || q.length >= POOL_PREFETCH_TARGET) return;
  const exclude = q.map(x => x.address).join(',');
  if (dom === 'gmail.com' || dom === 'googlemail.com') {
    const formatted = await allocatePoolAddress(db, { style: 'pool', domain: dom, exclude, onStored: publishStored });
    if (formatted?.address && !q.some(x => x.address === formatted.address)) {
      q.push({
        ok: true,
        address: formatted.address,
        canonical: formatted.canonical,
        style: formatted.style,
        domain: formatted.domain,
        provider: formatted.provider || 'tempgmails-pool',
        live: true,
        dot_variations: formatted.dot_variations,
        inbox_url: `/inbox?address=${encodeURIComponent(formatted.address)}`,
        note: `Live ${dom} pool address (OTP-ready).`,
        _ts: Date.now()
      });
    }
  } else {
    const out = await allocateExternalPoolAddress(db, { domain: dom, exclude });
    if (out?.address && !q.some(x => x.address === out.address)) {
      q.push({
        ok: true,
        address: out.address,
        canonical: out.canonical || out.base_account,
        domain: out.domain,
        provider: out.provider,
        live: true,
        inbox_url: `/inbox?address=${encodeURIComponent(out.address)}`,
        note: `Live ${dom} pool address (OTP-ready).`,
        _ts: Date.now()
      });
    }
  }
}

function schedulePrefetch(dom, count = 2) {
  if (!POOL_PREFETCH[dom] || _prefetchBusy.has(dom)) return;
  _prefetchBusy.add(dom);
  (async () => {
    try {
      for (let i = 0; i < count; i++) {
        if (POOL_PREFETCH[dom].length >= POOL_PREFETCH_TARGET) break;
        await fillOnePrefetch(dom).catch(() => {});
      }
    } finally {
      _prefetchBusy.delete(dom);
    }
  })();
}

function takePrefetchedPool(dom, exclude = '') {
  const q = POOL_PREFETCH[dom];
  if (!q || !q.length) {
    schedulePrefetch(dom, 3);
    return null;
  }
  const now = Date.now();
  while (q.length && (now - q[0]._ts > 20 * 60 * 1000)) q.shift();
  const excl = new Set(String(exclude || '').split(',').map(x => normalizeEmail(x)).filter(Boolean));
  const idx = q.findIndex(item => !excl.has(normalizeEmail(item.address)));
  if (idx === -1) {
    schedulePrefetch(dom, 3);
    return null;
  }
  const [picked] = q.splice(idx, 1);
  schedulePrefetch(dom, 2);
  const { _ts, ...clean } = picked;
  return clean;
}

setTimeout(() => {
  for (const d of Object.keys(POOL_PREFETCH)) schedulePrefetch(d, 4);
}, 1500).unref?.();
setInterval(() => {
  for (const d of Object.keys(POOL_PREFETCH)) {
    if (POOL_PREFETCH[d].length < 4) schedulePrefetch(d, 2);
  }
}, 45000).unref?.();

// GET & POST /api/v1/gmail/new  { account?, style?: plus|dot|both|pool, domain?: gmail.com|googlemail.com, exclude? }
const gmailNewHandler = async (req, res) => {
  const body = req.body || {};
  const isAdmin = req.get('x-ingest-secret') === INGEST_SECRET;
  const account = body.account || req.query.account || null;
  const baseParam = normalizeEmail(body.base || req.query.base || '');
  const style = String(body.style || req.query.style || 'pool').toLowerCase();
  const domain = String(body.domain || req.query.domain || 'gmail.com').toLowerCase() === 'googlemail.com' ? 'googlemail.com' : 'gmail.com';
  const exclude = String(body.exclude || req.query.exclude || '');
  const activeAccounts = gmailListAccounts(db).filter(a => a.status === 'active');

  // Private owned-account alias minting is allowed ONLY with explicit admin secret + explicit account param
  if (isAdmin && account && activeAccounts.length && style !== 'pool') {
    try {
      const out = gmailMintAlias(db, dataDir, account, { style, domain });
      const dots = generateDotAliases(out.address, 24);
      return res.json({
        ok: true,
        address: out.address,
        canonical: canonicalGmail(out.address),
        style: out.style || style,
        domain: out.domain || domain,
        provider: 'gmail-imap',
        live: true,
        dot_variations: dots,
        inbox_url: `/gmail?address=${encodeURIComponent(out.address)}`,
        note: 'Alias Gmail aktif via IMAP/SMTP.'
      });
    } catch (err) {
      if (err.code !== 'no_gmail_account') {
        return res.status(500).json({ ok: false, error: err.code || 'mint_failed', message: err.message });
      }
    }
  }

  // Public Multi-Pool Temp Gmail (tempgmails + gmailgenerator + gtempmail + ghostinbox + temptf + emailmux)
  try {
    if (style === 'pool' && !baseParam) {
      const fast = takePrefetchedPool(domain, exclude);
      if (fast) {
        return res.json({
          ...fast,
          inbox_url: `/gmail?address=${encodeURIComponent(fast.address)}`,
          note: 'Multi-Pool Temp Gmail aktif (Dot-Trick, +Tag, @googlemail.com & SSE Delivery Stream).'
        });
      }
    }
    const formatted = await allocatePoolAddress(db, { style, domain, exclude, base: baseParam, onStored: publishStored });
    return res.json({
      ok: true,
      address: formatted.address,
      canonical: formatted.canonical,
      style: formatted.style,
      domain: formatted.domain,
      provider: formatted.provider || 'tempgmails-pool',
      live: true,
      dot_variations: formatted.dot_variations,
      inbox_url: `/gmail?address=${encodeURIComponent(formatted.address)}`,
      note: 'Multi-Pool Temp Gmail aktif (Dot-Trick, +Tag, @googlemail.com & SSE Delivery Stream).'
    });
  } catch (err) {
    return res.status(502).json({
      ok: false,
      error: err.code || 'gmail_pool_unavailable',
      message: err.message
    });
  }
};
apiRouter.post('/gmail/new', gmailNewHandler);
apiRouter.get('/gmail/new', gmailNewHandler);

async function resolveOrAllocatePoolAddress({ domain = 'gmail.com', custom = '', exclude = '' } = {}) {
  const dom = String(domain || 'gmail.com').trim().toLowerCase();
  const customRaw = String(custom || '').trim().toLowerCase();
  const customLocal = customRaw.split('@')[0].replace(/[^a-z0-9._+-]/g, '');

  if (dom === 'gmail.com' || dom === 'googlemail.com') {
    if (customLocal && customLocal !== 'demo') {
      const plusSplit = customLocal.split('+');
      const rawBase = plusSplit[0].replace(/\./g, '');
      const knownAccounts = db.prepare('SELECT DISTINCT account FROM gmail_aliases').all()
        .map(r => String(r.account || '').toLowerCase())
        .filter(a => {
          const b = a.split('@')[0].replace(/\./g, '');
          return a && !EMAILMUX_DEAD_GMAIL_BASES.has(b) && !TEMPTF_DEAD_GMAIL_BASES.has(`${b}@gmail.com`);
        });
      const nonTgm = new Set(db.prepare('SELECT DISTINCT canonical FROM gmail_pool_sessions').all().map(x => canonicalGmail(x.canonical)));
      const tgmBases = knownAccounts.filter(a => a && !nonTgm.has(canonicalGmail(a)) && !gmailIsInternal(db, a));
      const matchedBase = knownAccounts.find(a => a.split('@')[0].replace(/\./g, '') === rawBase);
      if (matchedBase) {
        const directAddr = `${customLocal}@${dom}`;
        return {
          ok: true,
          address: directAddr,
          canonical: canonicalGmail(directAddr),
          domain: dom,
          provider: nonTgm.has(canonicalGmail(matchedBase)) ? 'pool-session' : 'tempgmails-pool',
          custom_mode: 'direct',
          live: true,
          inbox_url: `/inbox?address=${encodeURIComponent(directAddr)}`,
          note: `Live custom ${dom} address (OTP-ready).`
        };
      }
      const cleanTag = customLocal.replace(/[^a-z0-9._-]/g, '').replace(/^[._-]+|[._-]+$/g, '').slice(0, 24) || 'custom';
      const provenSet = new Set(db.prepare("SELECT DISTINCT canonical FROM messages WHERE canonical IS NOT NULL AND from_email NOT LIKE '%mailer-daemon%'").all().map(r => String(r.canonical || '').toLowerCase()));
      const liveTgmBases = tgmBases.filter(a => provenSet.has(canonicalGmail(a)));
      const pickList = liveTgmBases.length ? liveTgmBases : tgmBases;
      let baseAddr = pickList.length ? pickList[Math.floor(Math.random() * pickList.length)] : null;
      if (!baseAddr) {
        const alloc = await allocatePoolAddress(db, { style: 'pool', domain: dom, exclude, onStored: publishStored });
        baseAddr = alloc.canonical || alloc.address;
      }
      const baseLocal = baseAddr.split('@')[0].replace(/\./g, '');
      const finalAddr = `${baseLocal}+${cleanTag}@${dom}`;
      return {
        ok: true,
        address: finalAddr,
        canonical: canonicalGmail(finalAddr),
        domain: dom,
        provider: 'tempgmails-pool',
        custom_mode: 'plus-on-live-base',
        live: true,
        inbox_url: `/inbox?address=${encodeURIComponent(finalAddr)}`,
        note: `Live custom ${dom} address backed by real pool (OTP-ready).`
      };
    }
    const fast = takePrefetchedPool(dom, exclude);
    if (fast) return fast;
    const formatted = await allocatePoolAddress(db, { style: 'pool', domain: dom, exclude, onStored: publishStored });
    return {
      ok: true,
      address: formatted.address,
      canonical: formatted.canonical,
      style: formatted.style,
      domain: formatted.domain,
      provider: formatted.provider || 'tempgmails-pool',
      live: true,
      dot_variations: formatted.dot_variations,
      inbox_url: `/inbox?address=${encodeURIComponent(formatted.address)}`,
      note: `Live ${dom} pool address (OTP-ready).`
    };
  }

  if (!EXTERNAL_POOL_DOMAINS.includes(dom)) {
    throw Object.assign(new Error(`Unsupported pool domain: ${dom}`), { code: 'unsupported_domain', status: 400 });
  }

  if (customLocal && customLocal !== 'demo') {
    const plusSplit = customLocal.split('+');
    const rawBase = plusSplit[0].replace(/\./g, '');
    const knownExt = db.prepare('SELECT DISTINCT base_account, provider FROM external_pool_sessions WHERE domain = ? ORDER BY RANDOM()').all(dom)
      .filter(r => !isDeadExternalBase(dom, r.base_account));
    const matched = knownExt.find(r => String(r.base_account || '').split('@')[0].replace(/\./g, '') === rawBase);
    if (matched && plusSplit.length > 1 && plusSplit[1]) {
      const directAddr = `${customLocal}@${dom}`;
      if (matched.provider === 'emailmux-pool') {
        try { await activateEmailMuxAddress(directAddr); } catch {}
      }
      saveExternalSession(db, { address: directAddr, provider: matched.provider, domain: dom, baseAccount: matched.base_account });
      return {
        ok: true,
        address: directAddr,
        canonical: matched.base_account,
        domain: dom,
        provider: matched.provider,
        custom_mode: 'direct-plus',
        live: true,
        inbox_url: `/inbox?address=${encodeURIComponent(directAddr)}`,
        note: `Live custom ${dom} address (OTP-ready).`
      };
    }
    const cleanTag = customLocal.replace(/[^a-z0-9._-]/g, '').replace(/^[._-]+|[._-]+$/g, '').slice(0, 24) || 'custom';
    let baseRow = null;
    try {
      const alloc = await allocateExternalPoolAddress(db, { domain: dom, exclude });
      if (alloc && (alloc.base_account || alloc.canonical)) {
        baseRow = { base_account: alloc.base_account || alloc.canonical, provider: alloc.provider };
      }
    } catch {}
    if (!baseRow) {
      baseRow = knownExt[0] || null;
    }
    if (!baseRow) {
      throw Object.assign(new Error(`External pool for ${dom} temporarily unavailable`), { code: 'pool_unavailable', status: 502 });
    }
    const baseLocal = String(baseRow.base_account).split('@')[0];
    const finalAddr = `${baseLocal}+${cleanTag}@${dom}`;
    if (baseRow.provider === 'emailmux-pool') {
      try { await activateEmailMuxAddress(finalAddr); } catch {}
    }
    saveExternalSession(db, { address: finalAddr, provider: baseRow.provider, domain: dom, baseAccount: baseRow.base_account });
    return {
      ok: true,
      address: finalAddr,
      canonical: baseRow.base_account,
      domain: dom,
      provider: baseRow.provider,
      custom_mode: 'plus-on-live-base',
      live: true,
      inbox_url: `/inbox?address=${encodeURIComponent(finalAddr)}`,
      note: `Live custom ${dom} address backed by real pool (OTP-ready).`
    };
  }

  const fastExt = takePrefetchedPool(dom, exclude);
  if (fastExt) return fastExt;
  const out = await allocateExternalPoolAddress(db, { domain: dom, exclude });
  return {
    ok: true,
    address: out.address,
    canonical: out.canonical || out.base_account,
    domain: out.domain,
    provider: out.provider,
    live: true,
    inbox_url: `/inbox?address=${encodeURIComponent(out.address)}`,
    note: `Live ${dom} pool address (OTP-ready).`
  };
}

// Unified multi-provider allocator for gmail.com, googlemail.com, outlook.com, hotmail.com, icloud.com
const poolNewHandler = async (req, res) => {
  const body = req.body || {};
  const domain = String(body.domain || req.query.domain || 'gmail.com').trim().toLowerCase();
  const exclude = String(body.exclude || req.query.exclude || '');
  const custom = String(body.custom || req.query.custom || '').trim().toLowerCase();
  try {
    if (!['gmail.com', 'googlemail.com', ...EXTERNAL_POOL_DOMAINS].includes(domain)) {
      return res.status(400).json({ ok: false, error: 'unsupported_domain', supported: ['gmail.com', 'googlemail.com', ...EXTERNAL_POOL_DOMAINS] });
    }
    const result = await resolveOrAllocatePoolAddress({ domain, custom, exclude });
    return res.json(result);
  } catch (err) {
    return res.status(err.status || 502).json({ ok: false, error: err.code || 'pool_unavailable', message: err.message });
  }
};
apiRouter.all('/pool/new', poolNewHandler);
apiRouter.all('/outlook/new', (req, res) => { req.query.domain = 'outlook.com'; return poolNewHandler(req, res); });
apiRouter.all('/hotmail/new', (req, res) => { req.query.domain = 'hotmail.com'; return poolNewHandler(req, res); });
apiRouter.all('/icloud/new', (req, res) => { req.query.domain = 'icloud.com'; return poolNewHandler(req, res); });
apiRouter.get('/pool/status', (req, res) => {
  res.json({ ok: true, gmail: gmailStatus(db), external: externalPoolStatus(db) });
});

// GET /api/v1/gmail/dots?address=someone@gmail.com&limit=32
apiRouter.get('/gmail/dots', (req, res) => {
  const address = normalizeEmail(req.query.address || req.query.email || '');
  if (!address || !isGmailAddress(address)) {
    return res.status(400).json({ ok: false, error: 'invalid_address', message: 'Gunakan ?address=someone@gmail.com' });
  }
  const limit = Math.min(64, Math.max(1, parseInt(req.query.limit || '24', 10) || 24));
  return res.json({
    ok: true,
    address,
    canonical: canonicalGmail(address),
    variations: generateDotAliases(address, limit)
  });
});

// GET /api/v1/gmail/aliases
apiRouter.get('/gmail/aliases', (req, res) => {
  res.json({ ok: true, aliases: gmailListAliases(db, req.query.account || null) });
});

// GET /api/v1/gmail/sync  (or POST) -> force an IMAP / pool pull now
const gmailSyncHandler = async (req, res) => {
  const address = req.query.address || (req.body && req.body.address);
  try {
    if (address && isGmailAddress(address)) {
      const out = await syncGmailMailbox(db, dataDir, address, { limit: Math.min(100, Number(req.query.limit) || 30), onStored: publishStored });
      return res.json({ ok: true, account: address, ...out });
    }
    const results = await gmailSyncAll(db, dataDir, { limit: 30, onStored: publishStored });
    return res.json({ ok: true, results });
  } catch (err) {
    return res.status(400).json({ ok: false, error: err.code || 'sync_failed', message: err.message });
  }
};
apiRouter.get('/gmail/sync', gmailSyncHandler);
apiRouter.post('/gmail/sync', gmailSyncHandler);

// GET /api/v1/gmail/inbox?address=base+tag@gmail.com&category=primary&limit=25
apiRouter.get('/gmail/inbox', async (req, res) => {
  const address = normalizeEmail(req.query.address || req.query.mailbox || '');
  if (!address || !isGmailAddress(address)) {
    return res.status(400).json({ ok: false, error: 'invalid_address', message: 'Gunakan ?address=someone@gmail.com' });
  }
  const connected = gmailHasAccount(db, address);
  const poolSess = !connected ? findPoolSession(db, address) : null;
  const provider = connected ? 'gmail-imap' : (poolSess ? poolSess.provider : 'tempgmails-pool');
  let sync = null;
  if (String(req.query.sync || '1') !== '0') {
    try {
      sync = await syncGmailMailbox(db, dataDir, address, { limit: 30, onStored: publishStored });
    } catch (e) {
      sync = { error: e.message };
    }
  }
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '30', 10)));
  const categoryFilter = String(req.query.category || '').toLowerCase();
  const mbWhere = mailboxWhereClause(address);
  const rows = db.prepare(`SELECT id, from_email, from_name, subject, date, seen, text, html, attachments_json, otp, created_at FROM messages WHERE ${mbWhere.sql} ORDER BY created_at DESC LIMIT ?`).all(...mbWhere.params, limit);

  const counts = { all: 0, primary: 0, promotions: 0, social: 0 };
  const mapped = rows.map(r => {
    let n = 0; try { n = (JSON.parse(r.attachments_json || '[]') || []).length; } catch {}
    const meta = extractOtp({ subject: r.subject, text: r.text, html: r.html });
    const category = classifyGmailCategory({ from: r.from_email, subject: r.subject, text: r.text || '' });
    counts.all += 1;
    counts[category] = (counts[category] || 0) + 1;
    return {
      id: r.id,
      from: gmailMaskSender(db, r.from_email),
      from_name: r.from_name,
      subject: r.subject,
      date: r.date,
      seen: Boolean(r.seen),
      attachments: n,
      otp: r.otp || meta.otp || null,
      otp_meta: meta,
      category,
      preview: String(r.text || '').replace(/\s+/g, ' ').trim().slice(0, 140),
    };
  });
  const filtered = (categoryFilter && ['primary', 'promotions', 'social'].includes(categoryFilter))
    ? mapped.filter(m => m.category === categoryFilter)
    : mapped;

  res.json({
    ok: true,
    provider,
    address,
    canonical: canonicalGmail(address),
    count: filtered.length,
    categories: counts,
    dot_variations: (poolSess && poolSess.provider === 'gtempmail-pool') ? [`${poolSess.local_plus_tag}@gmail.com`, `${poolSess.local_plus_tag}@googlemail.com`] : generateDotAliases(address, 16),
    sync,
    messages: filtered,
  });
});

// POST /api/v1/gmail/send  { from?, to, subject, text?, html?, from_name? }
apiRouter.post('/gmail/send', async (req, res) => {
  const { from, to, subject, text, html, from_name, reply_to } = req.body || {};
  if (!to || !String(to).includes('@')) return res.status(400).json({ ok: false, error: 'invalid_recipient' });
  try {
    const out = await sendFromGmail(db, dataDir, { from: from || null, to, subject: subject || '(no subject)', text: text || '', html: html || '', fromName: from_name || null, replyTo: reply_to || 'noreply@neverla.web.id', allowRelayFallback: true });
    return res.json({ ok: true, delivered: (out.accepted || []).length > 0, ...out, from: gmailMaskSender(db, out.from) });
  } catch (err) {
    return res.status(400).json({ ok: false, delivered: false, error: err.code || 'gmail_smtp_error', message: err.message });
  }
});

// GET /api/v1/relay-status — is real outbound wired up?
apiRouter.get('/relay-status', async (req, res) => {
  const info = relayInfo();
  if (!info.configured) return res.json({ ok: true, ...info, verified: false, note: 'relay not configured' });
  try {
    await verifyRelay();
    return res.json({ ok: true, ...info, verified: true });
  } catch (err) {
    return res.status(502).json({ ok: false, ...info, verified: false, error: err.message });
  }
});

// POST /api/v1/send — generic real outbound mail (arbitrary recipient)
apiRouter.post('/send', async (req, res) => {
  const { to, subject, text, html, from_name, reply_to, store } = req.body || {};
  if (!to || typeof to !== 'string' || !to.includes('@')) {
    return res.status(400).json({ ok: false, error: 'invalid_recipient' });
  }
  const toNorm = normalizeEmail(to);
  const toDom = (toNorm.split('@')[1] || '').toLowerCase();
  if (toDom.endsWith('.cv') && LOCAL_HOSTED_DOMAINS.has(toDom)) {
    try {
      const info = await sendViaLocalSmtp({ from: `noreply@${toDom}`, to: toNorm, subject: subject || '(no subject)', text: text || '', html: html || '', fromName: from_name || null });
      return res.json({ ok: true, delivered: (info.accepted || []).length > 0, transport: 'local-smtp-mx', message_id: info.messageId, accepted: info.accepted, rejected: info.rejected, from: `noreply@${toDom}` });
    } catch (err) {
      return res.status(502).json({ ok: false, delivered: false, error: err.code || 'smtp_error', message: err.message });
    }
  }
  // Relay first; fall back to connected Gmail account (App Password SMTP) so /send works without a relay secret.
  if (!relayConfigured()) {
    const accts = gmailListAccounts(db).filter(a => a.status === 'active');
    if (!accts.length) {
      return res.status(503).json({ ok: false, delivered: false, error: 'relay_not_configured', relay: relayInfo(), gmail_connected: 0 });
    }
    try {
      const gOut = await sendFromGmail(db, dataDir, { from: accts[0].address, to, subject: subject || '(no subject)', text: text || '', html: html || '', fromName: from_name || null, replyTo: reply_to || 'noreply@neverla.web.id', allowRelayFallback: false });
      if (String(store) === '1') saveEmail({ to, from: gmailMaskSender(db, gOut.from), fromName: from_name || '', subject: subject || '(no subject)', text: text || '', html: html || '' });
      return res.json({ ok: true, delivered: (gOut.accepted || []).length > 0, transport: 'gmail-relay', message_id: gOut.message_id, accepted: gOut.accepted, rejected: gOut.rejected, response: gOut.response, from: gmailMaskSender(db, gOut.from) });
    } catch (err) {
      return res.status(502).json({ ok: false, delivered: false, error: err.code || 'gmail_smtp_error', message: err.message });
    }
  }
  try {
    const info = await sendMail({ to, subject, text, html, fromName: from_name, replyTo: reply_to });
    if (String(store) === '1') saveEmail({ to, from: relayInfo().from, fromName: from_name || '', subject: subject || '(no subject)', text: text || '', html: html || '' });
    return res.json({ ok: true, delivered: info.accepted.length > 0, transport: 'relay', message_id: info.messageId, accepted: info.accepted, rejected: info.rejected });
  } catch (err) {
    return res.status(502).json({ ok: false, delivered: false, error: err.code || 'smtp_error', message: err.message });
  }
});

// POST /api/v1/simulate-email or /api/v1/send-test
apiRouter.post(['/simulate-email', '/send-test'], (req, res) => {
  const { to, from, from_name, subject, text, html, attachments } = req.body;
  if (!to) {
    return res.status(400).json({ error: 'invalid_address', message: 'Field "to" is required' });
  }

  const result = saveEmail({
    to,
    from: from || 'noreply@verify.service.com',
    fromName: from_name || 'Verification Service',
    subject: subject || 'Your single-use confirmation code: ' + Math.floor(100000 + Math.random() * 900000),
    text: text || `Hello,\n\nYour confirmation code is: ${Math.floor(100000 + Math.random() * 900000)}\n\nThis code expires in 10 minutes.\n\nThanks,\nVerification Team`,
    html: html || `<div style="font-family:sans-serif;padding:20px;border:1px solid #e2e8f0;border-radius:8px;">
      <h2>Confirm your email</h2>
      <p>Your one-time code is:</p>
      <div style="font-size:24px;font-weight:bold;letter-spacing:4px;color:#2563eb;margin:16px 0;">${Math.floor(100000 + Math.random() * 900000)}</div>
      <p style="color:#64748b;font-size:14px;">If you did not request this, please ignore this email.</p>
    </div>`,
    attachments: attachments || []
  });

  res.json({ ok: true, message: 'Email saved and delivered to mailbox', ...result });
});

// POST /api/v1/inbound (Generic webhook for Cloudflare Email Routing / Sendgrid / Mailgun)
apiRouter.post('/inbound', (req, res) => {
  const body = req.body;
  const to = body.to || body.recipient;
  const from = body.from || body.sender;
  const subject = body.subject || '(No Subject)';
  const text = body.text || body['body-plain'];
  const html = body.html || body['body-html'];

  if (!to) {
    return res.status(400).json({ error: 'missing_recipient' });
  }

  const result = saveEmail({ to, from, subject, text, html });
  res.json({ ok: true, id: result.id });
});

// POST /api/v1/auth (Graceful mock for auth modal actions)
apiRouter.post('/auth', (req, res) => {
  const { action } = req.body;
  if (action === 'signout') {
    return res.json({ ok: true });
  }
  if (action === 'signin' || action === 'signup') {
    return res.json({
      ok: true,
      user: { email: req.body.email || 'user@example.com' },
      redirect: req.body.next || '/inbox'
    });
  }
  res.json({ ok: true });
});

// POST /api/v1/account (Graceful handler for star, history, etc.)
apiRouter.post('/account', (req, res) => {
  res.json({ ok: true, items: [] });
});

app.post('/mcp', (req, res) => {
  const { jsonrpc, id, method, params } = req.body;
  if (jsonrpc !== '2.0') {
    return res.status(400).json({ jsonrpc: '2.0', id: id || null, error: { code: -32600, message: 'Invalid Request' } });
  }

  if (method === 'initialize') {
    return res.json({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'neverlamail-mcp', version: '1.0.0' }
      }
    });
  }

  if (method === 'tools/list') {
    return res.json({
      jsonrpc: '2.0',
      id,
      result: {
        tools: [
          {
            name: 'create_inbox',
            description: 'Generate a random or specified disposable email address',
            inputSchema: {
              type: 'object',
              properties: {
                user: { type: 'string', description: 'Desired username/prefix' },
                domain: { type: 'string', description: 'Domain name' }
              }
            }
          },
          {
            name: 'list_domains',
            description: 'List public domains available for disposable email',
            inputSchema: { type: 'object', properties: {} }
          },
          {
            name: 'list_messages',
            description: 'List messages in a disposable mailbox',
            inputSchema: {
              type: 'object',
              properties: {
                address: { type: 'string', description: 'Full email address' },
                limit: { type: 'integer', description: 'Max messages to return' }
              },
              required: ['address']
            }
          },
          {
            name: 'read_message',
            description: 'Read the full content of an email message',
            inputSchema: {
              type: 'object',
              properties: {
                id: { type: 'string', description: 'Message ID' },
                address: { type: 'string', description: 'Mailbox address' }
              },
              required: ['id']
            }
          },
          {
            name: 'delete_message',
            description: 'Delete a message from a mailbox',
            inputSchema: {
              type: 'object',
              properties: {
                id: { type: 'string', description: 'Message ID' }
              },
              required: ['id']
            }
          },
          {
            name: 'wait_for_message',
            description: 'Poll until a new message arrives at the specified mailbox address',
            inputSchema: {
              type: 'object',
              properties: {
                address: { type: 'string', description: 'Mailbox email address' },
                timeout_seconds: { type: 'integer', description: 'Max wait time in seconds (default 30)' }
              },
              required: ['address']
            }
          }
        ]
      }
    });
  }

  if (method === 'tools/call') {
    const toolName = params?.name;
    const args = params?.arguments || {};

    if (toolName === 'list_domains') {
      return res.json({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ domains: PUBLIC_DOMAINS }) }]
        }
      });
    }

    if (toolName === 'create_inbox') {
      const user = args.user || Math.random().toString(36).substring(2, 10);
      const domain = args.domain || PUBLIC_DOMAINS[0];
      const address = `${user}@${domain}`.toLowerCase();
      const alias = getAliasForAddress(address);
      return res.json({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ address, alias, domain, user }) }]
        }
      });
    }

    if (toolName === 'list_messages') {
      const address = normalizeEmail(args.address || '');
      const rows = db.prepare('SELECT id, from_email, from_name, subject, date, seen FROM messages WHERE address = ? ORDER BY created_at DESC LIMIT ?').all(address, args.limit || 50);
      return res.json({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ address, messages: rows }) }]
        }
      });
    }

    if (toolName === 'read_message') {
      const msgId = args.id;
      const row = stmtGetMsg.get(msgId);
      if (!row) {
        return res.json({
          jsonrpc: '2.0',
          id,
          result: { isError: true, content: [{ type: 'text', text: 'Message not found or expired' }] }
        });
      }
      stmtMarkSeen.run(msgId);
      return res.json({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{
            type: 'text',
            text: JSON.stringify({
              id: row.id,
              from: row.from_email,
              from_name: row.from_name,
              to: row.to_email,
              subject: row.subject,
              date: row.date,
              text: row.text,
              html: row.html
            })
          }]
        }
      });
    }

    if (toolName === 'delete_message') {
      stmtDeleteMsg.run(args.id);
      stmtDeleteAtts.run(args.id);
      return res.json({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, deleted: args.id }) }] }
      });
    }

    if (toolName === 'wait_for_message') {
      const address = normalizeEmail(args.address || '');
      const timeoutSec = Math.min(60, Math.max(2, args.timeout_seconds || 15));
      const startCheck = Math.floor(Date.now() / 1000);

      let elapsed = 0;
      const interval = setInterval(() => {
        const found = db.prepare('SELECT id, from_email, from_name, subject, date, text FROM messages WHERE address = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1').get(address, startCheck);
        elapsed += 2;
        if (found) {
          clearInterval(interval);
          return res.json({
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: JSON.stringify({ status: 'received', message: found }) }] }
          });
        }
        if (elapsed >= timeoutSec) {
          clearInterval(interval);
          return res.json({
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: JSON.stringify({ status: 'timeout', message: null }) }] }
          });
        }
      }, 2000);
      return;
    }

    return res.status(404).json({ jsonrpc: '2.0', id, error: { code: -32601, message: `Tool ${toolName} not found` } });
  }

  res.status(404).json({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
});

// ── TempGmails.com Compatible Backend & Workflow Router (/api/mail/*) ─────────
const mailCompatRouter = express.Router();

mailCompatRouter.get('/random', async (req, res) => {
  const domain = String(req.query.domain || 'gmail.com').toLowerCase() === 'googlemail.com' ? 'googlemail.com' : 'gmail.com';
  const exclude = String(req.query.exclude || '');
  const style = String(req.query.style || 'pool').toLowerCase();
  const isAdmin = req.get('x-ingest-secret') === INGEST_SECRET;
  const activeAccounts = gmailListAccounts(db).filter(a => a.status === 'active');

  if (isAdmin && req.query.account && activeAccounts.length && style !== 'pool') {
    try {
      const out = gmailMintAlias(db, dataDir, req.query.account, { style, domain });
      const mbWhere = mailboxWhereClause(out.address);
      const rows = db.prepare(`SELECT id, from_email, from_name, subject, date, text, html, otp, created_at FROM messages WHERE ${mbWhere.sql} ORDER BY created_at DESC LIMIT 25`).all(...mbWhere.params);
      const msgs = rows.map(r => ({
        id: r.id,
        sender: r.from_name ? `${r.from_name} <${gmailMaskSender(db, r.from_email)}>` : gmailMaskSender(db, r.from_email),
        subject: r.subject,
        body_plain: r.text || '',
        body_html: r.html || '',
        otp: r.otp || extractOtp({ subject: r.subject, text: r.text, html: r.html }).otp || null,
        category: classifyGmailCategory({ from: r.from_email, subject: r.subject, text: r.text || '' }),
        received_at: r.date
      }));
      return res.json({
        ok: true,
        account: {
          email: out.address,
          canonical: canonicalGmail(out.address),
          provider: 'gmail-imap',
          created_at: new Date().toISOString()
        },
        messageCount: msgs.length,
        dot_variations: generateDotAliases(out.address, 24),
        messages: msgs
      });
    } catch {}
  }

  try {
    const formatted = await allocatePoolAddress(db, { style, domain, exclude, onStored: publishStored });
    const mbWhere = mailboxWhereClause(formatted.address);
    const rows = db.prepare(`SELECT id, from_email, from_name, subject, date, text, html, otp FROM messages WHERE ${mbWhere.sql} ORDER BY created_at DESC LIMIT 25`).all(...mbWhere.params);
    const msgs = rows.map(r => ({
      id: r.id,
      sender: r.from_name ? `${r.from_name} <${gmailMaskSender(db, r.from_email)}>` : gmailMaskSender(db, r.from_email),
      subject: r.subject,
      body_plain: r.text || '',
      body_html: r.html || '',
      otp: r.otp || extractOtp({ subject: r.subject, text: r.text, html: r.html }).otp || null,
      category: classifyGmailCategory({ from: r.from_email, subject: r.subject, text: r.text || '' }),
      received_at: r.date
    }));
    return res.json({
      ok: true,
      account: {
        email: formatted.address,
        canonical: formatted.canonical,
        provider: formatted.provider || 'tempgmails-pool',
        created_at: new Date().toISOString()
      },
      messageCount: msgs.length,
      dot_variations: formatted.dot_variations,
      messages: msgs
    });
  } catch (err) {
    return res.status(502).json({ ok: false, error: err.code || 'pool_error', message: err.message });
  }
});

mailCompatRouter.get('/dots/:email', (req, res) => {
  const email = normalizeEmail(req.params.email || '');
  if (!isGmailAddress(email)) return res.status(400).json({ ok: false, error: 'invalid_gmail_address' });
  const limit = Math.min(64, Math.max(1, parseInt(req.query.limit || '24', 10) || 24));
  res.json({ ok: true, email, canonical: canonicalGmail(email), variations: generateDotAliases(email, limit) });
});

mailCompatRouter.get('/stream/:email', (req, res, next) => {
  req.url = '/stream/' + encodeURIComponent(normalizeEmail(req.params.email || ''));
  return apiRouter(req, res, next);
});

mailCompatRouter.get('/message/:id', (req, res) => {
  const row = stmtGetMsg.get(req.params.id);
  if (!row) return res.status(404).json({ ok: false, error: 'not_found' });
  stmtMarkSeen.run(row.id);
  const meta = extractOtp({ subject: row.subject, text: row.text, html: row.html });
  res.json({
    ok: true,
    id: row.id,
    sender: row.from_name ? `${row.from_name} <${gmailMaskSender(db, row.from_email)}>` : gmailMaskSender(db, row.from_email),
    from: gmailMaskSender(db, row.from_email),
    to: row.to_email,
    subject: row.subject,
    body_plain: row.text || '',
    body_html: row.html || '',
    otp: row.otp || meta.otp || null,
    otp_meta: meta,
    category: classifyGmailCategory({ from: row.from_email, subject: row.subject, text: row.text || '' }),
    received_at: row.date
  });
});

mailCompatRouter.get('/:email', async (req, res) => {
  const email = normalizeEmail(req.params.email || '');
  if (!email.includes('@')) return res.status(400).json({ ok: false, error: 'invalid_email' });
  if (isGmailAddress(email)) {
    if (gmailHasAccount(db, email) || String(req.query.sync || '1') !== '0') {
      try { await syncGmailMailbox(db, dataDir, email, { limit: 30, sinceDays: 7, onStored: publishStored }); } catch {}
    }
  }
  const mbWhere = mailboxWhereClause(email);
  const rows = db.prepare(`SELECT id, from_email, from_name, subject, date, text, html, otp FROM messages WHERE ${mbWhere.sql} ORDER BY created_at DESC LIMIT 50`).all(...mbWhere.params);
  const counts = { all: 0, primary: 0, promotions: 0, social: 0 };
  const mapped = rows.map(r => {
    const meta = extractOtp({ subject: r.subject, text: r.text, html: r.html });
    const category = classifyGmailCategory({ from: r.from_email, subject: r.subject, text: r.text || '' });
    counts.all++;
    counts[category] = (counts[category] || 0) + 1;
    return {
      id: r.id,
      sender: r.from_name ? `${r.from_name} <${gmailMaskSender(db, r.from_email)}>` : gmailMaskSender(db, r.from_email),
      from: r.from_email,
      subject: r.subject,
      body_plain: r.text || '',
      body_html: r.html || '',
      otp: r.otp || meta.otp || null,
      otp_meta: meta,
      category,
      received_at: r.date
    };
  });
  const catFilter = String(req.query.category || '').toLowerCase();
  const filtered = (catFilter && ['primary', 'promotions', 'social'].includes(catFilter))
    ? mapped.filter(m => m.category === catFilter)
    : mapped;

  res.json({
    ok: true,
    account: {
      email,
      canonical: isGmailAddress(email) ? canonicalGmail(email) : email,
      provider: isGmailAddress(email) ? (gmailHasAccount(db, email) ? 'gmail-imap' : 'tempgmails-pool') : 'neverla-mx'
    },
    messageCount: filtered.length,
    categories: counts,
    dot_variations: isGmailAddress(email) ? generateDotAliases(email, 16) : [],
    messages: filtered
  });
});

// Mount API router across multiple prefixes
attachRealtime(app, apiRouter, { db, saveEmail });
app.use('/api/mail', mailCompatRouter);
// PATHSTYLE_COMPAT — /mailbox/<addr>, /otp/<addr>, /inbox/<addr> -> ?address=<addr>
const PATHSTYLE_RE = /^\/(?:api\/v1|v1|gm-api\/v1)\/(mailbox|inbox|otp)\/([^?#]+)(\?.*)?$/i;
app.use((req, _res, next) => {
  const src = req.originalUrl || req.url || '';
  const m = PATHSTYLE_RE.exec(src);
  if (!m) return next();
  const key = m[1].toLowerCase() === 'inbox' ? 'mailbox' : m[1].toLowerCase();
  let addr = m[2];
  // do not swallow real subroutes: /otp/roundtrip is its own endpoint
  const cleanPath = src.split('?')[0].toLowerCase().replace(/\/+$/, '');
  if (cleanPath.endsWith('/otp/roundtrip') || cleanPath.endsWith('/otp/send')) return next();
  try { addr = decodeURIComponent(addr); } catch (_) {}
  addr = addr.replace(/\/+$/, '');
  const query = {};
  const extra = (m[3] || '').replace(/^\?/, '');
  if (extra) {
    for (const part of extra.split('&')) {
      if (!part) continue;
      const [k, v = ''] = part.split('=');
      query[decodeURIComponent(k)] = decodeURIComponent(v);
    }
  }
  query.address = addr;
  const qs = new URLSearchParams(query).toString();
  req.url = '/api/v1/' + key + '?' + qs;
  try {
    Object.defineProperty(req, 'query', { value: query, writable: true, configurable: true, enumerable: true });
  } catch (e) { console.error('[pathstyle] defineProperty failed', e.message); }
  next();
});

app.use('/api/v1', apiRouter);
app.use('/v1', apiRouter);
app.use('/gm-api/v1', apiRouter);

// Serve static assets
app.use(express.static(path.join(__dirname, 'public')));

// 404 handler for API
app.use('/api', (req, res) => {
  res.status(404).json({ error: 'not_found', message: 'Endpoint not found' });
});

// Fallback to index
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Start HTTP Server
const server = app.listen(HTTP_PORT, HOST, () => {
  console.log(`[Neverla Mail HTTP] Server running on http://${HOST}:${HTTP_PORT}`);
});

// ── Embedded SMTP Server (Receives Real Mail on SMTP_PORT) ──────────────────
try {
  const smtp = new SMTPServer({
    secure: false,
    disabledCommands: ['AUTH'],
    size: 5 * 1024 * 1024, // 5 MB limit (exact Neverla Mail specification)
    onData(stream, session, callback) {
      simpleParser(stream, (err, parsed) => {
        if (err) {
          console.error('[SMTP] Parser error:', err);
          return callback(err);
        }

        const recipients = session.envelope.rcptTo.map(r => r.address);
        for (const rcpt of recipients) {
          try {
            saveEmail({
              to: rcpt,
              from: session.envelope.mailFrom.address || parsed.from?.text || 'unknown@domain.com',
              fromName: parsed.from?.value?.[0]?.name || null,
              subject: parsed.subject,
              text: parsed.text,
              html: parsed.html,
              attachments: parsed.attachments?.map(a => ({
                filename: a.filename,
                contentType: a.contentType,
                content: a.content
              })) || []
            });
            console.log(`[SMTP] Inbound email received for ${rcpt}: "${parsed.subject}"`);
          } catch (e) {
            console.error('[SMTP] Error saving email:', e);
          }
        }
        callback();
      });
    }
  });

  smtp.listen(SMTP_PORT, HOST, () => {
    console.log(`[Neverla Mail SMTP] Inbound mail server listening on port ${SMTP_PORT}`);
  });

  smtp.on('error', err => {
    console.warn(`[Neverla Mail SMTP] Notice: ${err.message} (Run with proper privileges if port < 1024)`);
  });
} catch (err) {
  console.warn('[Neverla Mail SMTP] Notice: Embedded SMTP server skipped:', err.message);
}

// ── Real-time SSE Watcher (syncs open SSE Gmail & upstream streams every 5s) ─
let sseWatchBusy = false;
setInterval(async () => {
  if (sseWatchBusy) return;
  const openAddrs = activeStreamAddresses();
  if (!openAddrs.length) return;
  sseWatchBusy = true;
  try {
    const seenKeys = new Set();
    for (const addr of openAddrs) {
      if (isGmailAddress(addr)) {
        const sess = findPoolSession(db, addr);
        const key = sess ? `${sess.provider}:${sess.canonical_tag || sess.local_plus_tag}` : canonicalGmail(addr);
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        try { await syncGmailMailbox(db, dataDir, addr, { limit: 15, sinceDays: 1, onStored: publishStored }); } catch {}
      } else {
        const domPart = addr.split('@')[1] || '';
        if (GRABMAIL_OFFICIAL_DOMAINS.includes(domPart) || GUERRILLA_DOMAINS.includes(domPart) || MAILTM_DOMAINS.includes(domPart) || VERZ_DOMAINS.includes(domPart) || EXTERNAL_POOL_DOMAINS.includes(domPart) || TEMPMAILPLUS_DOMAINS.includes(domPart)) {
          if (seenKeys.has(addr)) continue;
          seenKeys.add(addr);
          try { await syncUpstreamProviderMailbox(addr); } catch {}
        }
      }
    }
  } finally {
    sseWatchBusy = false;
  }
}, 5000).unref?.();

// ── Gmail IMAP background ticker (keeps connected inboxes warm) ──────────
const GMAIL_TICK_MS = Number(process.env.GMAIL_TICK_MS || 20000);
let gmailTickBusy = false;
setInterval(async () => {
  if (gmailTickBusy) return;
  if (!gmailListAccounts(db).some(a => a.status === 'active')) return;
  gmailTickBusy = true;
  try {
    const res = await Promise.race([
      gmailSyncAll(db, dataDir, { limit: 20, sinceDays: 2, onStored: publishStored }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('gmailSyncAll timeout')), 25000))
    ]);
    const stored = res.reduce((n, r) => n + (Array.isArray(r.stored) ? r.stored.length : 0), 0);
    if (stored) console.log(`[gmail] ticker stored ${stored} new message(s)`);
  } catch (e) {
    console.error('[gmail] ticker error:', e.message);
  } finally {
    gmailTickBusy = false;
  }
}, GMAIL_TICK_MS).unref?.();
