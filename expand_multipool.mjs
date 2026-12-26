import { DatabaseSync } from 'node:sqlite';
import {
  ensureSchema,
  fetchGmailGeneratorRandom,
  fetchGTempMailRandom,
  generateDotAliases,
  canonicalGmail,
  canonicalLocal,
} from './gmail.mjs';

const db = new DatabaseSync('/opt/neverla-mail/data/mail.db');
db.exec('PRAGMA busy_timeout = 30000');
ensureSchema(db);

// 1. Remove any disabled pool accounts from gmail_aliases
const disabled = [
  'shadalibd2@gmail.com',
  'shadalibd6@gmail.com',
  'shadalibd8@gmail.com',
  'shadalibd22@gmail.com',
  'towhidalibd2@gmail.com',
];
let removedDisabled = 0;
for (const d of disabled) {
  removedDisabled += db.prepare('DELETE FROM gmail_aliases WHERE account = ?').run(d).changes;
}

// 2. Harvest live sessions from gmailgenerator.com (persisted in gmail_pool_sessions + gmail_aliases)
let ggSessions = 0;
for (let i = 0; i < 24; i++) {
  try {
    const r = await fetchGmailGeneratorRandom('', db);
    if (r && r.address) ggSessions++;
  } catch (e) {
    console.warn('gg harvest warn:', e.message);
  }
}

// 3. Harvest live sessions from gtempmail.com (persisted in gmail_pool_sessions + gmail_aliases)
let gtSessions = 0;
for (let i = 0; i < 36; i++) {
  try {
    const r = await fetchGTempMailRandom('', db);
    if (r && r.address) gtSessions++;
  } catch (e) {
    console.warn('gt harvest warn:', e.message);
  }
}

// 4. Expand dot + googlemail + plus aliases for all tempgmails base accounts
const now = Math.floor(Date.now() / 1000);
const hasAlias = db.prepare('SELECT 1 FROM gmail_aliases WHERE alias = ?');
const insAlias = db.prepare('INSERT OR IGNORE INTO gmail_aliases (alias, account, created_at) VALUES (?,?,?)');

// Base tempgmails accounts are ones in gmail_aliases that aren't from gmailgenerator/gtempmail/internal
const allAccounts = db.prepare('SELECT DISTINCT account FROM gmail_aliases').all().map(r => r.account);
const sessionAccounts = new Set(
  db.prepare('SELECT DISTINCT base_account FROM gmail_pool_sessions').all().map(r => r.base_account)
);
const internalAccounts = new Set(
  db.prepare('SELECT address FROM gmail_accounts').all().map(r => canonicalGmail(r.address))
);

let expandedAliases = 0;
for (const acc of allAccounts) {
  const canon = canonicalGmail(acc);
  if (internalAccounts.has(canon) || sessionAccounts.has(canon)) continue;
  const local = canonicalLocal(canon.split('@')[0]);

  // Ensure both gmail.com and googlemail.com dot variants exist
  for (const a of generateDotAliases(canon, 1500)) {
    const gm = a.replace(/@gmail\.com$/, '@googlemail.com');
    if (!hasAlias.get(a)) { insAlias.run(a, canon, now); expandedAliases++; }
    if (!hasAlias.get(gm)) { insAlias.run(gm, canon, now); expandedAliases++; }
  }
  for (let k = 1; k <= 60; k++) {
    for (const dm of ['gmail.com', 'googlemail.com']) {
      const p = `${local}+nv${k}@${dm}`;
      if (!hasAlias.get(p)) { insAlias.run(p, canon, now); expandedAliases++; }
    }
  }
}

const stats = {
  removedDisabled,
  ggSessionsAdded: ggSessions,
  gtSessionsAdded: gtSessions,
  expandedAliases,
  totalAliases: db.prepare('SELECT COUNT(*) AS n FROM gmail_aliases').get().n,
  gmailAliases: db.prepare("SELECT COUNT(*) AS n FROM gmail_aliases WHERE alias LIKE '%@gmail.com'").get().n,
  googlemailAliases: db.prepare("SELECT COUNT(*) AS n FROM gmail_aliases WHERE alias LIKE '%@googlemail.com'").get().n,
  distinctBaseAccounts: db.prepare('SELECT COUNT(DISTINCT account) AS n FROM gmail_aliases').get().n,
  activePoolSessions: db.prepare('SELECT COUNT(*) AS n FROM gmail_pool_sessions WHERE expires_at IS NULL OR expires_at > ?').get(now).n,
  byProvider: db.prepare('SELECT provider, COUNT(*) AS n, COUNT(DISTINCT base_account) AS bases FROM gmail_pool_sessions GROUP BY provider').all(),
};

console.log(JSON.stringify(stats, null, 2));
