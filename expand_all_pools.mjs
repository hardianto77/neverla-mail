import { DatabaseSync } from 'node:sqlite';
import { ensureSchema, gmailStatus } from './gmail.mjs';
import {
  ensureExternalPoolSchema,
  fetchEmailMuxRandom,
  fetchTempTfRandom,
  externalPoolStatus,
} from './providers_extra.mjs';

const db = new DatabaseSync('/opt/neverla-mail/data/mail.db');
db.exec('PRAGMA busy_timeout = 30000');
ensureSchema(db);
ensureExternalPoolSchema(db);

let counts = { outlook_tf: 0, hotmail_tf: 0, hotmail_emx: 0, icloud_emx: 0, gmail_emx: 0, googlemail_emx: 0 };

// 1. Harvest temp.tf Outlook (up to 45 sessions across 50 accounts)
for (let i = 0; i < 45; i++) {
  try {
    const r = await fetchTempTfRandom('outlook.com', '', db);
    if (r?.address) counts.outlook_tf++;
  } catch (e) { console.warn('tf outlook warn:', e.message); break; }
}

// 2. Harvest temp.tf Hotmail (up to 45 sessions across 50 accounts)
for (let i = 0; i < 45; i++) {
  try {
    const r = await fetchTempTfRandom('hotmail.com', '', db);
    if (r?.address) counts.hotmail_tf++;
  } catch (e) { console.warn('tf hotmail warn:', e.message); break; }
}

// 3. Harvest emailmux iCloud (18 sessions across 6 live bases)
for (let i = 0; i < 18; i++) {
  try {
    const r = await fetchEmailMuxRandom('icloud.com', '', db);
    if (r?.address) counts.icloud_emx++;
  } catch (e) { console.warn('emx icloud warn:', e.message); break; }
}

// 4. Harvest emailmux Hotmail (6 sessions on live flopsox91@hotmail.com)
for (let i = 0; i < 6; i++) {
  try {
    const r = await fetchEmailMuxRandom('hotmail.com', '', db);
    if (r?.address) counts.hotmail_emx++;
  } catch (e) { console.warn('emx hotmail warn:', e.message); break; }
}

// 5. Harvest emailmux live Gmail + Googlemail (18 + 18 sessions across 6 live bases)
for (let i = 0; i < 18; i++) {
  try {
    const r = await fetchEmailMuxRandom('gmail.com', '', db);
    if (r?.address) counts.gmail_emx++;
  } catch (e) { console.warn('emx gmail warn:', e.message); break; }
}
for (let i = 0; i < 18; i++) {
  try {
    const r = await fetchEmailMuxRandom('googlemail.com', '', db);
    if (r?.address) counts.googlemail_emx++;
  } catch (e) { console.warn('emx googlemail warn:', e.message); break; }
}

console.log('Harvested counts:', JSON.stringify(counts));
console.log('Gmail status:', JSON.stringify(gmailStatus(db), null, 2));
console.log('External pool status:', JSON.stringify(externalPoolStatus(db), null, 2));
