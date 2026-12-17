// Offline tests for the lowest-price validator and the search loop.
import { test } from "node:test";
import assert from "node:assert/strict";
import { validatePriceReply, finalText, findLowestPrice } from "../src/core/priceSearch.js";

const SRC = new Set([
  "https://www.walmart.com/ip/Sony-WH-1000XM5/386006068",
  "https://bestbuy.com/site/sony-wh1000xm5/6505727.p?skuId=6505727",
  "https://www.soundguys.com/sony-deal-166926/",
]);
const ctx = { sourceUrls: SRC, pagePrice: 399.99, pageCurrency: "USD" };
const offer = (o) => ({ title: "Sony WH-1000XM5", currency: "USD", condition: "new", in_stock: true, source: "retailer_page", ...o });
const reply = (offers, idx, savings) => JSON.stringify({ search_query_used: "q", offers, lowest_offer_index: idx, savings_vs_page: savings, notes: [] });

const good = [
  offer({ retailer: "Walmart", price: 279, url: "https://www.walmart.com/ip/Sony-WH-1000XM5/386006068" }),
  offer({ retailer: "Best Buy", price: 298, url: "https://www.bestbuy.com/site/sony-wh1000xm5/6505727.p/" }),
  offer({ retailer: "SoundGuys", price: 169.99, url: "https://www.soundguys.com/sony-deal-166926/", source: "article_or_aggregator" }),
];

test("valid price list passes (article lead may be cheaper)", () => {
  const r = validatePriceReply(reply(good, 0, 120.99), ctx);
  assert.equal(r.ok, true, JSON.stringify(r.errors));
});

test("URL not in search results is rejected", () => {
  const bad = [offer({ retailer: "Walmart", price: 279, url: "https://www.walmart.com/ip/made-up/1" })];
  const r = validatePriceReply(reply(bad, 0, 120.99), ctx);
  assert.ok(r.errors.some((e) => e.includes("did not appear in any search result")));
});

test("lowest cannot be an article price", () => {
  const r = validatePriceReply(reply(good, 2, 230), ctx);
  assert.ok(r.errors.some((e) => e.includes("eligible indexes: 0, 1")));
});

test("retailer_page must be on the retailer's domain", () => {
  const bad = [offer({ retailer: "Amazon", price: 250, url: "https://www.soundguys.com/sony-deal-166926/" })];
  const r = validatePriceReply(reply(bad, 0, 149.99), ctx);
  assert.ok(r.errors.some((e) => e.includes("is not Amazon's site")));
});

test("wrong lowest index and savings are caught", () => {
  const r = validatePriceReply(reply(good, 1, 50), ctx);
  assert.ok(r.errors.some((e) => e.includes("eligible offer 0 costs 279")));
  assert.ok(r.errors.some((e) => e.includes("/savings_vs_page")));
});

test("finalText keeps only text after the last tool result", () => {
  const t = finalText([
    { type: "text", text: "I'll search." },
    { type: "server_tool_use" },
    { type: "web_search_tool_result", content: [] },
    { type: "text", text: '{"a":' },
    { type: "text", text: "1}" },
  ]);
  assert.equal(t, '{"a":1}');
});

// Fake client: replays canned final messages and stream events.
function fakeClient(messages) {
  const calls = [];
  return {
    calls,
    beta: { messages: { stream(params) {
      calls.push(structuredClone(params));
      const m = messages[calls.length - 1];
      const events = m.content.flatMap((b, i) =>
        b.type === "text"
          ? [{ type: "content_block_start", index: i, content_block: { type: "text" } }, { type: "content_block_delta", index: i, delta: { type: "text_delta", text: b.text } }]
          : b.type === "server_tool_use"
            ? [{ type: "content_block_start", index: i, content_block: b }, { type: "content_block_delta", index: i, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } }, { type: "content_block_stop", index: i }]
            : [{ type: "content_block_start", index: i, content_block: b }]);
      return { async *[Symbol.asyncIterator]() { for (const e of events) yield e; }, finalMessage: async () => m };
    } } },
  };
}
const searchTurn = (text, stop = "end_turn") => ({
  model: "claude-haiku-5-5", stop_reason: stop,
  usage: { input_tokens: 5000, output_tokens: 300, server_tool_use: { web_search_requests: 1 } },
  content: [
    { type: "server_tool_use", id: "s1", name: "web_search", input: { query: "sony xm5 site:walmart.com" } },
    { type: "web_search_tool_result", tool_use_id: "s1", content: [...SRC].map((url) => ({ type: "web_search_result", url, title: "t" })) },
    ...(text ? [{ type: "text", text }] : []),
  ],
});

test("search loop resumes pause_turn, retries once on a bad reply, reports searches", async () => {
  const client = fakeClient([
    searchTurn(null, "pause_turn"),
    searchTurn(reply(good, 1, 101.99)), // wrong lowest -> retry
    searchTurn(reply(good, 0, 120.99)),
  ]);
  const seen = [];
  const out = await findLowestPrice(client, { product: { name: "Sony WH-1000XM5", brand: "Sony", category: "Headphones" }, pagePrice: 399.99, pageCurrency: "USD", onSearch: (q) => seen.push(q) });
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  assert.equal(out.attempts, 2);
  assert.equal(out.firstTryValid, false);
  assert.equal(client.calls.length, 3);
  assert.equal(client.calls[1].messages.at(-1).role, "assistant", "paused turn sent back unchanged, no extra user message");
  assert.match(client.calls[2].messages.at(-1).content, /failed validation \(semantic\)/);
  assert.equal(out.usage.web_search_requests, 3);
  assert.equal(seen.length, 3);
  assert.ok(Math.abs(out.costUSD - (3 * (5000 * 0.1 + 300 * 0.5) / 1e6 + 3 * 0.01)) < 1e-9);
});

test("idle watchdog aborts a quiet stream and flags it as stalled", async () => {
  const { idleWatchdog } = await import("../src/core/watchdog.js");
  const wd = idleWatchdog(undefined, 30);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(wd.signal.aborted, true);
  assert.equal(wd.stalled, true);
  wd.done();
  const user = new AbortController();
  const wd2 = idleWatchdog(user.signal, 1000);
  user.abort();
  assert.equal(wd2.signal.aborted, true);
  assert.equal(wd2.stalled, false, "a user Stop is not a stall");
  wd2.done();
});
