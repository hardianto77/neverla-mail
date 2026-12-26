// realtime.mjs — OTP extraction, SSE push, and relay-based outbound sending
// for neverla-mail. Attaches to the existing express app + apiRouter.
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';

// ── SSE client registry (with Gmail canonical dot/+/googlemail matching) ────
const clients = new Map(); // address(lowercase) -> Set<res>

function simpleGmailCanon(addr) {
  const s = String(addr || '').trim().toLowerCase();
  const at = s.indexOf('@');
  if (at < 1) return s;
  const dom = s.slice(at + 1);
  if (dom !== 'gmail.com' && dom !== 'googlemail.com') return s;
  const local = s.slice(0, at).split('+')[0].replace(/\./g, '');
  return `${local}@gmail.com`;
}

export function activeStreamAddresses() {
  return Array.from(clients.keys());
}

export function publish(address, payload) {
  const key = String(address || '').trim().toLowerCase();
  if (!key) return 0;
  const canon = simpleGmailCanon(key);
  const targets = new Set();
  const exactSet = clients.get(key);
  if (exactSet) for (const r of exactSet) targets.add(r);
  if (canon !== key || key.endsWith('@gmail.com') || key.endsWith('@googlemail.com')) {
    for (const [subAddr, set] of clients.entries()) {
      if (simpleGmailCanon(subAddr) === canon) {
        for (const r of set) targets.add(r);
      }
    }
  }
  if (targets.size === 0) return 0;
  const frame = `event: message\ndata: ${JSON.stringify(payload)}\n\n`;
  let sent = 0;
  for (const res of targets) {
    try { res.write(frame); sent++; } catch { /* dead socket */ }
  }
  return sent;
}

