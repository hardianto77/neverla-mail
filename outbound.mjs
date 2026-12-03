// outbound.mjs — real SMTP delivery for Neverla Mail (relay + DKIM signing)
import fs from 'fs';
import nodemailer from 'nodemailer';

const cfg = {
  host: (process.env.SMTP_RELAY_HOST || '').trim(),
  port: Number(process.env.SMTP_RELAY_PORT || 587),
  secure: String(process.env.SMTP_RELAY_SECURE || 'false').trim().toLowerCase() === 'true',
  user: (process.env.SMTP_RELAY_USER || '').trim(),
  pass: (process.env.SMTP_RELAY_PASS || '').trim(),
  from: (process.env.SMTP_FROM || 'no-reply@neverla.web.id').trim(),
  dkimDomain: (process.env.DKIM_DOMAIN || '').trim(),
  dkimSelector: (process.env.DKIM_SELECTOR || '').trim(),
  dkimPath: (process.env.DKIM_KEY_PATH || '').trim(),
  // OUTBOUND_MODE: 'relay' (SMTP creds required) | 'direct' (MX delivery, port 25) | 'auto'
  mode: (process.env.OUTBOUND_MODE || 'auto').trim().toLowerCase(),
  helo: (process.env.OUTBOUND_HELO || '').trim()
};

const relayOk = () => Boolean(cfg.host && cfg.user && cfg.pass);
const dkimOk = () => Boolean(cfg.dkimDomain && cfg.dkimSelector && fs.existsSync(cfg.dkimPath));
// direct delivery needs a matching DKIM key + a HELO name inside the signing domain
const directOk = () => cfg.mode === 'direct' && dkimOk();
const useDirect = () => !relayOk() && directOk();

function splitFrom(raw) {
  // accepts 'no-reply@d.tld' or 'Display Name <no-reply@d.tld>'
  const m = String(raw || '').match(/^\s*(?:"?([^"<]*)"?\s*)?<([^>]+)>\s*$/);
  if (m) return { name: (m[1] || '').trim(), address: m[2].trim() };
  return { name: '', address: String(raw || '').trim() };
}

export function relayInfo() {
  const kind = relayOk() ? 'relay' : (directOk() ? 'direct' : null);
  return {
    configured: Boolean(kind),
    transport: kind,
    mode: cfg.mode,
    helo: cfg.helo || cfg.dkimDomain || null,
    host: cfg.host || null,
    port: cfg.port,
    secure: cfg.secure,
    from: splitFrom(cfg.from).address,
    from_name: splitFrom(cfg.from).name || null,
    dkim: dkimOk()
  };
}

export function relayConfigured() {
  return relayInfo().configured;
}

let _tx = null;
function dkimOptions() {
  if (!dkimOk()) return undefined;
  return {
    domainName: cfg.dkimDomain,
    keySelector: cfg.dkimSelector,
    privateKey: fs.readFileSync(cfg.dkimPath, 'utf8')
  };
}

function transport() {
  if (_tx) return _tx;
  if (relayOk()) {
    const opts = {
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      requireTLS: !cfg.secure,
      auth: { user: cfg.user, pass: cfg.pass },
      pool: true,
      maxConnections: 2,
      maxMessages: 50,
      connectionTimeout: 12000,
      greetingTimeout: 12000,
      socketTimeout: 25000
    };
    if (dkimOk()) opts.dkim = dkimOptions();
    _tx = nodemailer.createTransport(opts);
    return _tx;
  }
  if (directOk()) {
    // Direct-to-MX: resolves the recipient domain's MX and dials port 25 itself.
    // Requires SPF authorising this host (ip4 in the TXT record) + DKIM alignment.
    _tx = nodemailer.createTransport({
      direct: true,
      name: cfg.helo || cfg.dkimDomain,
      port: 25,
      dkim: dkimOptions(),
      connectionTimeout: 20000,
      greetingTimeout: 20000,
      socketTimeout: 60000,
      tls: { rejectUnauthorized: false }
    });
    return _tx;
  }
  return null;
}

export function verifyRelay() {
  const tx = transport();
  if (!tx) return Promise.reject(Object.assign(new Error('relay_not_configured'), { code: 'RELAY_NOT_CONFIGURED' }));
  if (useDirect()) return Promise.resolve({ direct: true, helo: cfg.helo || cfg.dkimDomain });
  return tx.verify();
}

export async function sendMail({ to, subject, text, html, from, fromName, replyTo, headers }) {
  if (!transport()) {
    const err = new Error('relay_not_configured');
    err.code = 'RELAY_NOT_CONFIGURED';
    throw err;
  }
  const base = splitFrom(cfg.from);
  const fromAddr = (from || base.address).trim();
  const label = (fromName || base.name || '').replace(/"/g, '').trim();
  const info = await transport().sendMail({
    envelope: { from: fromAddr, to: Array.isArray(to) ? to.join(', ') : to },
    from: label ? `"${label}" <${fromAddr}>` : fromAddr,
    to,
    subject: subject || '(no subject)',
    text: text || undefined,
    html: html || undefined,
    replyTo: replyTo || undefined,
    headers: headers || undefined
  });
  return {
    messageId: info.messageId,
    accepted: info.accepted || [],
    rejected: info.rejected || [],
    response: info.response || null
  };
}

export function resetTransport() {
  try { if (_tx) _tx.close(); } catch (_) {}
  _tx = null;
}