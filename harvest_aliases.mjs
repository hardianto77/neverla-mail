import { DatabaseSync } from "node:sqlite";
import { fetchTempGmailsRandom, generateDotAliases, canonicalGmail } from "./gmail.mjs";
const db = new DatabaseSync("/opt/neverla-mail/data/mail.db");
const seen = new Set();
const accounts = [];
for (let i = 0; i < 40 && accounts.length < 25; i++) {
  try {
    const c = await fetchTempGmailsRandom("", db);
    const canon = canonicalGmail(c.address);
    if (seen.has(canon)) continue;
    seen.add(canon);
    accounts.push(c.address);
    console.log("pooled:", canon);
  } catch (e) { console.log("err:", e.message); await new Promise(r => setTimeout(r, 800)); }
}
let inserted = 0, skipped = 0;
const now = Math.floor(Date.now() / 1000);
for (const acc of accounts) {
  const vars = generateDotAliases(acc, 40);
  for (const alias of vars) {
    if (db.prepare("SELECT alias FROM gmail_aliases WHERE alias = ?").get(alias)) { skipped++; continue; }
    db.prepare("INSERT INTO gmail_aliases (alias, account, created_at) VALUES (?,?,?)").run(alias, acc, now);
    inserted++;
  }
  const bare = canonicalGmail(acc);
  if (!db.prepare("SELECT alias FROM gmail_aliases WHERE alias = ?").get(bare)) {
    db.prepare("INSERT INTO gmail_aliases (alias, account, created_at) VALUES (?,?,?)").run(bare, acc, now); inserted++;
  }
}
const n = db.prepare("SELECT COUNT(*) AS n, COUNT(DISTINCT account) AS a FROM gmail_aliases").get();
console.log(`DONE accounts=${accounts.length} inserted=${inserted} total_aliases=${n.n} distinct_accounts=${n.a}`);
