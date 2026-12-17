// Offline tests: validator and the stream -> validate -> retry-once loop,
// using a fake client that replays canned streams (no API calls).
import { test } from "node:test";
import assert from "node:assert/strict";
import { validateReply } from "../src/core/schema.js";
import { findDeal } from "../src/core/dealFinder.js";

const good = {
  product: { name: "Sony WH-1000XM5", brand: "Sony", category: "Headphones" },
  listed_price: { amount: 299.99, currency: "USD" },
  original_price: 399.99,
  discount_percent: 25,
  deal_score: 8,
  verdict: "good_deal",
  reasons: ["25% off list price"],
  tips: [],
  alternatives: [{ retailer: "Best Buy", why: "Often price-matches" }],
  confidence: 0.8,
};

test("valid reply passes", () => {
  const r = validateReply(JSON.stringify(good));
  assert.equal(r.ok, true);
});

test("code fences are rejected as non-JSON", () => {
  const r = validateReply("```json\n" + JSON.stringify(good) + "\n```");
  assert.equal(r.stage, "json");
});

test("schema errors name the field", () => {
  const r = validateReply(JSON.stringify({ ...good, verdict: "bargain", extra: 1 }));
  assert.equal(r.stage, "schema");
  assert.ok(r.errors.some((e) => e.includes("/verdict")));
  assert.ok(r.errors.some((e) => e.includes("extra")));
});

test("inconsistent discount is a semantic error", () => {
  const r = validateReply(JSON.stringify({ ...good, discount_percent: 50 }));
  assert.equal(r.stage, "semantic");
});

// Fake SDK client: each call to stream() replays the next canned reply.
function fakeClient(replies) {
  const calls = [];
  return {
    calls,
    beta: {
      messages: {
        stream(params) {
          calls.push(structuredClone(params));
          const text = replies[calls.length - 1];
          const message = {
            model: params.model,
            stop_reason: "end_turn",
            content: [{ type: "thinking", thinking: "", signature: "x" }, { type: "text", text }],
            usage: { input_tokens: 1000, output_tokens: 200 },
          };
          const events = [
            { type: "content_block_start", index: 0, content_block: { type: "thinking" } },
            ...text.match(/.{1,7}/gs).map((t) => ({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: t } })),
          ];
          return {
            async *[Symbol.asyncIterator]() { for (const e of events) yield e; },
            finalMessage: async () => message,
          };
        },
      },
    },
  };
}

test("streams text, retries once with the validation error, then succeeds", async () => {
  const client = fakeClient(["Here you go: {", JSON.stringify(good)]);
  const chunks = [];
  const out = await findDeal(client, { pageText: "Sony headphones $299.99 was $399.99", onText: (d, a) => chunks.push([a, d]) });
  assert.equal(out.ok, true);
  assert.equal(out.attempts, 2);
  assert.equal(out.firstTryValid, false);
  assert.ok(chunks.length > 2, "text arrived in several deltas");
  const retry = client.calls[1].messages;
  assert.equal(retry.length, 3);
  assert.equal(retry[1].role, "assistant");
  assert.match(retry[2].content, /failed validation \(json\)/);
  assert.equal(out.usage.input_tokens, 2000);
  assert.ok(Math.abs(out.costUSD - 2 * (1000 * 0.1 + 200 * 0.5) / 1e6) < 1e-12);
});

test("gives up after exactly one retry", async () => {
  const client = fakeClient(["nope", "still nope", "never sent"]);
  const out = await findDeal(client, { pageText: "x" });
  assert.equal(out.ok, false);
  assert.equal(client.calls.length, 2);
});
