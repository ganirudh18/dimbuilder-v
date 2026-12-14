// Summarises data/snowflake-test-run.log (written by PowerShell Tee-Object, often UTF-16).
const { readFileSync } = require("node:fs");
const buf = readFileSync(process.argv[2] || "data/snowflake-test-run.log");
let text = buf[0] === 0xff && buf[1] === 0xfe ? buf.toString("utf16le") : buf.toString("utf8");
// Strip ANSI colour codes emitted by vitest.
text = text.replace(/\u001b\[[0-9;]*m/g, "");
const lines = text.split(/\r?\n/);
const passMarks = ["✓", "Γ£ô"];
const failMarks = ["×", "├ù"];
let pass = 0, fail = 0, skip = 0;
const failed = [];
const files = new Set();
for (const raw of lines) {
  const line = raw.trim();
  const m = /(src\/test\/\S+\.test\.ts)/.exec(line);
  if (m) files.add(m[1]);
  if (!/src\/test\/\S+\.test\.ts > /.test(line)) continue;
  if (passMarks.some((p) => line.startsWith(p))) pass++;
  else if (failMarks.some((p) => line.startsWith(p))) { fail++; failed.push(line.slice(0, 200)); }
  else if (line.startsWith("↓") || line.startsWith("Γåô")) skip++;
}
const summary = lines.filter((l) => /Test Files|Tests\s+\d/.test(l));
console.log(`passed=${pass} failed=${fail} skipped=${skip} files_seen=${files.size}`);
for (const f of failed.slice(0, 60)) console.log("FAILED:", f);
for (const s of summary) console.log(s.trim());
