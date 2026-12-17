// The JSON Schema every lowest-price search reply must follow (pure data).
export const PRICE_SCHEMA = {
  $id: "https://deal-finder.local/price-search.schema.json",
  type: "object",
  additionalProperties: false,
  required: ["search_query_used", "offers", "lowest_offer_index", "savings_vs_page", "notes"],
  properties: {
    search_query_used: { type: "string", minLength: 1, maxLength: 200 },
    offers: {
      type: "array",
      maxItems: 8,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["retailer", "title", "price", "currency", "url", "source", "condition", "in_stock"],
        properties: {
          retailer: { type: "string", minLength: 1, maxLength: 80 },
          title: { type: "string", minLength: 1, maxLength: 200 },
          price: { type: "number", exclusiveMinimum: 0 },
          currency: { type: "string", pattern: "^[A-Z]{3}$" },
          url: { type: "string", pattern: "^https?://", maxLength: 2000 },
          source: { enum: ["retailer_page", "article_or_aggregator"] },
          condition: { enum: ["new", "refurbished", "used", "unknown"] },
          in_stock: { type: ["boolean", "null"] },
        },
      },
    },
    lowest_offer_index: { type: ["integer", "null"], minimum: 0 },
    savings_vs_page: { type: ["number", "null"] },
    notes: { type: "array", maxItems: 4, items: { type: "string", minLength: 1, maxLength: 300 } },
  },
};
