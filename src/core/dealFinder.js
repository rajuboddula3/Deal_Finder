// Shared Deal Finder engine: used by the Chrome extension and the benchmark.
// One call = stream a reply, validate it, and on failure retry exactly once
// with the validation errors appended to the conversation.
import { DEAL_SCHEMA, validateReply } from "./schema.js";
import { idleWatchdog, StreamStalledError, STALL_MS, REQUEST_OPTIONS } from "./watchdog.js";

export const DEFAULT_MODEL = "claude-haiku-5-5";

// USD per million tokens (Claude API list prices, prompts <= 100K tokens).
export const PRICING = {
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  "claude-sonnet-5-5": { input: 2.0, output: 10.0, cacheRead: 0.1, cacheWrite: 2.5 },
  "claude-sonnet-5": { input: 2.0, output: 10.0, cacheRead: 0.2, cacheWrite: 2.5 },
};

// Per-model request settings. Sonnet 5.5 gets the server-side refusal
// fallback; Haiku 5.5 has none.
const MODEL_OPTIONS = {
  "claude-haiku-5-5": {},
  "claude-sonnet-5-5": { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" },
};

export const SYSTEM_PROMPT = `You are Deal Finder, a shopping assistant inside a browser extension.
You receive text scraped from a product or listing page. Judge whether the price is a good deal.

Reply with ONE JSON object and nothing else: no prose before or after, no Markdown, no code fences.
It must validate against this JSON Schema:
${JSON.stringify(DEAL_SCHEMA)}

Rules:
- listed_price.amount is the price the shopper pays now, read from the page. Use null if the page shows no price.
- original_price is the higher "was"/"list"/"MSRP" price shown on the page, else null. Never invent one.
- discount_percent = (1 - listed/original) * 100, rounded to one decimal; null when original_price is null.
- currency is an ISO 4217 code (USD, EUR, GBP, INR, ...), inferred from symbols on the page.
- verdict: "insufficient_data" when there is no price; otherwise great_deal / good_deal / fair_price / overpriced from the page evidence and your general knowledge of typical prices. deal_score 1-10 must agree with the verdict.
- reasons: 1-5 short points citing page evidence. tips: concrete actions (price history, coupons, timing). alternatives: other retailers worth checking.
- confidence 0-1 reflects how sure you are about the verdict.`;

export function costUSD(model, usage) {
  const p = PRICING[model];
  if (!p || !usage) return null;
  const M = 1_000_000;
  return (
    ((usage.input_tokens || 0) * p.input +
      (usage.output_tokens || 0) * p.output +
      (usage.cache_read_input_tokens || 0) * p.cacheRead +
      (usage.cache_creation_input_tokens || 0) * p.cacheWrite) /
    M
  );
}

/**
 * Stream one model turn. Calls onText(delta) for each text chunk as it arrives.
 * Returns { message, text, ttftMs, ms }.
 */
async function streamTurn(client, { model, messages, effort, signal, stallMs = STALL_MS }, onText, onStatus) {
  const start = performance.now();
  let ttftMs = null;
  const wd = idleWatchdog(signal, stallMs);
  const stream = client.beta.messages.stream(
    {
      model,
      max_tokens: 8000,
      system: SYSTEM_PROMPT,
      thinking: { type: "adaptive" },
      output_config: { effort },
      messages,
      ...(MODEL_OPTIONS[model] || {}),
    },
    { ...REQUEST_OPTIONS, signal: wd.signal },
  );

  let message;
  try {
    for await (const event of stream) {
      wd.kick();
      if (event.type === "content_block_start" && event.content_block.type === "thinking") {
        onStatus?.("thinking");
      } else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        if (ttftMs === null) {
          ttftMs = performance.now() - start;
          onStatus?.("streaming");
        }
        onText?.(event.delta.text);
      }
    }
    message = await stream.finalMessage();
  } catch (err) {
    if (wd.stalled) throw new StreamStalledError(performance.now() - start);
    throw err;
  } finally {
    wd.done();
  }
  const text = message.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("");
  return { message, text, ttftMs, ms: performance.now() - start };
}

/**
 * Find the deal for one page.
 *
 * @param {import("@anthropic-ai/sdk").default} client
 * @param {object} opts
 * @param {string} opts.pageText   scraped page text
 * @param {string} [opts.pageUrl]
 * @param {string} [opts.model]
 * @param {"low"|"medium"|"high"} [opts.effort]
 * @param {(delta: string, attempt: number) => void} [opts.onText]
 * @param {(status: string, info?: object) => void} [opts.onStatus]
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<{ok, data, attempts, firstTryValid, errors, usage, costUSD, latencyMs, ttftMs, modelUsed, stopReason}>}
 */
export async function findDeal(client, opts) {
  const model = opts.model || DEFAULT_MODEL;
  const effort = opts.effort || "low";
  const messages = [
    {
      role: "user",
      content: `Page URL: ${opts.pageUrl || "(unknown)"}\n\n<page>\n${opts.pageText}\n</page>`,
    },
  ];

  const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  let cost = 0;
  let latencyMs = 0;
  let ttftMs = null;
  let lastErrors = [];
  let firstTryValid = null;
  let modelUsed = model;
  let stopReason = null;
  let attemptsUsed = 0;

  for (let attempt = 1; attempt <= 2; attempt++) {
    attemptsUsed = attempt;
    opts.onStatus?.(attempt === 1 ? "requesting" : "retrying", { attempt });
    const turn = await streamTurn(
      client,
      { model, messages, effort, signal: opts.signal, stallMs: opts.stallMs },
      (d) => opts.onText?.(d, attempt),
      (s) => opts.onStatus?.(s, { attempt }),
    );

    const u = turn.message.usage || {};
    for (const k of Object.keys(usage)) usage[k] += u[k] || 0;
    modelUsed = turn.message.model || model;
    cost += costUSD(modelUsed, u) ?? 0;
    latencyMs += turn.ms;
    if (ttftMs === null) ttftMs = turn.ttftMs;
    stopReason = turn.message.stop_reason;

    if (stopReason === "refusal") {
      lastErrors = [`Model declined the request (${turn.message.stop_details?.category ?? "no category"}).`];
      if (attempt === 1) firstTryValid = false;
      break; // a validation retry cannot fix a refusal
    }

    const result =
      stopReason === "max_tokens"
        ? { ok: false, stage: "json", errors: ["Reply was cut off at max_tokens; keep the JSON shorter."] }
        : validateReply(turn.text);
    if (attempt === 1) firstTryValid = result.ok;

    if (result.ok) {
      opts.onStatus?.("valid", { attempt });
      return { ok: true, data: result.data, attempts: attempt, firstTryValid, errors: [], usage, costUSD: cost, latencyMs, ttftMs, modelUsed, stopReason };
    }

    lastErrors = result.errors;
    opts.onStatus?.("invalid", { attempt, stage: result.stage, errors: result.errors });
    if (attempt === 2) break;

    // Retry once: keep the bad reply in the history (append-only) and send the errors.
    messages.push({ role: "assistant", content: turn.message.content });
    messages.push({
      role: "user",
      content:
        `Your reply failed validation (${result.stage}):\n- ${result.errors.join("\n- ")}\n\n` +
        "Send the corrected reply: one JSON object that follows the schema, nothing else.",
    });
  }

  return { ok: false, data: null, attempts: attemptsUsed, firstTryValid, errors: lastErrors, usage, costUSD: cost, latencyMs, ttftMs, modelUsed, stopReason };
}
