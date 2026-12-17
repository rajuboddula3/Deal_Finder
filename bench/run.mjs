// Baseline benchmark: runs every task in bench/tasks.json on each model and
// writes bench/results/<timestamp>.json plus a Markdown summary table.
//
//   node bench/run.mjs [--models claude-haiku-5-5,claude-sonnet-5-5] [--effort low]
//
// Credentials: ANTHROPIC_API_KEY from .env (loaded by `npm run bench`), the
// environment, or a profile from `ant auth login`. The key is never printed.
import Anthropic from "@anthropic-ai/sdk";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { findDeal } from "../src/core/dealFinder.js";

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : dflt;
};
const MODELS = arg("models", "claude-haiku-5-5,claude-sonnet-5-5").split(",");
const EFFORT = arg("effort", "low");
const tasks = JSON.parse(readFileSync(new URL("./tasks.json", import.meta.url)));
// An empty ANTHROPIC_API_KEY= line in .env would shadow an `ant` sign-in.
if (process.env.ANTHROPIC_API_KEY === "") delete process.env.ANTHROPIC_API_KEY;
const client = new Anthropic();

const near = (a, b) => (a === null || b === null ? a === b : Math.abs(a - b) <= 0.01);

function grade(task, out) {
  if (!out.ok) return { success: false, why: `invalid: ${out.errors[0] ?? "unknown"}` };
  const d = out.data, e = task.expect;
  const checks = [
    [near(d.listed_price.amount, e.amount), `price ${d.listed_price.amount} != ${e.amount}`],
    [e.currency === null || d.listed_price.currency === e.currency, `currency ${d.listed_price.currency} != ${e.currency}`],
    [near(d.original_price, e.original), `original ${d.original_price} != ${e.original}`],
    [e.verdicts.includes(d.verdict), `verdict ${d.verdict} not in ${e.verdicts.join("/")}`],
  ];
  const failed = checks.filter(([ok]) => !ok).map(([, why]) => why);
  return { success: failed.length === 0, why: failed.join("; ") };
}

const pct = (n, d) => `${((100 * n) / d).toFixed(0)}%`;
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : NaN;
};

const rows = [];
for (const model of MODELS) {
  for (const task of tasks) {
    process.stdout.write(`${model}  ${task.id} ... `);
    let out;
    try {
      out = await findDeal(client, { model, effort: EFFORT, pageText: task.page, pageUrl: task.url });
    } catch (err) {
      if (err instanceof Anthropic.AuthenticationError || /Credentials|authentication method/i.test(`${err.name} ${err.message}`)) {
        console.error("\nNo working credentials. Run `ant auth login` or set ANTHROPIC_API_KEY, then re-run.");
        process.exit(1);
      }
      if (err instanceof Anthropic.NotFoundError) {
        console.error(`\nModel ${model} not found for this account (404).`);
        process.exit(1);
      }
      out = { ok: false, data: null, attempts: 0, firstTryValid: false, errors: [`${err.constructor.name}: ${err.message}`], usage: {}, costUSD: 0, latencyMs: 0, ttftMs: null, modelUsed: model };
    }
    const g = grade(task, out);
    rows.push({ model, task: task.id, ...g, ...out });
    console.log(`${g.success ? "PASS" : "FAIL"}  attempts=${out.attempts}  ${(out.latencyMs / 1000).toFixed(2)}s  $${out.costUSD.toFixed(5)}${g.success ? "" : "  (" + g.why + ")"}`);
  }
}

// ---- summary ----
const lines = [
  `Baseline: ${tasks.length} tasks per model, effort=${EFFORT}, ${new Date().toISOString().slice(0, 10)}`,
  "",
  "| Model | Success | Valid JSON (1st try) | Valid JSON (after 1 retry) | Retries | Median latency | Median time to first text | Total cost | Cost / task |",
  "|---|---|---|---|---|---|---|---|---|",
];
for (const model of MODELS) {
  const r = rows.filter((x) => x.model === model);
  const n = r.length;
  const cost = r.reduce((s, x) => s + x.costUSD, 0);
  const ttfts = r.map((x) => x.ttftMs).filter((x) => x != null);
  lines.push(
    `| ${model} | ${r.filter((x) => x.success).length}/${n} (${pct(r.filter((x) => x.success).length, n)}) | ` +
      `${pct(r.filter((x) => x.firstTryValid).length, n)} | ${pct(r.filter((x) => x.ok).length, n)} | ` +
      `${r.filter((x) => x.attempts === 2).length} | ${(median(r.map((x) => x.latencyMs)) / 1000).toFixed(2)} s | ` +
      `${(median(ttfts) / 1000).toFixed(2)} s | $${cost.toFixed(4)} | $${(cost / n).toFixed(5)} |`,
  );
}
const failures = rows.filter((x) => !x.success);
if (failures.length) {
  lines.push("", "Failures:");
  for (const f of failures) lines.push(`- ${f.model} / ${f.task}: ${f.why}`);
}
const table = lines.join("\n");
console.log("\n" + table);

mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
writeFileSync(new URL(`./results/${stamp}.json`, import.meta.url), JSON.stringify(rows, null, 2));
writeFileSync(new URL("./results/latest.md", import.meta.url), table + "\n");
console.log(`\nSaved bench/results/${stamp}.json and bench/results/latest.md`);
