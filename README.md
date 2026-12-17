# Deal Finder — Chrome extension (Claude Haiku 5.5)

Open a product page, click the Deal Finder icon, press **Find deal on this page**.
The side panel streams Claude's reply as it arrives, validates it against a JSON
schema, retries once with the validation errors if it fails, then renders the verdict.
It then **searches the web for the lowest price** of the same product (Settings
toggle, on by default; or press **Search lowest price online**).

## How each requirement is met

| # | Requirement | Where |
|---|---|---|
| 1 | Connected to Claude Haiku | `claude-haiku-5-5` is the default model (`src/core/dealFinder.js`, `DEFAULT_MODEL`), called through the official `@anthropic-ai/sdk`. Sonnet 5.5 is selectable in Settings. |
| 2 | Streaming | `client.beta.messages.stream(...)`; every `text_delta` is appended to the panel as it arrives (`streamTurn` → `onText`). Time to first text is measured. |
| 3 | Schema JSON, validate every reply, retry once with the error | Schema: `src/core/dealSchema.js`. Every reply goes through `validateReply` (`src/core/schema.js`): strict `JSON.parse` → JSON Schema (Ajv, precompiled) → arithmetic checks (discount % must match the prices, etc.). On failure, the bad reply and a user message listing the exact errors are appended and the request is sent **once** more. |
| 4 | Baseline task set on two models | `bench/tasks.json` (10 graded product pages) and `bench/run.mjs`. Records success, valid-JSON rate, latency and cost. |
| + | Lowest price on the internet | `src/core/priceSearch.js`: Claude uses Anthropic's server-side web search, streams its answer, and returns JSON that follows `src/core/priceSchema.js`. Same validate → retry-once rule. Benchmark: `bench/search.mjs`. |

## Lowest-price search

- **Search tool:** `web_search_20250305` (basic), up to 5 searches per run, located in the
  shopper's country when the currency shows it (USD→US, GBP→GB, INR→IN, ...). The newer
  `web_search_20260318` has Claude call search from generated code; in testing Haiku 5.5 at
  low effort often wrote that code wrong and every search failed with `invalid_tool_input`.
- **Searching retailers directly:** general queries mostly return news and deal articles, so
  the prompt tells Claude to use `site:` queries for big retailers in the shopper's country.
- **What the validator checks** (beyond the schema), each failure sent back for the one retry:
  - every offer URL appeared in a search result Claude actually received (no invented links);
  - an offer marked `retailer_page` is on that retailer's own domain;
  - the "lowest" offer is a **new** item on a **retailer's own page** in the page's currency,
    and nothing eligible is cheaper (article prices are shown as leads only, never as the lowest);
  - `savings_vs_page` equals page price − lowest price.
- **Cost:** about $0.01 per search plus tokens (search results add ~10K input tokens per search).
- **Limits:** prices come from search snippets, which can lag the live store; the panel says so.
- **Stalled streams:** if no data arrives for 90 s, the request stops with a clear message;
  each request also has a 3-minute SDK timeout and at most one automatic retry
  (the SDK default is 10 minutes and two retries).
- **Implausible prices:** the validator can't tell a misread snippet from a real price, so the
  panel warns when the lowest offer is under a third of the page price.

### Lowest-price search results (2026-12-17, effort=low, 5 products, live web)

| Model | Success | Valid JSON (1st try) | Valid JSON (after 1 retry) | Retries | Avg searches | Median latency | Median time to first text | Total cost | Cost / task |
|---|---|---|---|---|---|---|---|---|---|
| claude-haiku-5-5 | 5/5 (100%) | 80% | 100% | 1 | 3.8 | 10.8 s | 7.5 s | $0.2245 | $0.0449 |
| claude-sonnet-5-5 | 4/5 (80%) | 80% | 80% | 0 | 2.8 | 9.9 s | 9.0 s | $0.5092 | $0.1018 |

