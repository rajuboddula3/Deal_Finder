// Side panel UI. Bundled by build.mjs into extension/sidepanel.js.
import Anthropic from "@anthropic-ai/sdk";
import { findDeal, DEFAULT_MODEL } from "../core/dealFinder.js";
import { findLowestPrice } from "../core/priceSearch.js";

const MAX_PAGE_CHARS = 20000;
const $ = (id) => document.getElementById(id);
let controller = null;

// ---------- settings ----------
// The form is the source of truth: it is filled from storage once when the
// panel opens, and every change is saved right away (no Save click needed).
const KEY_RE = /^sk-ant-[A-Za-z0-9_-]{20,}$/;

function readForm() {
  return { apiKey: cleanKey($("api-key").value), model: $("model").value, effort: $("effort").value, searchWeb: $("search-web").checked };
}

// Undo common copy-paste mistakes: the whole .env line, "export ...",
// quotes, and spaces or line breaks inside the key.
function cleanKey(raw) {
  return raw
    .replace(/^\s*(export\s+)?ANTHROPIC_API_KEY\s*[=:]\s*/i, "")
    .replace(/["'`]/g, "")
    .replace(/\s+/g, "");
}

// Safe to show in the user's own panel: never the full key.
const describeKey = (k) => `${k.length} characters, ending …${k.slice(-4)}`;

async function saveSettings({ announce = false } = {}) {
  const s = readForm();
  $("api-key").value = s.apiKey;
  await chrome.storage.local.set(s);
  $("model-tag").textContent = s.model;
  if (announce) {
    if (!s.apiKey) setStatus("Paste your Anthropic API key first.", "err");
    else if (!KEY_RE.test(s.apiKey)) setStatus("Saved, but that doesn't look like an Anthropic API key (they start with sk-ant-).", "warn");
    else { setStatus("Settings saved.", "ok"); $("settings").open = false; }
  }
  return s;
}

async function initSettings() {
  const s = await chrome.storage.local.get({ apiKey: "", model: DEFAULT_MODEL, effort: "low", searchWeb: true });
  $("search-web").checked = s.searchWeb;
  $("api-key").value = s.apiKey;
  $("model").value = s.model;
  $("effort").value = s.effort;
  $("model-tag").textContent = s.model;
  if (!s.apiKey) $("settings").open = true;
}

$("save").addEventListener("click", () => saveSettings({ announce: true }));

// Check key: models.list is a free call that only succeeds with a valid key.
$("check-key").addEventListener("click", async () => {
  const s = await saveSettings();
  if (!s.apiKey) return setStatus("Paste your Anthropic API key first.", "err");
  setStatus("Checking key…");
  try {
    const client = new Anthropic({ apiKey: s.apiKey, dangerouslyAllowBrowser: true });
    await client.models.list({ limit: 1 });
    setStatus(`Key works (${describeKey(s.apiKey)}).`, "ok");
    $("settings").open = false;
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) {
      setStatus(`Anthropic rejected this key (401). The panel has ${describeKey(s.apiKey)}; compare it with your key and paste it again in full.`, "err");
    } else if (e instanceof Anthropic.PermissionDeniedError) {
      setStatus("The key is valid but not allowed to make this call (403). Check its workspace permissions in the Claude Console.", "err");
    } else if (e instanceof Anthropic.APIConnectionError) {
      setStatus(`Couldn't reach api.anthropic.com: ${esc(e.message)}`, "err");
    } else {
      setStatus(`Check failed: ${esc(e.message)}`, "err");
    }
  }
});
for (const id of ["api-key", "model", "effort", "search-web"]) $(id).addEventListener("change", () => saveSettings());
$("api-key").addEventListener("keydown", (e) => { if (e.key === "Enter") saveSettings({ announce: true }); });

// ---------- page scraping (runs inside the tab) ----------
function scrapePage(maxChars) {
  const pick = (sel, attr) => {
    const el = document.querySelector(sel);
    return el ? (attr ? el.getAttribute(attr) : el.textContent).trim() : "";
  };
  const parts = [];
  parts.push(`Title: ${document.title}`);
  const h1 = pick("h1");
  if (h1) parts.push(`H1: ${h1}`);
  for (const [k, sel] of [
    ["og:title", 'meta[property="og:title"]'],
    ["og:price", 'meta[property="product:price:amount"], meta[property="og:price:amount"]'],
    ["og:currency", 'meta[property="product:price:currency"], meta[property="og:price:currency"]'],
    ["description", 'meta[name="description"]'],
  ]) {
    const v = pick(sel, "content");
    if (v) parts.push(`${k}: ${v}`);
  }
  // Structured product data, when the site provides it.
  for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
    const t = s.textContent.trim();
    if (/"(Product|Offer)"/.test(t)) parts.push(`JSON-LD: ${t.slice(0, 4000)}`);
  }
  const body = (document.querySelector("main") || document.body).innerText.replace(/\n{3,}/g, "\n\n");
  const header = parts.join("\n");
  const room = Math.max(0, maxChars - header.length);
  return {
    url: location.href,
    text: `${header}\n\nVisible text:\n${body.slice(0, room)}`,
    truncated: body.length > room,
  };
}

