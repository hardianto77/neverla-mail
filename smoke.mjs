// Real end-to-end outbound smoke test:
//  1) signs a message with the production DKIM key (stream transport) -> /tmp/signed.eml
//  2) sends the same content through a live SMTP server with AUTH (Ethereal, no signup)
import fs from 'fs';
import nodemailer from 'nodemailer';

const DKIM = {
  domainName: process.env.DKIM_DOMAIN,
  keySelector: process.env.DKIM_SELECTOR,
  privateKey: fs.readFileSync(process.env.DKIM_KEY_PATH, 'utf8')
};

const mail = {
  from: 'Neverla <no-reply@neverla.web.id>',
  to: 'probe@neverla.web.id',
  subject: 'Neverla outbound smoke test',
  text: 'Smoke test: real SMTP transaction + DKIM signature.',
  html: '<p>Smoke test: real SMTP transaction + DKIM signature.</p>'
};

// 1) signed message artifact
const streamer = nodemailer.createTransport({ streamTransport: true, buffer: true, dkim: DKIM });
const s = await streamer.sendMail(mail);
fs.writeFileSync('/tmp/signed.eml', s.message);
console.log('SIGNED_BYTES', s.message.length);

// 2) live SMTP with auth
const acct = await nodemailer.createTestAccount();
const tx = nodemailer.createTransport({
  host: 'smtp.ethereal.email',
  port: 587,
  secure: false,
  auth: { user: acct.user, pass: acct.pass },
  dkim: DKIM
});
const info = await tx.sendMail({ ...mail, to: acct.user });
console.log('SMTP_ACCEPTED', JSON.stringify(info.accepted), 'REJECTED', JSON.stringify(info.rejected));
console.log('MESSAGE_ID', info.messageId);
console.log('RESPONSE', info.response);
console.log('PREVIEW', nodemailer.getTestMessageUrl(info));
await tx.close();
