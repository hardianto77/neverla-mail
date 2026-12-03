import { DatabaseSync } from "node:sqlite";
import { fetchTempGmailsRandom, generateDotAliases, canonicalGmail } from "./gmail.mjs";
const db = new DatabaseSync("/opt/neverla-mail/data/mail.db");
const seen = new Set();
const accounts = [];
// Phase 1: harvest as many NEW pool accounts as upstream gives us
for (let i = 0; i < 200 && accounts.length < 60; i++) {
  try {
    const c = await fetchTempGmailsRandom("", db);
    const canon = canonicalGmail(c.address);
    if (seen.has(canon)) continue;
    seen.add(canon);
    // skip ones we already have
    if (db.prepare("SELECT 1 FROM gmail_aliases WHERE alias = ?").get(canon)) continue;
    accounts.push(c.address);
    console.log("new-account:", canon, flush = undefined);
  } catch (e) { await new Promise(r => setTimeout(r, 500)); }
}
console.log("harvested new accounts:", accounts.length);
let inserted = 0, skipped = 0;
const now = Math.floor(Date.now() / 1000);
const ins = db.prepare("INSERT INTO gmail_aliases (alias, account, created_at) VALUES (?,?,?)");
function addAlias(alias, acc) {
  if (db.prepare("SELECT 1 FROM gmail_aliases WHERE alias = ?").get(alias)) { skipped++; return; }
  ins.run(alias, acc, now); inserted++;
}
// Phase 2: new accounts -> deep dot-alias fan-out (300 per account)
for (const acc of accounts) {
  addAlias(canonicalGmail(acc), acc);
  for (const alias of generateDotAliases(acc, 300)) addAlias(alias, acc);
}
// Phase 3: also deepen aliases for EXISTING accounts (find distinct accounts w/o deep aliases)
const existing = db.prepare("SELECT DISTINCT account FROM gmail_aliases").all().map(r => r.account);
console.log("existing distinct accounts:", existing.length);
for (const acc of existing) {
  for (const alias of generateDotAliases(acc, 300)) addAlias(alias, acc);
}
// Phase 4: plus-alias seeds (5 per account, tag style neverla1..5)
for (const acc of existing.concat(accounts)) {
  const canon = canonicalGmail(acc);
  const local = canon.split("@")[0];
  for (let k = 1; k <= 5; k++) {
    const pl = `${local}+nv${k}@gmail.com`;
    addAlias(pl, canon);
    const pl2 = `${local}+nv${k}@googlemail.com`;
    addAlias(pl2, canon);
  }
}
const n = db.prepare("SELECT COUNT(*) AS n, COUNT(DISTINCT account) AS a FROM gmail_aliases").get();
console.log(`DONE new=${accounts.length} inserted=${inserted} skipped=${skipped} total_aliases=${n.n} distinct_accounts=${n.a}`);