// ---------- UI helpers ----------
function setStatus(html, cls = "") {
  $("status").innerHTML = cls ? `<span class="${cls}">${html}</span>` : html;
}
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const money = (amt, cur) => {
  if (amt === null || amt === undefined) return "—";
  try { return new Intl.NumberFormat(undefined, { style: "currency", currency: cur }).format(amt); }
  catch { return `${amt} ${cur}`; }
};

function renderResult(d) {
  const label = d.verdict.replace("_", " ");
  $("result").innerHTML = `
    <div class="card">
      <span class="verdict v-${esc(d.verdict)}">${esc(label)} · ${d.deal_score}/10</span>
      <div><strong>${esc(d.product.name)}</strong>${d.product.brand ? ` — ${esc(d.product.brand)}` : ""}</div>
      <div class="price">${money(d.listed_price.amount, d.listed_price.currency)}${
        d.original_price !== null ? `<span class="was">${money(d.original_price, d.listed_price.currency)}</span>` : ""
      }${d.discount_percent !== null ? ` <small>(−${d.discount_percent}%)</small>` : ""}</div>
      <h2>Why</h2><ul>${d.reasons.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>
      ${d.tips.length ? `<h2>Tips</h2><ul>${d.tips.map((t) => `<li>${esc(t)}</li>`).join("")}</ul>` : ""}
      ${d.alternatives.length ? `<h2>Also check</h2><ul>${d.alternatives.map((a) => `<li><strong>${esc(a.retailer)}</strong>: ${esc(a.why)}</li>`).join("")}</ul>` : ""}
      <div class="hint">Confidence ${(d.confidence * 100).toFixed(0)}% · ${esc(d.product.category)}</div>
    </div>`;
  $("result").hidden = false;
}

// ---------- lowest price online ----------
let lastDeal = null; // { data, pageUrl } from the most recent valid verdict

function setPriceStatus(html, cls = "") {
  $("price-status").innerHTML = cls ? `<span class="${cls}">${html}</span>` : html;
}

function renderOffers(d, pagePrice, pageCurrency) {
  const low = d.lowest_offer_index !== null ? d.offers[d.lowest_offer_index] : null;
  const link = (o) => `<a href="${esc(o.url)}" target="_blank" rel="noopener noreferrer">${esc(o.retailer)}</a>`;
  let html = "";
  if (low) {
    const save = d.savings_vs_page;
    const saveTxt = save === null ? "" : save > 0 ? ` — <strong>${money(save, low.currency)} less</strong> than this page` : save < 0 ? ` — this page is ${money(-save, low.currency)} cheaper` : " — same as this page";
    const tooCheap = pagePrice != null && low.currency === pageCurrency && low.price < 0.35 * pagePrice;
    html += `<div class="lowest"><div class="price">${money(low.price, low.currency)}</div>at ${link(low)}${saveTxt}<div class="hint">${esc(low.title)}</div>${
      tooCheap ? `<p class="warn">This is under a third of this page's price. Check that it's the same item and that the price isn't a delivery charge, a monthly payment or a misread.</p>` : ""
    }</div>`;
  } else {
    html += `<p class="warn">No new item on a retailer's own page was found${pagePrice != null ? ` below ${money(pagePrice, pageCurrency)}` : ""}.</p>`;
  }
  if (d.offers.length) {
    html += `<table class="offers">${d.offers
      .map((o, i) => `<tr class="${i === d.lowest_offer_index ? "low" : ""}"><td>${link(o)}<div class="tag">${esc(o.condition)}${o.source === "article_or_aggregator" ? " · seen in an article (lead only)" : ""}${o.in_stock === false ? " · out of stock" : ""}</div></td><td class="p">${money(o.price, o.currency)}</td></tr>`)
      .join("")}</table>`;
  }
  if (d.notes.length) html += `<ul class="hint">${d.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>`;
  html += `<p class="hint">Prices come from search results and can be out of date; check the store before buying.</p>`;
  $("price-result").innerHTML = html;
}