// ── OTP / token extraction (hyphenated, numeric, alnum, link extraction) ─────
const STRONG_KEYWORDS = [
  'verification code', 'one-time', 'one time', 'passcode', 'pass code',
  'security code', 'auth code', 'login code', 'confirmation code', 'otp code',
  'kode verifikasi', 'kode konfirmasi', 'kode otp', 'kode keamanan',
  'verifikasi', 'konfirmasi', 'otp', '2fa', 'two-factor', 'kode'
];
const WEAK_KEYWORDS = [
  'code', 'verify', 'pin', 'authenticate', 'activation', 'token', 'sign-in', 'signin', 'confirm',
  'sign in', 'log in', 'log-in', 'never share', 'do not share', 'dont share', 'expires in'
];
const NEGATIVE_CONTEXT_RE = /(color:|background:|#[0-9a-f]{3,8}|font-size:|line-height:|border|padding|margin|\d+px\b|rgb\(|rgba\(|\$\s*\d|€\s*\d|£\s*\d|rp\.?\s*\d|%\s*off|discount|coupon|order\s*#|order\s*id|tracking|package|shipment|invoice|receipt|subtotal|total:|zip\b|postal|tel:|phone:|fax:|©|copyright|port\s+\d|width=|height=)/i;

const LINK_RE = /https?:\/\/[^\s"'<>()\]]{16,400}/gi;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PREFIX_HYPHEN_RE = /\b([A-Z]{1,3}-\d{4,8})\b/g;
const SPLIT_NUM_HYPHEN_RE = /\b(\d{3,4}-\d{3,4})\b/g;
const ALNUM_HYPHEN_RE = /\b([A-Z0-9]{3,4}-[A-Z0-9]{3,4})\b/g;
const NUM_RE = /(?<![\d:#.\-$])(\d{4,8})(?![\d:%])/g;
const ALNUM_RE = /\b(?=[A-Z0-9]{5,8}\b)(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{5,8}\b/g;
// A bare 6-digit body with no surrounding prose (e.g. body is only the code)
const ISOLATED_6_RE = /^\s*$/;

function decodeEntities(str) {
  return String(str || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      const c = Number(n);
      return c >= 32 && c <= 126 ? String.fromCharCode(c) : ' ';
    });
}

function isLikelyDateOrYear(tok) {
  if (/^(19|20)\d{2}$/.test(tok)) return true;
  if (/^(19|20)\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/.test(tok)) return true;
  if (/^(0[1-9]|[12]\d|3[01])(0[1-9]|1[0-2])(19|20)\d{2}$/.test(tok)) return true;
  if (/^(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(19|20)\d{2}$/.test(tok)) return true;
  return false;
}

function keywordScore(text, idx, tokenLen) {
  const before = text.slice(Math.max(0, idx - 150), idx).toLowerCase();
  const after = text.slice(idx + tokenLen, Math.min(text.length, idx + tokenLen + 95)).toLowerCase();
  const nearBefore = before.slice(-60);
  let kwScore = 0;

  for (const k of STRONG_KEYWORDS) {
    if (nearBefore.includes(k)) kwScore += 5;
    else if (before.includes(k)) kwScore += 4;
    else if (after.includes(k)) kwScore += 3;
  }
  for (const k of WEAK_KEYWORDS) {
    const re = new RegExp(`\\b${k}\\b`, 'i');
    if (re.test(nearBefore)) kwScore += 3;
    else if (re.test(before)) kwScore += 2;
    else if (re.test(after)) kwScore += 1;
  }

  const window = before + ' ' + after;
  let penalty = 0;
  if (NEGATIVE_CONTEXT_RE.test(window)) penalty += 8;
  return { kwScore, penalty };
}

export function extractOtp({ subject = '', text = '', html = '' } = {}) {
  const subj = String(subject || '');
  const rawPlain = String(text || '');
  const rawHtml = String(html || '');

  const rawLinks = [...new Set([
    ...(rawPlain.match(LINK_RE) || []),
    ...(rawHtml.match(LINK_RE) || [])
  ])];
  const verifyLinks = rawLinks.filter(u => /(verif|confirm|activate|token|auth|reset|signin|login|magic|otp|code)/i.test(u));

  const sanitizeForScan = (s) => decodeEntities(s)
    .replace(LINK_RE, ' ')
    .replace(EMAIL_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const plain = sanitizeForScan(rawPlain);
  const stripped = sanitizeForScan(
    rawHtml
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<head[^>]*>[\s\S]*?<\/head>/gi, ' ')
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  );

  const haystack = [sanitizeForScan(subj), plain, stripped].filter(Boolean).join(' \n ');
  const subjectEnd = sanitizeForScan(subj).length;
  const subjHasOtpKw = /(verification|verify|confirm|activation|auth|security\s*code|login\s*code|one[- ]time|passcode|\botp\b|\bkode\b|\bcode\b|\bpin\b|\b2fa\b)/i.test(subj);

  const candidates = [];
  const seen = new Set();
  const pushCand = (otp, kind, score, pos) => {
    const key = `${kind}:${otp}`;
    if (seen.has(key)) return;
    seen.add(key);
    const subjBoost = pos <= subjectEnd ? 2 : 0;
    candidates.push({ otp, kind, score: score + subjBoost, index: pos });
  };

  for (const m of haystack.matchAll(PREFIX_HYPHEN_RE)) {
    const tok = m[1];
    const pos = m.index ?? 0;
    const { kwScore, penalty } = keywordScore(haystack, pos, tok.length);
    if (kwScore <= 0 && !subjHasOtpKw) continue;
    pushCand(tok, 'hyphenated', kwScore + 4 - penalty, pos);
  }
  for (const m of haystack.matchAll(SPLIT_NUM_HYPHEN_RE)) {
    const tok = m[1];
    const pos = m.index ?? 0;
    if (/^(19|20)\d{2}-\d{3,4}$/.test(tok)) continue;
    const { kwScore, penalty } = keywordScore(haystack, pos, tok.length);
    if (kwScore <= 0 && !subjHasOtpKw) continue;
    pushCand(tok, 'hyphenated', kwScore + 3 - penalty, pos);
  }
  for (const m of haystack.matchAll(ALNUM_HYPHEN_RE)) {
    const tok = m[1];
    const pos = m.index ?? 0;
    if (!/\d/.test(tok) || !/[A-Z]/.test(tok)) continue;
    if (/^(19|20)\d{2}-/.test(tok)) continue;
    const { kwScore, penalty } = keywordScore(haystack, pos, tok.length);
    if (kwScore <= 0) continue;
    pushCand(tok, 'hyphenated', kwScore + 2 - penalty, pos);
  }
  for (const m of haystack.matchAll(NUM_RE)) {
    const tok = m[1];
    const pos = m.index ?? 0;
    if (isLikelyDateOrYear(tok)) continue;
    if (/^0{4,}$/.test(tok)) continue;
    const { kwScore, penalty } = keywordScore(haystack, pos, tok.length);
    if (kwScore <= 0 && !subjHasOtpKw) continue;
    let score = kwScore - penalty;
    if (tok.length === 6) score += 4;
    else if (tok.length === 4 || tok.length === 5 || tok.length === 8) score += 2;
    else score += 1;
    if (kwScore === 0 && subjHasOtpKw) score -= 1;
    if (/^0{3,}/.test(tok)) score -= 3;
    pushCand(tok, 'numeric', score, pos);
  }
  for (const m of haystack.matchAll(ALNUM_RE)) {
    const tok = m[0];
    const pos = m.index ?? 0;
    const { kwScore, penalty } = keywordScore(haystack, pos, tok.length);
    if (kwScore <= 0) continue;
    pushCand(tok, 'alnum', kwScore + 1 - penalty, pos);
  }

  candidates.sort((a, b) => b.score - a.score || a.index - b.index);
  const best = candidates[0] || null;

  return {
    otp: best && best.score > 1 ? best.otp : null,
    kind: best && best.score > 1 ? best.kind : null,
    confidence: best && best.score > 1 ? Number(Math.min(1, Math.max(0.15, best.score / 12)).toFixed(2)) : 0,
    verify_link: verifyLinks[0] || null,
    links: verifyLinks.slice(0, 5),
    candidates: candidates.filter(c => c.score > 0).slice(0, 5).map(c => ({ value: c.otp, kind: c.kind, score: c.score }))
  };
}

// ── Outbound: relay transport with per-message DKIM ─────────────────────────
function relayConfig() {
  return {
    host: process.env.SMTP_RELAY_HOST || '',
    port: Number(process.env.SMTP_RELAY_PORT || 587),
    secure: String(process.env.SMTP_RELAY_SECURE || 'false') === 'true',
    user: process.env.SMTP_RELAY_USER || '',
    pass: process.env.SMTP_RELAY_PASS || '',
    from: process.env.SMTP_FROM || '',
    dkimDomain: process.env.DKIM_DOMAIN || '',
    dkimSelector: process.env.DKIM_SELECTOR || 'mail',
    dkimKeyPath: process.env.DKIM_KEY_PATH || '/opt/neverla-mail/dkim/private.pem'
  };
}

let nm = null;
async function nodemailer() {
  if (!nm) nm = await import('nodemailer');
  return nm.default || nm;
}

export async function sendOutbound({ to, from, subject, text, html, replyTo }) {
  const cfg = relayConfig();
  if (!cfg.host) {
    return { ok: false, error: 'relay_not_configured', detail: 'Set SMTP_RELAY_HOST/PORT/USER/PASS in /opt/neverla-mail/relay.env' };
  }
  const t = await nodemailer();
  const opts = {
    host: cfg.host, port: cfg.port, secure: cfg.secure,
    auth: cfg.user ? { user: cfg.user, pass: cfg.pass } : undefined,
    connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 20000
  };
  const transport = t.createTransport(opts);

  const mail = {
    from: from || cfg.from || cfg.user,
    to,
    subject,
    text,
    html,
    replyTo: replyTo || undefined,
    headers: { 'X-Mailer': 'neverla-mail/1.0' }
  };

  // DKIM signing — only if key material exists on disk
  try {
    const fs = await import('node:fs');
    if (cfg.dkimDomain && existsSync(cfg.dkimKeyPath)) {
      mail.dkim = { domainName: cfg.dkimDomain, keySelector: cfg.dkimSelector, privateKey: fs.readFileSync(cfg.dkimKeyPath, 'utf8') };
    }
  } catch { /* unsigned is still deliverable if relay signs */ }

  try {
    const info = await transport.sendMail(mail);
    return { ok: true, messageId: info.messageId, response: info.response, accepted: info.accepted, rejected: info.rejected };
  } catch (err) {
    return { ok: false, error: 'send_failed', detail: err.message, code: err.code || null };
  } finally {
    try { transport.close(); } catch {}
  }
}

// ── Route wiring ────────────────────────────────────────────────────────────
export function attachRealtime(app, apiRouter, ctx) {
  const { db, saveEmail } = ctx;

  // GET /api/v1/stream/:address — Server-Sent Events, sub-second push
  apiRouter.get(['/stream/:address', '/inbox/:address/stream', '/inbox-stream/:address'], (req, res) => {
    const address = String(req.params.address || '').toLowerCase();
    if (!address.includes('@')) return res.status(400).json({ error: 'invalid_address' });

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write(`event: ready\ndata: ${JSON.stringify({ address, ts: Date.now() })}\n\n`);

    let set = clients.get(address);
    if (!set) { set = new Set(); clients.set(address, set); }
    set.add(res);

    const hb = setInterval(() => { try { res.write(': hb\n\n'); } catch {} }, 25000);
    req.on('close', () => { clearInterval(hb); set.delete(res); if (!set.size) clients.delete(address); });
  });

  // GET /api/v1/latest-otp/:address — newest message parsed for OTP / verify link
  apiRouter.get(['/latest-otp/:address', '/otp/:address', '/inbox/:address/latest-otp'], (req, res) => {
    const address = String(req.params.address || '').toLowerCase();
    try {
      const canon = simpleGmailCanon(address);
      const isGm = address.endsWith('@gmail.com') || address.endsWith('@googlemail.com');
      const row = isGm
        ? db.prepare(
            'SELECT id, address, from_email, from_name, subject, date, text, html FROM messages WHERE lower(address)=? OR lower(canonical)=? ORDER BY created_at DESC LIMIT 1'
          ).get(address, canon)
        : db.prepare(
            'SELECT id, address, from_email, from_name, subject, date, text, html FROM messages WHERE lower(address)=? ORDER BY created_at DESC LIMIT 1'
          ).get(address);
      if (!row) return res.status(404).json({ error: 'no_messages', address });
      const parsed = extractOtp({ subject: row.subject, text: row.text, html: row.html });
      const ageMs = Date.now() - new Date(row.date).getTime();
      res.json({
        address,
        message_id: row.id,
        from: row.from_email,
        subject: row.subject,
        date: row.date,
        age_seconds: Number.isFinite(ageMs) ? Math.round(ageMs / 1000) : null,
        expired: Number.isFinite(ageMs) ? ageMs > 10 * 60 * 1000 : false,
        ...parsed
      });
    } catch (e) {
      res.status(500).json({ error: 'db_error', detail: e.message });
    }
  });

  // POST /api/v1/smtp/send — real outbound delivery through the relay
  apiRouter.post(['/smtp/send', '/send'], async (req, res) => {
    const b = req.body || {};
    const to = b.to || b.address;
    if (!to || !String(to).includes('@')) return res.status(400).json({ error: 'invalid_recipient' });
    const out = await sendOutbound({
      to, from: b.from, subject: b.subject || 'Verification code',
      text: b.text, html: b.html, replyTo: b.reply_to
    });
    res.status(out.ok ? 200 : 502).json(out);
  });

  // POST /api/v1/send-otp-live — generate, store, AND deliver a real OTP
  apiRouter.post('/send-otp-live', async (req, res) => {
    const b = req.body || {};
    const to = b.address || b.to;
    if (!to || !String(to).includes('@')) return res.status(400).json({ error: 'invalid_address' });
    const service = b.service || 'Verification';
    const code = b.code || String(crypto.randomInt(100000, 1000000));
    const subject = `Your ${service} code: ${code}`;
    const text = `Your one-time verification code is ${code}. It expires in 10 minutes.`;

    const stored = saveEmail({
      to, from: `noreply@${(process.env.SMTP_FROM || 'localhost').split('@').pop()}`,
      fromName: service, subject, text, html: `<p>Your one-time code:</p><p style="font-size:28px;letter-spacing:4px"><b>${code}</b></p>`
    });
    publish(to, { id: stored.id, to, from: `noreply@${(process.env.SMTP_FROM || 'localhost').split('@').pop()}`, subject, text, otp: code });

    const out = await sendOutbound({ to, subject, text });
    res.status(out.ok ? 200 : 502).json({ otp: code, stored_message_id: stored.id, delivered: out });
  });

  // GET /api/v1/relay/status — is outbound configured and reachable
  apiRouter.get('/relay/status', async (req, res) => {
    const cfg = relayConfig();
    const tls = cfg.secure || String(process.env.SMTP_RELAY_TLS || 'true') === 'true';
    const info = { configured: Boolean(cfg.host), host: cfg.host || null, port: cfg.port, tls, secure: cfg.secure, from: cfg.from || null, user: cfg.user || null, dkim_domain: cfg.dkimDomain || null };
    if (!cfg.host) {
      const hasFile = existsSync('/opt/neverla-mail/relay.env');
      const hint = hasFile
        ? 'relay.env exists but SMTP_RELAY_HOST is empty — set SMTP_RELAY_HOST/USER/PASS then: systemctl restart neverla-mail'
        : 'Create /opt/neverla-mail/relay.env with SMTP_RELAY_HOST/USER/PASS';
      return res.json({ ...info, reachable: false, hint });
    }
    try {
      const t = await nodemailer();
      const tr = t.createTransport({ host: cfg.host, port: cfg.port, secure: cfg.secure, auth: cfg.user ? { user: cfg.user, pass: cfg.pass } : undefined, connectionTimeout: 8000 });
      await tr.verify();
      tr.close();
      res.json({ ...info, reachable: true, authenticated: Boolean(cfg.user) });
    } catch (e) {
      res.json({ ...info, reachable: false, error: e.message });
    }
  });
}
