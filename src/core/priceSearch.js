// Lowest-price search: Claude searches the web (Anthropic's server-side
// web_search tool), streams its answer, and must return JSON that follows
// PRICE_SCHEMA. Every reply is validated - including a check that each offer
// URL really came from the search results - and retried once on failure.
import { PRICE_SCHEMA } from "./priceSchema.js";
import validatePriceSchema from "./validatePrice.generated.js";
import { parseAndCheck } from "./schema.js";
import { DEFAULT_MODEL, PRICING } from "./dealFinder.js";
import { idleWatchdog, StreamStalledError, STALL_MS, REQUEST_OPTIONS } from "./watchdog.js";

export const WEB_SEARCH_USD = 10 / 1000; // $10 per 1,000 searches
const MAX_SEARCHES = 5;
const MAX_RESUMES = 4; // pause_turn continuations per attempt

const MODEL_OPTIONS = {
  "claude-sonnet-5-5": { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" },
};

// Search from the shopper's market when the currency tells us which it is.
const CURRENCY_COUNTRY = { USD: "US", GBP: "GB", INR: "IN", CAD: "CA", AUD: "AU", JPY: "JP" };

function systemPrompt() {
  const today = new Date().toISOString().slice(0, 10);
  return `Today's date is ${today}. Your training data ends well before today's date. Prices and availability change constantly, so search for them; never answer from memory.

You are Deal Finder's price checker. Use web_search to find where the exact same product (same model, size, capacity and variant) is sold for the lowest price right now. Prefer well-known retailers and official stores.

How to search: general queries mostly return news and deal articles, which are not offers. Target retailers' own product pages with site: queries, one retailer per query, for big retailers in the shopper's country (for example "<product> site:amazon.com", "site:bestbuy.com", "site:walmart.com", "site:target.com" in the US; "site:amazon.co.uk", "site:argos.co.uk", "site:currys.co.uk" in the UK; "site:amazon.in", "site:flipkart.com" in India). Article prices can tell you where to look, but only a retailer's own page counts as an offer. Skip the listing the shopper is already on, marketplace listings that are clearly a different variant, and accessories.

When you are done searching, your final message must be ONE JSON object and nothing else: no prose before or after it, no Markdown, no code fences. It must validate against this JSON Schema:
${JSON.stringify(PRICE_SCHEMA)}

Rules:
- offers: up to 8 offers you found, each with the price shown in the search results. url must be copied exactly from a search result you received; never build or guess a URL.
- source: "retailer_page" when url is the retailer's own product page (its domain belongs to that retailer); "article_or_aggregator" for news, deal blogs, coupon sites and price trackers. Prefer retailer pages.
- condition: "new" only when the listing is for a new item. Refurbished, open-box and used items are separate.
- currency: ISO 4217 code of that offer's price.
- lowest_offer_index: index of the cheapest offer that is source "retailer_page", condition "new" and in the shopper's currency; null if no offer qualifies. Article prices are leads only and are never the lowest offer.
- savings_vs_page: shopper's page price minus the lowest offer's price (negative if the page is cheaper), rounded to 2 decimals; null if the page price is unknown or the currencies differ.
- notes: caveats such as shipping, membership prices, or coupons.`;
}

// Compare URLs by host (without www.) + path (without trailing slash).
function normUrl(u) {
  try {
    const x = new URL(u);
    return `${x.hostname.replace(/^www\./, "").toLowerCase()}${x.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

/** Collect every URL Claude was shown: search results and citations. */
export function collectSourceUrls(contentBlocks) {
  const urls = new Set();
  for (const b of contentBlocks) {
    if (b.type === "web_search_tool_result" && Array.isArray(b.content)) {
      for (const r of b.content) if (r.url) urls.add(r.url);
    }
    if (b.type === "text" && Array.isArray(b.citations)) {
      for (const c of b.citations) if (c.url) urls.add(c.url);
    }
  }
  return urls;
}

/** Final answer text = text blocks after the last tool result. */
export function finalText(contentBlocks) {
  let last = -1;
  contentBlocks.forEach((b, i) => {
    if (b.type.endsWith("_tool_result")) last = i;
  });
  return contentBlocks
    .slice(last + 1)
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("");
}

/**
 * Validate one price-search reply.
 * @param {string} rawText
 * @param {{ sourceUrls: Set<string>, pagePrice: number|null, pageCurrency: string|null }} ctx
 */
export function validatePriceReply(rawText, { sourceUrls, pagePrice, pageCurrency }) {
  const parsed = parseAndCheck(rawText, validatePriceSchema);
  if (!parsed.ok) return parsed;
  const d = parsed.data;
  const errors = [];

  const known = new Set([...sourceUrls].map(normUrl).filter(Boolean));
  d.offers.forEach((o, i) => {
    if (!known.has(normUrl(o.url))) {
      errors.push(`/offers/${i}/url (${o.url}) did not appear in any search result; copy URLs exactly from the results or drop the offer.`);
    }
  });

  // A retailer_page offer must live on that retailer's domain.
  d.offers.forEach((o, i) => {
    if (o.source !== "retailer_page") return;
    let host = "";
    try { host = new URL(o.url).hostname.replace(/[^a-z0-9]/gi, "").toLowerCase(); } catch { return; }
    const name = o.retailer.toLowerCase().replace(/&/g, "").replace(/[^a-z0-9 ]/g, "");
    const whole = name.replace(/ /g, "");
    const first = name.split(" ")[0];
    if (!(host.includes(whole) || (first.length >= 3 && host.includes(first)))) {
      errors.push(`/offers/${i} says source "retailer_page" for ${o.retailer}, but ${new URL(o.url).hostname} is not ${o.retailer}'s site; use "article_or_aggregator" or the retailer's own URL.`);
    }
  });

  // Eligible for "lowest": retailer's own page, new, in the page's currency (if known).
  const eligible = d.offers
    .map((o, i) => ({ o, i }))
    .filter(({ o }) => o.source === "retailer_page" && o.condition === "new" && (!pageCurrency || o.currency === pageCurrency));
  const idx = d.lowest_offer_index;
  if (eligible.length === 0) {
    if (idx !== null) errors.push('/lowest_offer_index must be null: no offer is source "retailer_page", condition "new" and in the page currency.');
    if (d.savings_vs_page !== null) errors.push("/savings_vs_page must be null when /lowest_offer_index is null.");
  } else if (idx === null || !eligible.some((e) => e.i === idx)) {
    errors.push(`/lowest_offer_index must point to a retailer_page, new, ${pageCurrency ?? "same-currency"} offer (eligible indexes: ${eligible.map((e) => e.i).join(", ")}).`);
  } else {
    const low = d.offers[idx];
    const cheaper = eligible.filter((e) => e.o.currency === low.currency && e.o.price < low.price);
    if (cheaper.length) {
      errors.push(`/lowest_offer_index points to ${low.price} ${low.currency}, but eligible offer ${cheaper[0].i} costs ${cheaper[0].o.price}.`);
    }
    if (pagePrice != null && low.currency === pageCurrency) {
      const expected = Math.round((pagePrice - low.price) * 100) / 100;
      if (d.savings_vs_page === null || Math.abs(d.savings_vs_page - expected) > 0.011) {
        errors.push(`/savings_vs_page is ${d.savings_vs_page} but ${pagePrice} - ${low.price} = ${expected}.`);
      }
    } else if (d.savings_vs_page !== null) {
      errors.push("/savings_vs_page must be null when the page price is unknown or in a different currency.");
    }
  }

  if (errors.length) return { ok: false, stage: "semantic", errors, data: d };
  return { ok: true, data: d };
}

export function searchCostUSD(model, usage) {
  const p = PRICING[model];
  if (!p || !usage) return 0;
  return (
    ((usage.input_tokens || 0) * p.input +
      (usage.output_tokens || 0) * p.output +
      (usage.cache_read_input_tokens || 0) * p.cacheRead +
      (usage.cache_creation_input_tokens || 0) * p.cacheWrite) /
      1_000_000 +
    (usage.server_tool_use?.web_search_requests || 0) * WEB_SEARCH_USD
  );
}

/** Stream one request; report searches and text as they happen. */
async function streamOnce(client, params, signal, cb, t0, timing, stallMs = STALL_MS) {
  const wd = idleWatchdog(signal, stallMs);
  const stream = client.beta.messages.stream(params, { ...REQUEST_OPTIONS, signal: wd.signal });
  const pendingQuery = new Map(); // block index -> partial JSON
  try {
    for await (const ev of stream) {
      wd.kick();
      if (ev.type === "content_block_start") {
        const t = ev.content_block.type;
        if (t === "server_tool_use") {
          pendingQuery.set(ev.index, "");
          cb.onStatus?.("searching");
        } else if (t === "web_search_tool_result") {
          cb.onStatus?.("reading");
        } else if (t === "thinking") {
          cb.onStatus?.("thinking");
        }
      } else if (ev.type === "content_block_delta") {
        if (ev.delta.type === "input_json_delta" && pendingQuery.has(ev.index)) {
          pendingQuery.set(ev.index, pendingQuery.get(ev.index) + ev.delta.partial_json);
        } else if (ev.delta.type === "text_delta") {
          if (timing.ttftMs === null) timing.ttftMs = performance.now() - t0;
          cb.onText?.(ev.delta.text);
        }
      } else if (ev.type === "content_block_stop" && pendingQuery.has(ev.index)) {
        try {
          const q = JSON.parse(pendingQuery.get(ev.index) || "{}").query;
          if (q) cb.onSearch?.(q);
        } catch {
          /* partial input; the final message still has it */
        }
        pendingQuery.delete(ev.index);
      }
    }
    return await stream.finalMessage();
  } catch (err) {
    if (wd.stalled) throw new StreamStalledError(performance.now() - t0);
    throw err;
  } finally {
    wd.done();
  }
}

/**
 * Search the web for the lowest price of a product.
 *
 * @param {import("@anthropic-ai/sdk").default} client
 * @param {object} opts
 * @param {{name: string, brand: string|null, category: string}} opts.product
 * @param {number|null} [opts.pagePrice]
 * @param {string|null} [opts.pageCurrency]
 * @param {string} [opts.pageUrl]
 * @param {string} [opts.model]
 * @param {"low"|"medium"|"high"} [opts.effort]
 * @param {(delta: string, attempt: number) => void} [opts.onText]
 * @param {(query: string) => void} [opts.onSearch]
 * @param {(status: string, info?: object) => void} [opts.onStatus]
 * @param {AbortSignal} [opts.signal]
 */
export async function findLowestPrice(client, opts) {
  const model = opts.model || DEFAULT_MODEL;
  const pagePrice = opts.pagePrice ?? null;
  const pageCurrency = opts.pageCurrency ?? null;
  const country = CURRENCY_COUNTRY[pageCurrency];
  const tools = [
    {
      // Basic web search on purpose: the 20260318 version adds dynamic filtering
      // (Claude calls search from generated code), and in testing Haiku 5.5 at
      // low effort often wrote that code wrong, so every search failed with
      // invalid_tool_input. The basic tool returns results to Claude directly.
      type: "web_search_20250305",
      name: "web_search",
      max_uses: MAX_SEARCHES,
      ...(country ? { user_location: { type: "approximate", country } } : {}),
    },
  ];
  const messages = [
    {
      role: "user",
      content:
        `Find the lowest current price for this product.\n` +
        JSON.stringify({ product: opts.product, shopper_page: { url: opts.pageUrl || null, price: pagePrice, currency: pageCurrency } }, null, 2),
    },
  ];

  const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, web_search_requests: 0 };
  const queries = [];
  const sourceUrls = new Set();
  let cost = 0;
  let container;
  let modelUsed = model;
  let lastErrors = [];
  let firstTryValid = null;
  let attemptsUsed = 0;
  let stopReason = null;
  let lastText = "";
  const searchErrors = [];
  const resultCounts = [];
  const t0 = performance.now();
  const timing = { ttftMs: null };

  for (let attempt = 1; attempt <= 2; attempt++) {
    attemptsUsed = attempt;
    opts.onStatus?.(attempt === 1 ? "requesting" : "retrying", { attempt });
    const turnBlocks = [];
    let msg;
    for (let resume = 0; ; resume++) {
      msg = await streamOnce(
        client,
        {
          model,
          max_tokens: 16000,
          system: systemPrompt(),
          thinking: { type: "adaptive" },
          output_config: { effort: opts.effort || "low" },
          tools,
          messages,
          ...(container ? { container } : {}),
          ...(MODEL_OPTIONS[model] || {}),
        },
        opts.signal,
        {
          onText: (d) => opts.onText?.(d, attempt),
          onStatus: (s) => opts.onStatus?.(s, { attempt }),
          onSearch: (q) => opts.onSearch?.(q),
        },
        t0,
        timing,
        opts.stallMs,
      );
      const u = msg.usage || {};
      for (const k of ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]) usage[k] += u[k] || 0;
      usage.web_search_requests += u.server_tool_use?.web_search_requests || 0;
      modelUsed = msg.model || model;
      cost += searchCostUSD(modelUsed, u);
      if (msg.container?.id) container = msg.container.id;
      turnBlocks.push(...msg.content);
      for (const b of msg.content) {
        if (b.type === "server_tool_use" && b.input?.query) queries.push(b.input.query);
        // Search errors come back as HTTP 200 with an error object, not an exception.
        if (b.type === "web_search_tool_result" && b.content && !Array.isArray(b.content)) searchErrors.push(b.content.error_code || "unknown_error");
        if (b.type === "web_search_tool_result" && Array.isArray(b.content)) resultCounts.push(b.content.length);
      }
      for (const url of collectSourceUrls(msg.content)) sourceUrls.add(url);

      if (msg.stop_reason !== "pause_turn") break;
      if (resume >= MAX_RESUMES) break;
      // Server-side loop paused: send the turn back unchanged and it resumes.
      messages.push({ role: "assistant", content: msg.content });
    }
    stopReason = msg.stop_reason;

    let result;
    if (stopReason === "refusal") {
      result = { ok: false, stage: "refusal", errors: [`Model declined the request (${msg.stop_details?.category ?? "no category"}).`] };
    } else if (stopReason === "pause_turn") {
      result = { ok: false, stage: "json", errors: ["Search did not finish (still paused after several resumes)."] };
    } else if (stopReason === "max_tokens") {
      result = { ok: false, stage: "json", errors: ["Reply was cut off at max_tokens; keep the JSON shorter."] };
    } else {
      lastText = finalText(turnBlocks);
      result = validatePriceReply(lastText, { sourceUrls, pagePrice, pageCurrency });
    }
    if (attempt === 1) firstTryValid = result.ok;

    if (result.ok) {
      opts.onStatus?.("valid", { attempt });
      return {
        ok: true, data: result.data, rawText: lastText, searchErrors, resultCounts, attempts: attempt, firstTryValid, errors: [], queries,
        usage, costUSD: cost, latencyMs: performance.now() - t0, ttftMs: timing.ttftMs, modelUsed, stopReason,
      };
    }
    lastErrors = result.errors;
    opts.onStatus?.("invalid", { attempt, stage: result.stage, errors: result.errors });
    if (attempt === 2 || result.stage === "refusal" || stopReason === "pause_turn") break;

    // Retry once: keep the bad reply (append-only) and send the errors back.
    messages.push({ role: "assistant", content: msg.content });
    messages.push({
      role: "user",
      content:
        `Your reply failed validation (${result.stage}):\n- ${result.errors.join("\n- ")}\n\n` +
        "Fix it. You may search again if you need to. Then send one JSON object that follows the schema, nothing else.",
    });
  }

  return {
    ok: false, data: null, rawText: lastText, searchErrors, resultCounts, attempts: attemptsUsed, firstTryValid, errors: lastErrors, queries,
    usage, costUSD: cost, latencyMs: performance.now() - t0, ttftMs: timing.ttftMs, modelUsed, stopReason,
  };
}