async function runPriceSearch(client, s, signal) {
  const { data, pageUrl } = lastDeal;
  $("price-btn").hidden = true;
  $("price-wrap").hidden = false;
  $("searches").innerHTML = "";
  $("price-result").innerHTML = "";
  $("price-stream").textContent = "";
  $("price-stream").hidden = true;
  const out = await findLowestPrice(client, {
    product: data.product,
    pagePrice: data.listed_price.amount,
    pageCurrency: data.listed_price.currency,
    pageUrl,
    model: s.model,
    effort: s.effort,
    signal,
    onSearch: (q) => { $("searches").insertAdjacentHTML("beforeend", `<li>Searched: ${esc(q)}</li>`); },
    onText: (delta) => { $("price-stream").hidden = false; $("price-stream").textContent += delta; $("price-stream").scrollTop = 1e9; },
    onStatus: (status, info = {}) => {
      if (status === "requesting") setPriceStatus("Searching the web…");
      else if (status === "searching") setPriceStatus("Searching the web…");
      else if (status === "reading") setPriceStatus("Reading search results…");
      else if (status === "thinking") setPriceStatus(`Comparing offers… (attempt ${info.attempt})`);
      else if (status === "invalid" && info.attempt === 1) {
        setPriceStatus(`<span class="warn">Reply failed ${esc(info.stage)} validation — retrying once with the errors:</span><ul>${info.errors.map((e) => `<li>${esc(e)}</li>`).join("")}</ul>`);
        $("price-stream").textContent = "";
      } else if (status === "valid") setPriceStatus(`Valid JSON on attempt ${info.attempt}.`, "ok");
    },
  });
  if (out.ok) {
    $("price-stream").hidden = true;
    renderOffers(out.data, data.listed_price.amount, data.listed_price.currency);
  } else {
    setPriceStatus(`No valid price list after ${out.attempts} attempt(s):<ul>${out.errors.map((e) => `<li>${esc(e)}</li>`).join("")}</ul>`, "err");
  }
  if (out.searchErrors?.length) {
    $("price-result").insertAdjacentHTML("beforeend", `<p class="warn">Some searches failed: ${esc([...new Set(out.searchErrors)].join(", "))}.</p>`);
  }
  return out;
}

const fmtMetrics = (label, out, extra = "") =>
  `${label}: ${out.modelUsed} · ${(out.latencyMs / 1000).toFixed(2)} s · first text ${out.ttftMs ? (out.ttftMs / 1000).toFixed(2) + " s" : "—"} · ` +
  `${out.usage.input_tokens} in / ${out.usage.output_tokens} out tokens${extra} · $${out.costUSD.toFixed(4)}`;

function handleError(e, s, setter) {
  if (e instanceof Anthropic.APIUserAbortError) setter("Stopped.", "warn");
  else if (e instanceof Anthropic.AuthenticationError) {
    $("settings").open = true;
    setter(`Anthropic rejected the API key (401). The panel has ${describeKey(s.apiKey)}. Paste the full key again in Settings and press Check key.`, "err");
  } else if (e instanceof Anthropic.RateLimitError) setter("Rate limited (429). Wait a moment and try again.", "err");
  else if (e instanceof Anthropic.APIError) setter(`API error ${e.status ?? ""}: ${esc(e.message)}`, "err");
  else setter(`Error: ${esc(e.message)}`, "err");
}

function startBusy() {
  controller = new AbortController();
  $("find").disabled = true;
  $("price-btn").disabled = true;
  $("stop").hidden = false;
  return controller.signal;
}
function endBusy() {
  $("find").disabled = false;
  $("price-btn").disabled = false;
  $("stop").hidden = true;
  controller = null;
}

$("price-btn").addEventListener("click", async () => {
  const s = await saveSettings();
  if (!lastDeal || !s.apiKey) return;
  const client = new Anthropic({ apiKey: s.apiKey, dangerouslyAllowBrowser: true });
  const signal = startBusy();
  try {
    const out = await runPriceSearch(client, s, signal);
    $("metrics").insertAdjacentHTML("beforeend", `<div>${esc(fmtMetrics("Price search", out, ` · ${out.usage.web_search_requests} searches`))}</div>`);
  } catch (e) {
    handleError(e, s, setPriceStatus);
  } finally {
    endBusy();
  }
});

