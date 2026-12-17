// Lowest-price search benchmark (live web search, so prices change run to run).
//   node --env-file-if-exists=.env bench/search.mjs [--models a,b] [--limit N] [--verbose]
// Success = valid reply (schema + grounded URLs + consistent lowest/savings)
// that names a lowest offer: a new item on a retailer's own page.
import Anthropic from "@anthropic-ai/sdk";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { findLowestPrice } from "../src/core/priceSearch.js";

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > -1 ? process.argv[i + 1] : d;
};
const MODELS = arg("models", "claude-haiku-5-5,claude-sonnet-5-5").split(",");
const EFFORT = arg("effort", "low");
const VERBOSE = process.argv.includes("--verbose");
let tasks = JSON.parse(readFileSync(new URL("./search-tasks.json", import.meta.url)));
tasks = tasks.slice(0, Number(arg("limit", tasks.length)));
// An empty ANTHROPIC_API_KEY= line in .env would shadow an `ant` sign-in.
if (process.env.ANTHROPIC_API_KEY === "") delete process.env.ANTHROPIC_API_KEY;
const client = new Anthropic();

const pct = (n, d) => `${((100 * n) / d).toFixed(0)}%`;
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : NaN;
};

const rows = [];
for (const model of MODELS) {
  for (const t of tasks) {
    process.stdout.write(`${model}  ${t.id} ... `);
    let out;
    const started = performance.now();
    try {
      out = await findLowestPrice(client, {
        model,
        effort: EFFORT,
        product: t.product,
        pagePrice: t.pagePrice,
        pageCurrency: t.pageCurrency,
        onStatus: (s, i) => {
          if (VERBOSE && s === "invalid") console.log(`\n   invalid (${i.stage}): ${i.errors.join(" | ")}`);
        },
      });
    } catch (err) {
      if (err instanceof Anthropic.AuthenticationError || /Credentials|authentication method/i.test(`${err.name} ${err.message}`)) {
        console.error("\nNo working credentials. Put your key in .env or run `ant auth login`.");
        process.exit(1);
      }
      out = { ok: false, data: null, attempts: 0, firstTryValid: false, errors: [`${err.constructor.name}: ${err.message}`], queries: [], usage: { web_search_requests: 0 }, costUSD: 0, latencyMs: performance.now() - started, ttftMs: null };
    }
    const success = out.ok && out.data.lowest_offer_index !== null;
    rows.push({ model, task: t.id, success, ...out });
    const low = out.ok && out.data.lowest_offer_index !== null ? out.data.offers[out.data.lowest_offer_index] : null;
    console.log(
      `${success ? "PASS" : "FAIL"}  attempts=${out.attempts}  searches=${out.usage.web_search_requests}  ${(out.latencyMs / 1000).toFixed(1)}s  $${out.costUSD.toFixed(4)}` +
        (low ? `  lowest ${low.price} ${low.currency} @ ${low.retailer}` : `  (${out.errors[0] ?? (out.ok ? `no retailer offer found; ${out.data.offers.length} lead(s)` : "failed")})`),
    );
  }
}

const lines = [
  `Lowest-price search: ${tasks.length} products per model, effort=${EFFORT}, ${new Date().toISOString().slice(0, 10)}`,
  "",
  "| Model | Success | Valid JSON (1st try) | Valid JSON (after 1 retry) | Retries | Avg searches | Median latency | Median time to first text | Total cost | Cost / task |",
  "|---|---|---|---|---|---|---|---|---|---|",
];
for (const model of MODELS) {
  const r = rows.filter((x) => x.model === model);
  const n = r.length;
  const cost = r.reduce((s, x) => s + x.costUSD, 0);
  const ok = r.filter((x) => x.success).length;
  lines.push(
    `| ${model} | ${ok}/${n} (${pct(ok, n)}) | ${pct(r.filter((x) => x.firstTryValid).length, n)} | ${pct(r.filter((x) => x.ok).length, n)} | ` +
      `${r.filter((x) => x.attempts === 2).length} | ${(r.reduce((s, x) => s + x.usage.web_search_requests, 0) / n).toFixed(1)} | ` +
      `${(median(r.map((x) => x.latencyMs)) / 1000).toFixed(1)} s | ${(median(r.map((x) => x.ttftMs).filter((x) => x != null)) / 1000).toFixed(1)} s | ` +
      `$${cost.toFixed(4)} | $${(cost / n).toFixed(4)} |`,
  );
}
const fails = rows.filter((x) => !x.success);
if (fails.length) {
  lines.push("", "Failures:");
  for (const f of fails) lines.push(`- ${f.model} / ${f.task}: ${f.errors.join("; ") || "valid reply, but no new item on a retailer page was found"}`);
}
console.log("\n" + lines.join("\n"));
mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
writeFileSync(new URL(`./results/search-${stamp}.json`, import.meta.url), JSON.stringify(rows, null, 2));
writeFileSync(new URL("./results/search-latest.md", import.meta.url), lines.join("\n") + "\n");
