#!/usr/bin/env node
/**
 * Advance the broker-marked series in the price cache, one end-of-day price at
 * a time, straight from Interactive Brokers.
 *
 * WHY THIS EXISTS
 * ---------------
 * An option contract has no price feed in this project (see "broker marks" in
 * scripts/import-ib.mjs). Its price is the broker's own end-of-day valuation:
 * position value / (quantity x multiplier). The importer writes one such mark
 * per statement it is given, which only happens when someone runs it. This
 * script is the unattended half: it asks the Flex Web Service for one day at a
 * time, takes the mark for every contract the price cache already tracks, and
 * appends it. It is what the nightly GitHub Action runs.
 *
 * WHAT IT MUST NEVER DO
 * ---------------------
 * The repository is public, and so are its Action logs and artifacts. A Flex
 * report contains quantities, values and the account number. So:
 *   - the report is held in memory only, never written anywhere;
 *   - nothing derived from it is printed except ticker symbols and dates;
 *   - the only number that leaves is the per-share price, rounded to the cent
 *     (a market price; the two numbers it is divided out of stay behind);
 *   - no URL is ever printed (the token travels in the query string), and no
 *     part of a response body is echoed, not even on an error.
 *
 * A day IBKR has not finalised yet answers "statement is not available" and is
 * simply asked for again on the next run; a day is only recorded when the
 * report's positions are dated that very day.
 *
 * It extends the series the cache already marks `source: "broker"`, and only
 * contracts still held set which days are asked for. A contract that
 * scripts/ib-symbol-map.json sends to an OCC-style ticker but that has no
 * series yet gets one the first time it shows up in a report — that is how
 * `--day <trade date>` supplies the trade-date price the importer insists on.
 * The mapping itself is still decided in the importer's symbol map.
 *
 * The day a tracked contract is no longer held it gets one flat closing bar
 * and is flagged `closed`, so the exit entry has a priced day to land on.
 *
 * USAGE
 *   node scripts/ibkr-marks.mjs              # advance to yesterday, write the cache
 *   node scripts/ibkr-marks.mjs --dry-run    # same requests, writes nothing
 *   node scripts/ibkr-marks.mjs --day 2026-11-25 [--day ...] --dry-run
 *                                            # ask for specific days (diagnostics)
 *
 * Credentials: IBKR_FLEX_TOKEN and IBKR_FLEX_QUERY_ID from the environment
 * (repository secrets in CI), else from private/ibkr.env.
 *
 * EXIT CODES
 *   0  done, or nothing to do, or the broker was not ready (try again later)
 *   3  the broker refused the credentials (expired / invalid token, IP
 *      restriction, bad query), or nothing has come back for over a week.
 *      Marks gathered before the refusal are still written. The workflow
 *      turns this into a failed run so it is noticed: otherwise the contract
 *      would simply sit flat on the page for ever.
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isUsTradingDay } from './us-market-calendar.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..');
const PRICES = join(REPO, 'src/data/prices.json');
const SYMBOL_MAP = join(HERE, 'ib-symbol-map.json');
const ENV_FILE = join(REPO, 'private/ibkr.env');

const argv = process.argv.slice(2);
const DRY = argv.includes('--dry-run');
const DAYS_ARG = argv.flatMap((a, i) => (a === '--day' && argv[i + 1] ? [argv[i + 1]] : []));

const BROKER = 'broker';
/** Days requested per run. One is normal; more only after an outage. */
const MAX_DAYS = 8;
/** IBKR allows 10 requests a minute per token and a day costs at least two. */
const DAY_GAP_MS = 13_000;
const REQUEST_GAP_MS = 1_200;
const MAX_WAIT_MS = 150_000;

// Overridable (same names as scripts/ibkr-flex-mcp.py) so the protocol can be
// exercised against a local stand-in. Nothing sets these in the workflow.
const SEND_URL = process.env.IBKR_FLEX_SEND_URL || 'https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService/SendRequest';
const GET_URL = process.env.IBKR_FLEX_GET_URL || 'https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService/GetStatement';
const UA = 'blog-portfolio-log/1.0 (+ibkr-marks)';

