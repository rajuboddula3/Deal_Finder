// The JSON Schema every Deal Finder reply must follow (pure data, no imports).
export const DEAL_SCHEMA = {
  $id: "https://deal-finder.local/deal.schema.json",
  type: "object",
  additionalProperties: false,
  required: [
    "product",
    "listed_price",
    "original_price",
    "discount_percent",
    "deal_score",
    "verdict",
    "reasons",
    "tips",
    "alternatives",
    "confidence",
  ],
  properties: {
    product: {
      type: "object",
      additionalProperties: false,
      required: ["name", "brand", "category"],
      properties: {
        name: { type: "string", minLength: 1, maxLength: 200 },
        brand: { type: ["string", "null"], maxLength: 100 },
        category: { type: "string", minLength: 1, maxLength: 80 },
      },
    },
    listed_price: {
      type: "object",
      additionalProperties: false,
      required: ["amount", "currency"],
      properties: {
        amount: { type: ["number", "null"], minimum: 0 },
        currency: { type: "string", pattern: "^[A-Z]{3}$" },
      },
    },
    original_price: { type: ["number", "null"], minimum: 0 },
    discount_percent: { type: ["number", "null"], minimum: 0, maximum: 100 },
    deal_score: { type: "integer", minimum: 1, maximum: 10 },
    verdict: {
      enum: ["great_deal", "good_deal", "fair_price", "overpriced", "insufficient_data"],
    },
    reasons: {
      type: "array",
      minItems: 1,
      maxItems: 5,
      items: { type: "string", minLength: 1, maxLength: 300 },
    },
    tips: {
      type: "array",
      maxItems: 5,
      items: { type: "string", minLength: 1, maxLength: 300 },
    },
    alternatives: {
      type: "array",
      maxItems: 5,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["retailer", "why"],
        properties: {
          retailer: { type: "string", minLength: 1, maxLength: 80 },
          why: { type: "string", minLength: 1, maxLength: 300 },
        },
      },
    },
    confidence: { type: "number", minimum: 0, maximum: 1 },
  },
};