Success = valid reply (schema, URLs grounded in search results, lowest offer and savings
consistent) that names a new item on a retailer's own page. It does **not** check that the
price is right: Haiku's kettle result (£5.59 at Currys for a kettle the page sold at £24.99)
passed validation but is almost certainly a misread snippet. Sonnet's one failure was a
network `APIConnectionError` that took 24 minutes before the timeout backstop was added; it
was not a model error. Prices change between runs.

## Layout

```
extension/            load this folder in Chrome (manifest V3, side panel)
src/core/             shared engine: schema, validator, stream + validate + retry
src/extension/        side panel source (bundled into extension/sidepanel.js)
scripts/gen-validator.mjs  precompiles the Ajv validator (MV3 bans eval/new Function)
bench/                baseline tasks + benchmark runner, results in bench/results/
test/                 offline tests (fake client, no API calls)
```

## Build and install

```bash
npm install
npm run build     # regenerates validator + bundles extension/sidepanel.js
npm test          # offline tests (fake client, no API calls)
```

Chrome → `chrome://extensions` → enable **Developer mode** → **Load unpacked** → pick the `extension/` folder.
Click the icon, open **Settings**, paste an Anthropic API key, Save.
The first time you press **Find deal**, Chrome asks to let Deal Finder read web pages
(an optional permission you can revoke in `chrome://extensions`). It reads a page only when you press the button.

The key lives in `chrome.storage.local` and is sent only to `api.anthropic.com`
(the SDK's `dangerouslyAllowBrowser` mode). Fine for personal use; anyone with
access to this Chrome profile can read it. Don't ship the extension to others with a key baked in.

## Design notes

- **JSON via prompt + validator, not `output_config.format`.** Structured outputs would
  make the API guarantee the shape, which would make the "valid-JSON rate" trivially
  100%. The requirement is to validate and retry, so the schema is given in the system
  prompt and every reply is checked locally. Code fences or prose around the JSON count as invalid.
- **Thinking:** both models run adaptive thinking at `effort: "low"` to keep latency down
  (thinking text is not displayed; the panel shows "Thinking…" until text starts).
- **Sonnet 5.5** requests include the server-side refusal fallback (`fallbacks: "default"`).
- **Page text** is the title, meta/OG price tags, JSON-LD Product data and visible text,
  cut to 20,000 characters (the panel says when it was cut).

## Benchmark

Put your key in `.env` (created with owner-only permissions, git-ignored; `.env.example` shows the format):

```
ANTHROPIC_API_KEY=sk-ant-...
```

```bash
npm run bench         # loads .env; claude-haiku-5-5 vs claude-sonnet-5-5, effort=low
```

`ant auth login` also works if you leave the key line empty. The runner never prints the key.
The extension does **not** read `.env`: the key is never bundled into extension files; enter it in the side panel's Settings.

A task **succeeds** when the final reply is valid and the listed price, currency and
original price match the expected values (±0.01) and the verdict is in the accepted set.
Cost uses list prices per MTok: Haiku 5.5 $0.10 in / $0.50 out, Sonnet 5.5 $2 / $10
(thinking tokens are billed as output and are included).

### Results (baseline, 2026-12-17, effort=low)

| Model | Success | Valid JSON (1st try) | Valid JSON (after 1 retry) | Retries | Median latency | Median time to first text | Total cost (10 tasks) | Cost / task |
|---|---|---|---|---|---|---|---|---|
| claude-haiku-5-5 | 9/10 (90%) | 100% | 100% | 0 | 3.47 s | 1.12 s | $0.0044 | $0.00044 |
| claude-sonnet-5-5 | 9/10 (90%) | 100% | 100% | 0 | 4.65 s | 0.63 s | $0.0817 | $0.00817 |

Tokens: 12,184 input per model; output 6,277 (Haiku) / 5,731 (Sonnet), thinking included.
No refusals and no fallbacks were triggered.

Both models failed the same task, `t05-eur-shoes`: the page shows "UVP 139,99 €" equal to the
price, and both returned `original_price: 139.99` with a 0% discount. The prompt says
`original_price` must be a *higher* price (else null), but the validator only rejects
`original < listed`, so the reply passed validation and the retry never ran.

Per-task raw results: `bench/results/*.json`.
