// Validation for Deal Finder replies: JSON parse -> JSON Schema -> checks a
// schema alone cannot express (arithmetic consistency between the price fields).
// The schema validator is precompiled by scripts/gen-validator.mjs because
// Manifest V3 forbids the runtime code generation Ajv normally uses.
import { DEAL_SCHEMA } from "./dealSchema.js";
import validateSchema from "./validateDeal.generated.js";

export { DEAL_SCHEMA };

/**
 * Shared first two stages: strict JSON.parse, then a precompiled schema
 * validator. Returns { ok: true, data } or { ok: false, stage, errors }.
 */
export function parseAndCheck(rawText, validateFn) {
  let data;
  try {
    data = JSON.parse(rawText.trim());
  } catch (e) {
    return {
      ok: false,
      stage: "json",
      errors: [`Reply is not valid JSON: ${e.message}. Output only the JSON object - no prose, no code fences.`],
    };
  }
  if (!validateFn(data)) {
    const errors = validateFn.errors.map((err) => {
      const where = err.instancePath || "(root)";
      const extra = err.params && err.params.additionalProperty ? ` ('${err.params.additionalProperty}')` : "";
      const allowed = err.params && err.params.allowedValues ? ` ${JSON.stringify(err.params.allowedValues)}` : "";
      return `${where} ${err.message}${extra}${allowed}`;
    });
    return { ok: false, stage: "schema", errors };
  }
  return { ok: true, data };
}

/**
 * Validate one raw model reply.
 * Returns { ok: true, data } or { ok: false, stage, errors: string[] }.
 * stage is "json" (not parseable), "schema" (parseable, wrong shape) or
 * "semantic" (right shape, inconsistent numbers).
 */
export function validateReply(rawText) {
  const parsed = parseAndCheck(rawText, validateSchema);
  if (!parsed.ok) return parsed;
  const data = parsed.data;

  const errors = semanticErrors(data);
  if (errors.length) return { ok: false, stage: "semantic", errors };
  return { ok: true, data };
}

function semanticErrors(d) {
  const errors = [];
  const listed = d.listed_price.amount;
  const orig = d.original_price;
  if (listed !== null && orig !== null) {
    if (orig < listed) {
      errors.push(`/original_price (${orig}) must be >= /listed_price/amount (${listed}); use null if there is no higher original price.`);
    } else if (orig > 0) {
      const expected = (1 - listed / orig) * 100;
      if (d.discount_percent === null || Math.abs(d.discount_percent - expected) > 2) {
        errors.push(
          `/discount_percent is ${d.discount_percent} but (1 - ${listed}/${orig}) * 100 = ${expected.toFixed(1)}; they must agree within 2 points.`,
        );
      }
    }
  } else if (d.discount_percent !== null && orig === null) {
    errors.push("/discount_percent must be null when /original_price is null.");
  }
  if (listed === null && d.verdict !== "insufficient_data") {
    errors.push("/verdict must be \"insufficient_data\" when /listed_price/amount is null.");
  }
  return errors;
}