// IBKR's documented Flex Web Service error codes, grouped by what to do.
const RETRY_LATER = new Set(['1001', '1004', '1005', '1006', '1007', '1008', '1009', '1019', '1021']);
const THROTTLED = new Set(['1018']);
const NOT_AVAILABLE = new Set(['1003']);
const CREDENTIALS = {
  1011: 'the Flex service account is inactive',
  1012: 'the Flex token has expired',
  1013: 'the request was refused by the token\'s IP restriction',
  1014: 'the Flex query id is not valid',
  1015: 'the Flex token is not valid',
  1016: 'the account is not valid for this token',
  // What a malformed token or query id gets (a secret pasted with a stray
  // character, say). The dates are generated here, so it is not those.
  1020: 'the request could not be validated — check the token and query id',
};
/** With no progress, this many calendar days behind is no longer "not ready yet". */
const STALE_DAYS = 7;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CI = !!process.env.GITHUB_ACTIONS;
/** A warning the Actions UI surfaces on the run; plain text elsewhere. */
const warn = (msg) => console.log(CI ? `::warning title=IBKR marks::${msg}` : `! ${msg}`);
const fail = (msg) => console.log(CI ? `::error title=IBKR marks::${msg}` : `!! ${msg}`);

// ------------------------------------------------------------------ config
function credentials() {
  const env = { ...process.env };
  if ((!env.IBKR_FLEX_TOKEN || !env.IBKR_FLEX_QUERY_ID) && existsSync(ENV_FILE)) {
    for (const raw of readFileSync(ENV_FILE, 'utf8').split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('#') || !line.includes('=')) continue;
      const i = line.indexOf('=');
      const key = line.slice(0, i).trim();
      const value = line.slice(i + 1).trim().replace(/^["']|["']$/g, '');
      if (key && !env[key]) env[key] = value;
    }
  }
  return { token: (env.IBKR_FLEX_TOKEN ?? '').trim(), queryId: (env.IBKR_FLEX_QUERY_ID ?? '').trim() };
}

// ---------------------------------------------------------------- calendar
const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (isoDay, n) => {
  const d = new Date(`${isoDay}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return iso(d);
};
const compact = (isoDay) => isoDay.replaceAll('-', '');
/** `20261127` or `2026-11-27`, and a real calendar day — anything else is not a date. */
const flexDate = (s) => {
  const m = String(s ?? '').trim().match(/^(\d{4})-?(\d{2})-?(\d{2})$/);
  if (!m) return null;
  const day = `${m[1]}-${m[2]}-${m[3]}`;
  const t = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(t) && iso(new Date(t)) === day ? day : null;
};

// ------------------------------------------------------------ flex protocol
class FlexError extends Error {
  constructor(code, kind) {
    super(code ? `Flex ${code}` : kind);
    this.code = code ?? null;
    this.kind = kind; // 'credentials' | 'not-ready' | 'not-available' | 'throttled' | 'protocol' | 'http'
  }
}

const XML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decodeXml = (s) =>
  s.replace(/&(?:(amp|lt|gt|quot|apos)|#(\d+)|#x([0-9a-fA-F]+));/g, (whole, name, dec, hex) => {
    if (name) return XML_ENTITIES[name];
    const cp = parseInt(dec ?? hex, dec ? 10 : 16);
    return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : whole; // never throw on a bad reference
  });

/** The small `<FlexStatementResponse>` envelope; null when `text` is a report. */
function parseStatus(text) {
  if (!text.trimStart().slice(0, 200).includes('<FlexStatementResponse')) return null;
  const field = (name) => {
    const m = text.match(new RegExp(`<${name}>([^<]*)</${name}>`, 'i'));
    return m ? decodeXml(m[1].trim()) : '';
  };
  // Flex error codes are short numbers. Anything else in that field is not
  // one, and since the code is the only part of a response this script ever
  // prints, nothing but digits is allowed through.
  const rawCode = field('ErrorCode');
  return {
    ok: field('Status').toLowerCase() === 'success' && !rawCode,
    reference: field('ReferenceCode') || null,
    url: field('Url') || null,
    code: /^\d{3,5}$/.test(rawCode) ? rawCode : null,
  };
}

function kindOf(code) {
  if (Object.hasOwn(CREDENTIALS, code)) return 'credentials';
  if (RETRY_LATER.has(code)) return 'not-ready';
  if (NOT_AVAILABLE.has(code)) return 'not-available';
  if (THROTTLED.has(code)) return 'throttled';
  return 'protocol';
}

let lastRequestAt = 0;
async function get(base, params) {
  const wait = lastRequestAt + REQUEST_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastRequestAt = Date.now();
  let res;
  try {
    res = await fetch(`${base}?${new URLSearchParams(params)}`, {
      headers: { 'User-Agent': UA },
      redirect: 'error', // a redirect would carry the token to wherever it points
      signal: AbortSignal.timeout(60_000),
    });
  } catch {
    // The underlying error message can contain the URL, and the URL the token.
    throw new FlexError(null, 'http');
  }
  if (!res.ok) throw new FlexError(null, 'http');
  return res.text();
}

/** Only ever send the token to IBKR, and only over TLS. */
function trustedGetUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'https:' && u.hostname.endsWith('.interactivebrokers.com')) return `${u.origin}${u.pathname}`;
  } catch { /* fall through */ }
  return GET_URL;
}

/** Two-step download: SendRequest, then poll GetStatement until the report is ready. */
async function flexDownload({ token, queryId }, day) {
  const sent = parseStatus(await get(SEND_URL, { v: '3', t: token, q: queryId, fd: compact(day), td: compact(day) }));
  if (!sent) throw new FlexError(null, 'protocol');
  if (!sent.ok || !sent.reference || !/^[\w-]{1,64}$/.test(sent.reference)) throw new FlexError(sent.code, sent.code ? kindOf(sent.code) : 'protocol');

  let getUrl = sent.url ? trustedGetUrl(sent.url) : GET_URL;
  const delays = [3, 5, 10, 15, 20, 30];
  let waited = 0;
  for (let attempt = 0; ; attempt++) {
    let text;
    try {
      text = await get(getUrl, { v: '3', t: token, q: sent.reference });
    } catch (e) {
      // IBKR sometimes points at a sibling host (gdcdyn) that does not always
      // resolve. The documented host serves the same reference code.
      if (e.kind !== 'http' || getUrl === GET_URL) throw e;
      getUrl = GET_URL;
      text = await get(getUrl, { v: '3', t: token, q: sent.reference });
    }
    const st = parseStatus(text);
    if (!st) {
      if (!text.trimStart().startsWith('<FlexQueryResponse')) throw new FlexError(null, 'protocol');
      return text;
    }
    const kind = st.code ? kindOf(st.code) : 'protocol';
    if (kind !== 'not-ready' && kind !== 'throttled') throw new FlexError(st.code, kind);
    const delay = Math.max(delays[Math.min(attempt, delays.length - 1)], kind === 'throttled' ? 30 : 0) * 1000;
    if (waited + delay > MAX_WAIT_MS) throw new FlexError(st.code, kind);
    await sleep(delay);
    waited += delay;
  }
}

// ------------------------------------------------------------------ report
/**
 * Every open position in the report, as `{symbol, category, qty, value,
 * currency, multiplier, reportDate}`. Summary rows when the query has them,
 * otherwise the lots added up — same rule as the importer.
 */
function openPositions(xml) {
  const tagRe = /<OpenPosition((?:\s+[\w.:-]+\s*=\s*"[^"]*")*)\s*\/?>/g;
  const attrRe = /([\w.:-]+)\s*=\s*"([^"]*)"/g;
  const summary = [], lots = [];
  let m;
  while ((m = tagRe.exec(xml))) {
    const a = {};
    let am;
    while ((am = attrRe.exec(m[1]))) a[am[1]] = decodeXml(am[2]);
    (a.levelOfDetail === 'LOT' ? lots : summary).push(a);
  }
  const rows = new Map();
  for (const a of summary.length ? summary : lots) {
    const key = `${a.symbol}|${a.reportDate}`;
    const prev = rows.get(key);
    const qty = Number(a.position), value = Number(a.positionValue);
    if (prev) { prev.qty += qty; prev.value += value; continue; }
    rows.set(key, {
      symbol: a.symbol ?? '',
      category: a.assetCategory ?? '',
      qty,
      value,
      currency: /^[A-Z]{3}$/.test(a.currency ?? '') ? a.currency : 'USD',
      multiplier: Number(a.multiplier),
      reportDate: flexDate(a.reportDate),
    });
  }
  return [...rows.values()];
}

const OPTION_CATEGORIES = new Set(['OPT', 'FOP']);

/** The per-share price of one option position, to the cent; null if unusable. */
function markOf(pos) {
  if (!OPTION_CATEGORIES.has(pos.category)) return null;
  const shares = pos.qty * (pos.multiplier > 0 ? pos.multiplier : 100);
  if (!Number.isFinite(pos.value) || !Number.isFinite(shares) || shares === 0) return null;
  const px = Math.round((pos.value / shares) * 100) / 100;
  return px > 0 ? px : null;
}

// -------------------------------------------------------------------- main
if (!existsSync(PRICES)) {
  console.log('No price cache yet — nothing to advance.');
  process.exit(0);
}
const cache = JSON.parse(readFileSync(PRICES, 'utf8'));
cache.series ??= {};
const tracked = Object.values(cache.series).filter((s) => s?.source === BROKER && s.dates?.length);
if (!tracked.length && !DAYS_ARG.length) {
  console.log('No broker-marked series in the price cache — nothing to advance.');
  process.exit(0);
}

// broker symbol -> cache ticker: every tracked series, plus any contract the
// symbol map sends to an OCC-style ticker. The second kind has no series yet;
// its first mark starts one (this is how a newly mapped contract gets the
// trade-date price the importer insists on).
const OCC_CONTRACT = /^[A-Z]{1,6}\d{6}[CP]\d{8}$/;
const symbolMap = existsSync(SYMBOL_MAP) ? JSON.parse(readFileSync(SYMBOL_MAP, 'utf8')) : {};
const trackedTickers = new Set(tracked.map((s) => s.symbol));
const tickerOf = new Map();
for (const [ibSymbol, ticker] of Object.entries(symbolMap)) {
  if (typeof ticker !== 'string') continue;
  if (trackedTickers.has(ticker) || OCC_CONTRACT.test(ticker)) tickerOf.set(ibSymbol, ticker);
}

/** A series has been read through `checkedThrough`, or at least its last mark. */
const readThrough = (s) => (s.checkedThrough && s.checkedThrough > s.dates.at(-1) ? s.checkedThrough : s.dates.at(-1));
const open = () => tracked.filter((s) => !s.closed && s.dates.length);

const yesterday = addDays(iso(new Date()), -1);
let days;
if (DAYS_ARG.length) {
  days = DAYS_ARG.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
} else {
  // Only contracts still held set the pace. A closed one keeps its old last
  // bar for ever, and starting from there would spend every run's quota on
  // months nobody needs while the live contract waits.
  if (!open().length) {
    console.log('Every broker-marked contract is closed — nothing to advance.');
    process.exit(0);
  }
  const from = open().map(readThrough).sort()[0];
  days = [];
  // Trading days only. IBKR answers for a holiday too, with every price
  // carried forward; a bar there would put a day nothing traded on into the
  // return engine's calendar.
  for (let d = addDays(from, 1); d <= yesterday; d = addDays(d, 1)) if (isUsTradingDay(d)) days.push(d);
}
if (!days.length) {
  console.log(`Broker marks are current (read through ${open().map(readThrough).sort()[0] ?? 'the requested days'}).`);
  process.exit(0);
}
let capped = false;
if (days.length > MAX_DAYS) {
  capped = true;
  console.log(`${days.length} days outstanding; taking the oldest ${MAX_DAYS} this run, the rest next time: ${days.slice(MAX_DAYS).join(', ')}`);
  days = days.slice(0, MAX_DAYS);
}

const creds = credentials();
if (!creds.token || !creds.queryId) {
  warn('IBKR_FLEX_TOKEN / IBKR_FLEX_QUERY_ID are not set, so option marks were not advanced.');
  process.exit(0);
}

console.log(`Tracking ${[...trackedTickers].join(', ') || '(nothing yet)'}; asking IBKR for ${days.join(', ')}`);

const settled = []; // [{ day, held: Map<ticker, price> }] for every day IBKR returned positions for
const currencyOf = new Map();
let refused = null;

for (const [i, day] of days.entries()) {
  if (i) await sleep(DAY_GAP_MS);
  let xml;
  try {
    xml = await flexDownload(creds, day);
  } catch (e) {
    if (e.kind === 'credentials') {
      refused = e.code;
      fail(`IBKR refused the request (Flex ${e.code}: ${CREDENTIALS[e.code]}). Renew it in Client Portal > Performance & Reports > Flex Queries and update the repository secrets.`);
      break;
    }
    if (e.kind === 'not-available') { console.log(`  ${day}  no statement (Flex ${e.code})`); continue; }
    if (e.kind === 'not-ready' || e.kind === 'throttled') {
      warn(`${day}: IBKR was not ready (Flex ${e.code}); it will be picked up on the next run.`);
      break;
    }
    warn(`${day}: the request did not complete (${e.code ? `Flex ${e.code}` : e.kind}); it will be retried on the next run.`);
    break;
  }

  // A report for a day that is not final yet, or was not a business day, comes
  // back carrying an earlier day's positions. Only positions dated the day
  // that was asked for count — otherwise yesterday's price would be stamped
  // onto today and never corrected.
  let all;
  try {
    all = openPositions(xml);
  } catch {
    // Whatever went wrong, its message could quote the report. Say nothing of it.
    warn(`${day}: the report could not be read; it will be retried on the next run.`);
    break;
  }
  xml = null;
  const positions = all.filter((p) => p.reportDate === day);
  if (!positions.length) {
    const dated = [...new Set(all.map((p) => p.reportDate).filter(Boolean))].sort().join(', ');
    console.log(`  ${day}  no positions dated that day (holiday, or not final yet)${dated ? ` — the report carried ${dated}` : ''}`);
    continue;
  }

  const held = new Map();
  const present = new Set(); // in the report, priced or not
  for (const pos of positions) {
    const ticker = tickerOf.get(pos.symbol);
    if (!ticker || !OPTION_CATEGORIES.has(pos.category)) continue;
    present.add(ticker);
    const px = markOf(pos);
    if (px == null) continue;
    held.set(ticker, px);
    currencyOf.set(ticker, pos.currency);
  }
  settled.push({ day, held, present });
  console.log(`  ${day}  ${held.size ? `read ${[...held.keys()].join(', ')}` : 'no tracked contract held'}`);
}

// ---- merge ---------------------------------------------------------------
/**
 * Per series, day by day:
 *   held      -> that day's price. (Re)opens the series if it had been closed.
 *   not held  -> the first such day gets a CLOSING BAR that repeats the last
 *                price, and the series is flagged `closed`. The return engine
 *                applies a decision on the first priced day on or after its
 *                date; with no bar on the day the contract was sold, the exit
 *                entry would have nothing to land on and the position would
 *                stay on the page for ever. The bar is flat, so the sale day's
 *                own move is not in the record — the sale price is a price
 *                received, and those never leave the statement.
 *                Later days only move `checkedThrough`, so they are not asked
 *                for again.
 * Days that came back empty before a day that did not were holidays this
 * file's calendar does not know; they are final too. Days after the last
 * settled one stay open for the next run.
 */
const settledThrough = settled.at(-1)?.day ?? null;
const written = [];
let changed = false;
// A mapped contract seen for the first time starts its own series.
for (const { held } of settled) {
  for (const ticker of held.keys()) {
    if (cache.series[ticker]?.source === BROKER) continue;
    const fresh = { symbol: ticker, name: ticker, currency: currencyOf.get(ticker) ?? 'USD', instrumentType: 'OPTION', source: BROKER, dates: [], adjClose: [] };
    cache.series[ticker] = fresh;
    tracked.push(fresh);
  }
}
for (const s of tracked) {
  const points = new Map(s.dates.map((d, i) => [d, s.adjClose[i]]));
  const lastDate = () => [...points.keys()].sort().at(-1);
  for (const { day, held, present } of settled) {
    if (held.has(s.symbol)) {
      const px = held.get(s.symbol);
      if (points.get(day) !== px) { points.set(day, px); changed = true; written.push(`${s.symbol} ${day} = ${px}`); }
      // Held again AFTER its closing bar: reopened. (A day before the closing
      // bar, fetched with --day, says nothing about that.)
      if (s.closed && day > s.closed) { delete s.closed; changed = true; }
    } else if (present.has(s.symbol)) {
      // Still held, but the report gives no usable value for it: no bar, and
      // certainly not a closing one.
    } else if (!DAYS_ARG.length && !s.closed && day > lastDate()) {
      points.set(day, points.get(lastDate()));
      s.closed = day;
      changed = true;
      written.push(`${s.symbol} ${day} closing bar (no longer held)`);
    }
  }
  const dates = [...points.keys()].sort();
  s.dates = dates;
  s.adjClose = dates.map((d) => points.get(d));
  if (!dates.length) continue;
  if (!DAYS_ARG.length && settledThrough && settledThrough > readThrough(s)) {
    s.checkedThrough = settledThrough;
    changed = true;
  }
  if (s.checkedThrough && s.checkedThrough <= s.dates.at(-1)) delete s.checkedThrough;
}

if (!changed) console.log('Nothing new.');
else if (DRY) {
  // Market prices, to the cent: the same numbers that would be committed.
  for (const line of written) console.log(`  would set ${line}`);
  console.log('Dry run — not writing.');
}
else {
  const sorted = {};
  for (const k of Object.keys(cache.series).sort()) sorted[k] = cache.series[k];
  writeFileSync(PRICES, JSON.stringify({ ...cache, series: sorted }, null, 0) + '\n');
  console.log(`Wrote ${PRICES}`);
}

// Transient answers are retried quietly, but not for ever: a week without a
// single day coming back means something is wrong that a retry will not fix.
let stuck = false;
if (!refused && !settledThrough && !DAYS_ARG.length && !capped && open().length) {
  const behind = Math.round((Date.parse(yesterday) - Date.parse(open().map(readThrough).sort()[0])) / 86_400_000);
  if (behind > STALE_DAYS) {
    stuck = true;
    fail(`Option marks are ${behind} days behind and IBKR returned nothing again. Check the Flex query and token in Client Portal.`);
  }
}
process.exit(refused || stuck ? 3 : 0);