// ---------- main action ----------
$("stop").addEventListener("click", () => controller?.abort());

// Reading the page needs host access. activeTab only covers the moment the
// toolbar icon is clicked, not clicks inside the side panel, so ask once
// (optional permission, revocable in chrome://extensions). Must run first,
// while the click still counts as a user gesture.
const WEB_ORIGINS = { origins: ["https://*/*", "http://*/*"] };
async function ensureSiteAccess() {
  if (await chrome.permissions.contains(WEB_ORIGINS)) return true;
  return chrome.permissions.request(WEB_ORIGINS);
}

$("find").addEventListener("click", async () => {
  let granted = false;
  try { granted = await ensureSiteAccess(); } catch (e) { console.error(e); }
  if (!granted) {
    return setStatus("Deal Finder needs permission to read web pages. Click the button again and choose Allow; it only reads the page when you press Find.", "err");
  }
  const s = await saveSettings(); // uses whatever is in the form, saved or not
  if (!s.apiKey) {
    $("settings").open = true;
    $("api-key").focus();
    return setStatus("Paste your Anthropic API key in Settings (above), then press Find again.", "err");
  }

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !/^https?:/.test(tab.url || "")) {
    return setStatus("Open a product page (http/https) first. Chrome doesn't let extensions read chrome:// pages, the Web Store, or the PDF viewer.", "err");
  }
  let page;
  try {
    const [{ result }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: scrapePage, args: [MAX_PAGE_CHARS] });
    page = result;
  } catch (e) {
    return setStatus(`Can't read this page: ${esc(e.message)}`, "err");
  }

  const client = new Anthropic({ apiKey: s.apiKey, dangerouslyAllowBrowser: true });
  const signal = startBusy();
  lastDeal = null;
  $("result").hidden = true;
  $("price-wrap").hidden = true;
  $("price-btn").hidden = true;
  $("metrics").innerHTML = "";
  $("stream").textContent = "";
  $("stream-wrap").hidden = false;
  const note = page.truncated ? ` <span class="warn">(page text cut to ${MAX_PAGE_CHARS.toLocaleString()} characters)</span>` : "";

  let step = "deal";
  try {
    const out = await findDeal(client, {
      pageText: page.text,
      pageUrl: page.url,
      model: s.model,
      effort: s.effort,
      signal,
      onText: (delta) => { $("stream").textContent += delta; $("stream").scrollTop = 1e9; },
      onStatus: (status, info = {}) => {
        if (status === "requesting") setStatus(`Sending page to ${esc(s.model)}…${note}`);
        else if (status === "thinking") setStatus(`Thinking… (attempt ${info.attempt})${note}`);
        else if (status === "streaming") $("stream-title").textContent = `Streaming reply (attempt ${info.attempt})`;
        else if (status === "invalid" && info.attempt === 1) {
          setStatus(`<span class="warn">Reply failed ${esc(info.stage)} validation — retrying once with the errors:</span><ul>${info.errors.map((e) => `<li>${esc(e)}</li>`).join("")}</ul>`);
          $("stream").textContent = "";
        } else if (status === "valid") setStatus(`Valid JSON on attempt ${info.attempt}.`, "ok");
      },
    });
    $("metrics").innerHTML = `<div>${esc(fmtMetrics("Verdict", out))}</div>`;

    if (!out.ok) {
      return setStatus(`No valid reply after ${out.attempts} attempt(s):<ul>${out.errors.map((e) => `<li>${esc(e)}</li>`).join("")}</ul>`, "err");
    }
    renderResult(out.data);
    $("stream-wrap").hidden = true;
    lastDeal = { data: out.data, pageUrl: page.url };

    if (s.searchWeb) {
      step = "price";
      const p = await runPriceSearch(client, s, signal);
      $("metrics").insertAdjacentHTML("beforeend", `<div>${esc(fmtMetrics("Price search", p, ` · ${p.usage.web_search_requests} searches`))}</div>`);
    } else {
      $("price-btn").hidden = false;
    }
  } catch (e) {
    handleError(e, s, step === "price" ? setPriceStatus : setStatus);
    if (step === "price" && lastDeal) $("price-btn").hidden = false;
  } finally {
    endBusy();
  }
});

initSettings();
