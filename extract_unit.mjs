// Direct extractOtp unit test — bypasses /simulate-email default-template contamination
import { extractOtp } from '/opt/neverla-mail/realtime.mjs';

const C = '481920';
const cases = [
  ['subject "verification code: C", text with C', { subject: `Your verification code: ${C}`, text: `Hello, your code is ${C}. Expires in 10 minutes.` }, C],
  ['subject only, no body', { subject: `Your verification code: ${C}` }, C],
  ['body only 6-digit', { subject: 'Welcome to Acme', text: `Please use ${C} to sign in. Never share it.` }, C],
  ['body only 6-digit, no subject', { text: `Please use ${C} to sign in.` }, C],
  ['html-only, bold code', { subject: 'Security alert', html: `<p>Your code is <b>${C}</b></p>` }, C],
  ['html table layout + text', { subject: 'Verify', text: 'Use the code below.', html: `<table><tr><td>Code</td><td><span>${C}</span></td></tr></table>` }, C],
  ['hyphenated alnum X7K-2F9', { subject: 'Access', text: 'Enter code X7K-2F9 to continue.' }, 'X7K-2F9'],
  ['4-digit PIN', { subject: 'Confirm', text: 'Your PIN is 5566' }, '5566'],
  ['8-digit', { subject: 'Verify', text: 'Verification code: 12345678' }, '12345678'],
  ['Indonesian "kode verifikasi"', { subject: 'Kode verifikasi Anda: 778812', text: 'Masukkan kode di aplikasi.' }, '778812'],
  ['code repeated in text+html', { subject: `Code ${C}`, text: `Code ${C}`, html: `<div>Code ${C}</div>` }, C],
  ['order number, no OTP context', { subject: 'Order shipped', text: 'Order 123456789 has shipped. Track it.' }, null],
  ['invoice total, no OTP context', { subject: 'Invoice #4471', text: 'Total due 1,284,000 IDR on 2026-12-01.' }, null],
  ['date-like, no OTP', { subject: 'Meeting', text: 'See you on 2026-11-29 at 10:00.' }, null],
  ['two codes, OTP keyword before 2nd', { subject: 'Verification', text: 'Ticket 882134 opened. Your verification code is 662401.' }, '662401'],
  ['OTP after URL noise', { subject: 'Sign in', text: 'Click https://acme.io/a/1234567?x=999 then enter code 551234.' }, '551234'],
  ['code before keyword (trailing)', { subject: 'Acme', text: '545120 is your one-time passcode.' }, '545120'],
  ['html comment decoy', { subject: 'Code', text: 'Your code is 771234', html: `<div>711456</div><!-- 909090 -->` }, '771234'],
];

let ok = 0;
console.log('case'.padEnd(46), 'expect'.padEnd(10), 'got'.padEnd(10), 'conf  verdict');
for (const [name, inp, exp] of cases) {
  const r = extractOtp(inp);
  const pass = (exp === null) ? (r.otp === null) : (r.otp === exp);
  if (pass) ok++;
  console.log(name.padEnd(46), String(exp).padEnd(10), String(r.otp).padEnd(10), String(r.confidence).padEnd(5), pass ? 'PASS' : 'FAIL');
}
console.log(`\naccuracy ${ok}/${cases.length} = ${(100*ok/cases.length).toFixed(1)}%`);
