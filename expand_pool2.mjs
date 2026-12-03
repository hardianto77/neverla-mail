import { DatabaseSync } from "node:sqlite";
import { generateDotAliases, canonicalGmail } from "./gmail.mjs";
const db = new DatabaseSync("/opt/neverla-mail/data/mail.db");
const now = Math.floor(Date.now() / 1000);
const ins = db.prepare("INSERT INTO gmail_aliases (alias, account, created_at) VALUES (?,?,?)");
let inserted = 0;
const accounts = db.prepare("SELECT DISTINCT account FROM gmail_aliases").all().map(r => r.account);
for (const acc of accounts) {
  const canon = canonicalGmail(acc);
  const local = canon.split("@")[0];
  for (const alias of generateDotAliases(acc, 1200)) {
    if (db.prepare("SELECT 1 FROM gmail_aliases WHERE alias = ?").get(alias)) continue;
    ins.run(alias, acc, now); inserted++;
  }
  // plus aliases: infinite addressing, seed 40 tags
  for (let k = 1; k <= 40; k++) {
    for (const dm of ["gmail.com", "googlemail.com"]) {
      const a = `${local}+nv${k}@${dm}`;
      if (db.prepare("SELECT 1 FROM gmail_aliases WHERE alias = ?").get(a)) continue;
      ins.run(a, canon, now); inserted++;
    }
  }
}
const n = db.prepare("SELECT COUNT(*) AS n, COUNT(DISTINCT account) AS a FROM gmail_aliases").get();
console.log(`ROUND2 inserted=${inserted} total_aliases=${n.n} distinct_accounts=${n.a}`);
