#!/usr/bin/env node
/**
 * Turn Interactive Brokers *Activity Statement* CSVs — or *Activity Flex
 * Query* XML reports fetched through the Flex Web Service — into weight-based
 * decision log entries.
 *
 * WHAT GOES IN vs WHAT COMES OUT
 * ------------------------------
 * In: your activity statements, which contain share counts, cost basis,
 * position values, your name and your account number. All private. Keep them
 * in `private/` — it is gitignored. Two formats are accepted and may be mixed:
 *   - the CSV you download by hand from Client Portal (Statements > Activity)
 *   - the XML a Flex Web Service query returns (see scripts/ibkr-flex-mcp.py,
 *     which Claude Code calls to pull these on demand)
 *
 * Out: weights — and, for option contracts only, the broker's end-of-day price
 * per share, which goes into the price cache because no public feed here
 * carries a per-contract history (see "broker marks" below). That is a market
 * price, the same number a quote page shows, rounded to the cent. No quantity,
 * no price PAID, no position value, no account id ever reaches a file this
 * script writes. That asymmetry is the point: the published log describes the
 * shape of the book, never its size.
 *
 * WHY ACTIVITY STATEMENTS AND NOT THE TRADE EXPORT
 * ------------------------------------------------
 * A weight is value_i / sum_j value_j, so it needs *every* holding on the day
 * it is computed. A trade list alone cannot supply that: positions transferred
 * in from another broker never appear as a purchase, so reconstructing from
 * trades silently produces wrong weights. Activity statements carry the
 * Transfers and Open Positions sections that close the gap, and their
 * period-end snapshots let this script *prove* the reconstruction is right
 * instead of assuming it.
 *
 * They also report IB's own time-weighted return per period, which is used
 * here as an independent check on the site's return engine.
 *
 * USAGE
 *   node scripts/import-ib.mjs private/*.csv private/*.xml   # inspect + verify
 *   node scripts/import-ib.mjs private/* --write             # emit draft entries
 *   node scripts/import-ib.mjs private/* --map-suggest       # print a symbol map
 *
 *   --write         Write draft entries to src/content/portfolio/.
 *   --reweigh       Update the weights of entries already on disk, in place
 *                   (weight lines only; text and every other field untouched,
 *                   and nothing else is written — not even the price cache).
 *   --map-suggest   Print a scripts/ib-symbol-map.json skeleton and exit.
 *   --map <json>    Symbol map (default scripts/ib-symbol-map.json).
 *   --prices <json> Price cache (default src/data/prices.json).
 *   --force         Emit entries even when verification failed.
 *   --show-quantities  Print share counts in mismatch messages (off by default:
 *                   this output is not only read by you).
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isUsTradingDay } from './us-market-calendar.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..');

// --------------------------------------------------------------- csv reader
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false; }
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n') { row.push(field); if (row.some((f) => f !== '')) rows.push(row); row = []; field = ''; }
    else if (ch !== '\r') field += ch;
  }
  row.push(field);
  if (row.some((f) => f !== '')) rows.push(row);
  return rows;
}

/**
 * An activity statement is many tables stacked in one file. Column 0 is the
 * section name and column 1 is the row kind; a section may restart with a new
 * Header row when the columns change (Trades does this between Stocks and
 * Forex), so the active header is tracked per section.
 */
function readStatement(text) {
  const rows = parseCsv(text);
  const headers = new Map();
  const out = new Map();
  for (const r of rows) {
    const section = (r[0] ?? '').replace(/^﻿/, '').trim();
    const kind = (r[1] ?? '').trim();
    if (!section) continue;
    if (kind === 'Header') { headers.set(section, r.slice(2).map((h) => h.trim())); continue; }
    if (kind !== 'Data') continue; // skip SubTotal / Total / Notes
    const header = headers.get(section);
    if (!header) continue;
    const rec = Object.fromEntries(header.map((h, i) => [h, (r[i + 2] ?? '').trim()]));
    if (!out.has(section)) out.set(section, []);
    out.get(section).push(rec);
  }
  return out;
}

// ------------------------------------------------------------- flex reader
/**
 * A Flex Web Service report is flat XML: every record is one element whose
 * attributes are the columns, and nothing has text content. That makes a
 * dependency-free parser a short regex, and lets this reader emit the same
 * `Map<section, records[]>` as `readStatement`, under the Activity Statement
 * column names, so nothing downstream knows which format a file came from.
 *
 * Attribute names follow IB's Activity Flex Query reference (they are the
 * camel-cased column names of the query editor): Trade/Order.dateTime,
 * Transfer.direction, OpenPosition.position, ChangeInNAV.twr, SecurityInfo.isin.
 */
const XML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decodeXml = (s) =>
  s.replace(/&(?:(amp|lt|gt|quot|apos)|#(\d+)|#x([0-9a-fA-F]+));/g, (_, name, dec, hex) =>
    name ? XML_ENTITIES[name] : String.fromCodePoint(parseInt(dec ?? hex, dec ? 10 : 16)));

/**
 * Flex date formatting is a per-query setting, so accept all of them:
 * `20240902;030128`, `2024-09-02;03:01:28`, `2024-09-02 03:01:28`, `20240902`.
 * Returns `[date, time]` with `time` null when the value has no time part.
 */
function splitFlexDateTime(s) {
  const digits = String(s ?? '').replace(/\D/g, '');
  if (digits.length < 8) return [null, null];
  const date = `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
  const t = digits.slice(8, 14);
  return [date, t.length === 6 ? `${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}` : null];
}
const flexDate = (s) => splitFlexDateTime(s)[0];

// Flex uses codes where the statement uses words. Only Forex is looked at
// downstream (it is cash, not a position); the rest is for the --map-suggest
// reference listing.
const FLEX_ASSET = {
  STK: 'Stocks', CASH: 'Forex', OPT: 'Equity and Index Options', FOP: 'Futures Options',
  FUT: 'Futures', FUND: 'Mutual Funds', BOND: 'Bonds', WAR: 'Warrants', CFD: 'CFDs',
  CRYPTO: 'Crypto', IOPT: 'Structured Products',
};
const flexAsset = (code) => FLEX_ASSET[code] ?? code ?? '';
const FLEX_TWR_IS_PERCENT = true;

function readFlex(text, label) {
  const out = new Map();
  const push = (section, rec) => {
    if (!out.has(section)) out.set(section, []);
    out.get(section).push(rec);
  };

  const tagRe = /<(\/?)([A-Za-z][\w.-]*)((?:\s+[\w.:-]+\s*=\s*"[^"]*")*)\s*\/?>/g;
  const attrRe = /([\w.:-]+)\s*=\s*"([^"]*)"/g;
  const statements = []; // {from, to, summary: [], lots: []}
  const orders = [], executions = [];
  let stmt = null, queryType = null;
  let m;
  while ((m = tagRe.exec(text))) {
    const [, closing, name, attrText] = m;
    if (closing) continue;
    const a = {};
    let am;
    while ((am = attrRe.exec(attrText))) a[am[1]] = decodeXml(am[2]);

    switch (name) {
      case 'FlexQueryResponse':
        queryType = a.type ?? null;
        break;
      case 'FlexStatement':
        stmt = { from: flexDate(a.fromDate), to: flexDate(a.toDate), summary: [], lots: [] };
        statements.push(stmt);
        break;
      case 'AccountInformation':
        if (a.currency) push('Account Information', { 'Field Name': 'Base Currency', 'Field Value': a.currency });
        break;
      case 'ChangeInNAV':
        if (a.twr) {
          // IB writes twr as a percentage figure without the sign: a real
          // one-day export shows twr="0.050688891" beside NAV figures that move
          // 0.05%, so 0.0507% — not a 5% fraction. The statement CSV writes
          // "4.19%". If a real download ever disagrees with the CSV for the
          // same period by a factor of 100, flip FLEX_TWR_IS_PERCENT.
          const pct = FLEX_TWR_IS_PERCENT ? num(a.twr) : num(a.twr) * 100;
          push('Net Asset Value', { 'Time Weighted Rate of Return': `${pct}%` });
        }
        break;
      case 'SecurityInfo':
        push('Financial Instrument Information', {
          'Asset Category': flexAsset(a.assetCategory),
          Symbol: a.symbol ?? '',
          Description: a.description ?? '',
          Conid: a.conid ?? '',
          'Security ID': a.isin || a.securityID || '',
          'Listing Exch': a.listingExchange ?? '',
          Multiplier: a.multiplier ?? '',
        });
        break;
      case 'Transfer':
        push('Transfers', {
          'Asset Category': flexAsset(a.assetCategory),
          Currency: a.currency ?? '',
          Symbol: a.symbol ?? '',
          Date: flexDate(a.date ?? a.reportDate ?? a.dateTime) ?? '',
          Type: a.type ?? '',
          Direction: a.direction ?? '',
          Qty: a.quantity ?? '',
        });
        break;
      case 'Order': orders.push(a); break;
      case 'Trade': executions.push(a); break;
      case 'OpenPosition':
        if (stmt) (a.levelOfDetail === 'LOT' ? stmt.lots : stmt.summary).push(a);
        break;
      default: break;
    }
  }

  if (queryType && queryType !== 'AF') {
    console.log(`! ${label}: Flex query type is "${queryType}" — expected an Activity Flex Query (AF).`);
  }
  if (!statements.length) {
    console.log(`! ${label}: no FlexStatement in this file (an error response from the Flex service?).`);
    return out;
  }

  // Prefer order-level rows: they line up one-to-one with the statement CSV's
  // "Order" rows, so a hand-downloaded statement and a Flex report covering
  // the same days deduplicate cleanly. Executions split one order into fills.
  const rows = orders.length ? orders : executions;
  if (!orders.length && executions.length) {
    console.log(`! ${label}: Flex report has executions but no orders — enable "Orders" in the query's Trades section so overlapping statements deduplicate.`);
  }
  for (const a of rows) {
    const [date, time] = splitFlexDateTime(a.dateTime || `${a.tradeDate ?? ''};${a.tradeTime ?? ''}`);
    push('Trades', {
      DataDiscriminator: 'Order',
      'Asset Category': flexAsset(a.assetCategory),
      Currency: a.currency ?? '',
      Symbol: a.symbol ?? '',
      'Date/Time': date ? (time ? `${date}, ${time}` : date) : '',
      Quantity: a.quantity ?? '',
    });
  }

  // The snapshot is the open positions of the statement that runs furthest.
  const last = [...statements].sort((x, y) => ((x.to ?? '') < (y.to ?? '') ? -1 : 1)).pop();
  let positions = last.summary;
  if (!positions.length && last.lots.length) {
    const bySymbol = new Map();
    for (const a of last.lots) {
      const prev = bySymbol.get(a.symbol);
      const q = num(a.position), v = num(a.positionValue);
      bySymbol.set(a.symbol, prev
        ? { ...prev, position: prev.position + q, positionValue: prev.positionValue + v }
        : { ...a, position: q, positionValue: v });
    }
    positions = [...bySymbol.values()];
  }
  for (const a of positions) {
    push('Open Positions', {
      DataDiscriminator: 'Summary',
      'Asset Category': flexAsset(a.assetCategory),
      Currency: a.currency ?? '',
      Symbol: a.symbol ?? '',
      Quantity: String(a.position ?? ''),
      Value: String(a.positionValue ?? ''),
      // A period ending on a weekend still reports Friday's positions; this is
      // the day the valuation actually belongs to.
      'Report Date': flexDate(a.reportDate) ?? '',
    });
  }

  const from = statements.map((s) => s.from).filter(Boolean).sort()[0];
  const to = statements.map((s) => s.to).filter(Boolean).sort().pop();
  if (from && to) push('Statement', { 'Field Name': 'Period', 'Field Value': `${from} - ${to}` });
  return out;
}

const num = (s) => {
  const v = Number(String(s ?? '').replace(/,/g, ''));
  return Number.isFinite(v) ? v : NaN;
};
const dateOf = (s) => String(s ?? '').trim().split(',')[0].trim(); // "2025-01-31, 05:33:05" -> date

const MONTH_NAMES = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
];

/**
 * `August 11, 2026` -> `2026-08-11`, without going through `new Date(string)`.
 * That parses to LOCAL midnight, and `toISOString()` then shifts it back a day
 * anywhere east of UTC — which dated every statement snapshot one day early.
 * Harmless until a trade lands in the gap, then it reads as a position
 * mismatch against the broker.
 */
function parseLongDate(s) {
  const m = String(s ?? '').trim().match(/^([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})$/);
  if (!m) return null;
  const month = MONTH_NAMES.indexOf(m[1].toLowerCase());
  if (month < 0) return null;
  return `${m[3]}-${String(month + 1).padStart(2, '0')}-${m[2].padStart(2, '0')}`;
}

// ------------------------------------------------------------- symbol map
/**
 * IB reports the local symbol of the venue you traded on. The same fund on
 * SIX, Xetra and NASDAQ has three different IB symbols and three different
 * Yahoo tickers, so guessing is how you end up charting the wrong instrument.
 * Suggestions are derived from the listing exchange and must be confirmed
 * against the ISIN before use.
 */
const EXCHANGE_SUFFIX = {
  NASDAQ: '', NYSE: '', ARCA: '', AMEX: '', BATS: '', PINK: '', VALUE: '',
  IBIS: '.DE', IBIS2: '.DE', GETTEX: '.DE', SWB: '.DE',
  LSE: '.L', LSEETF: '.L',
  EBS: '.SW', SWX: '.SW',
  AEB: '.AS', SBF: '.PA', BVME: '.MI', BM: '.MC',
};

function suggestYahoo(info) {
  const suffix = EXCHANGE_SUFFIX[info.exchange];
  if (suffix === undefined) return null;
  return `${info.symbol}${suffix}`;
}

function loadSymbolMap(path) {
  const p = path ? resolve(path) : join(HERE, 'ib-symbol-map.json');
  if (!existsSync(p)) return {};
  const raw = JSON.parse(readFileSync(p, 'utf8'));
  delete raw._README;
  return raw;
}

// ------------------------------------------------------------------ prices
function loadPrices(path) {
  const p = path ? resolve(path) : join(REPO, 'src/data/prices.json');
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, 'utf8'));
}

function asOfIndex(series, date) {
  let lo = 0, hi = series.dates.length - 1, idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (series.dates[mid] <= date) { idx = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return idx;
}

/**
 * Adjusted close in base currency. Yahoo quotes London listings in PENCE
 * (currency "GBp"), which is a factor-100 trap that would make a holding look
 * 99% smaller than it is; normalise it here.
 */
function levelInBase(prices, symbol, date, base) {
  const s = prices?.series?.[symbol];
  if (!s) return null;
  const i = asOfIndex(s, date);
  if (i < 0 || s.adjClose[i] == null) return null;
  let px = s.adjClose[i];
  let ccy = s.currency;
  if (ccy === 'GBp' || ccy === 'GBX') { px /= 100; ccy = 'GBP'; }
  if (ccy === base) return px;
  const direct = prices.series[`${ccy}${base}=X`];
  if (direct) {
    const j = asOfIndex(direct, date);
    if (j >= 0 && direct.adjClose[j] != null) return px * direct.adjClose[j];
  }
  const inverse = prices.series[`${base}${ccy}=X`];
  if (inverse) {
    const j = asOfIndex(inverse, date);
    if (j >= 0 && inverse.adjClose[j]) return px / inverse.adjClose[j];
  }
  return null;
}

// -------------------------------------------------------------------- main
const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith('--')));
const opt = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : null;
};
// Position sizes are private and this output is read by more than the owner
// (the MCP connector hands it to a model), so a mismatch names the symbol and
// the direction only. Pass --show-quantities in your own terminal to see them.
const SHOW_QTY = flags.has('--show-quantities');
const files = argv.filter((a, i) => !a.startsWith('--') && !argv[i - 1]?.match(/^--(map|prices)$/));

if (!files.length) {
  console.error('Usage: node scripts/import-ib.mjs private/U*.csv [--write] [--map-suggest]');
  process.exit(2);
}

// ---- read every statement ------------------------------------------------
const instruments = new Map(); // ibSymbol -> {symbol, description, isin, exchange, category}
const events = [];             // {date, symbol, dq, kind}

/**
 * Statements overlap: a year-to-date export re-reports every trade already in
 * the previous one, and a Flex report re-reports whatever a hand-downloaded
 * CSV already covers. So a row is identified by what both formats agree on —
 * IB stamps Date/Time to the second, so two genuine fills of one symbol in one
 * size are never identical — and a repeat is dropped rather than counted twice.
 */
const seenRows = new Set();
const firstSighting = (key) => {
  if (seenRows.has(key)) return false;
  seenRows.add(key);
  return true;
};
const tradeKey = (r) => `Trades|${String(r['Date/Time']).replace(/\D/g, '')}|${r.Symbol}|${num(r.Quantity)}`;
const transferKey = (r) =>
  `Transfers|${flexDate(r.Date) ?? r.Date}|${r.Symbol}|${String(r.Direction ?? '').toLowerCase()}|${Math.abs(num(r.Qty))}`;
let duplicateRows = 0;
const snapshots = [];          // {date, positions: Map<ibSymbol,{qty,currency,value}>}
let periods = [];            // {start, end, twr}
let baseCurrency = 'EUR';

for (const file of files) {
  if (!existsSync(file)) { console.error(`! missing: ${file}`); continue; }
  const text = readFileSync(file, 'utf8');
  const st = text.trimStart().startsWith('<') ? readFlex(text, file) : readStatement(text);

  for (const r of st.get('Account Information') ?? []) {
    if (r['Field Name'] === 'Base Currency' && r['Field Value']) baseCurrency = r['Field Value'];
  }

  for (const r of st.get('Financial Instrument Information') ?? []) {
    const sym = r.Symbol;
    if (!sym) continue;
    // A later file may describe the same instrument with fewer columns (the
    // Flex query has no multiplier unless it is ticked); never let that blank
    // out a multiplier an earlier file did state.
    const stated = num(r.Multiplier);
    instruments.set(sym, {
      symbol: sym,
      description: r.Description ?? '',
      isin: r['Security ID'] ?? '',
      exchange: r['Listing Exch'] ?? '',
      category: r['Asset Category'] ?? '',
      multiplier: stated > 0 ? stated : instruments.get(sym)?.multiplier ?? NaN,
    });
  }

  // A statement without the Financial Instrument Information section still
  // says what each traded or held row IS. Without this an option nobody
  // described would be weighed as if it were one share per contract.
  const noteCategory = (r) => {
    const sym = r.Symbol, category = r['Asset Category'] ?? '';
    if (!sym || !category || category.startsWith('Forex') || instruments.has(sym)) return;
    instruments.set(sym, { symbol: sym, description: '', isin: '', exchange: '', category, multiplier: NaN });
  };
  for (const r of st.get('Trades') ?? []) noteCategory(r);
  for (const r of st.get('Open Positions') ?? []) noteCategory(r);

  for (const r of st.get('Transfers') ?? []) {
    const sym = r.Symbol, qty = num(r.Qty);
    if (!sym || !Number.isFinite(qty) || qty === 0) continue;
    if (!firstSighting(transferKey(r))) { duplicateRows++; continue; }
    const sign = (r.Direction ?? 'In').toLowerCase() === 'out' ? -1 : 1;
    events.push({ date: flexDate(r.Date) ?? r.Date, symbol: sym, dq: sign * Math.abs(qty), kind: 'transfer' });
  }

  for (const r of st.get('Trades') ?? []) {
    if ((r['Asset Category'] ?? '').startsWith('Forex')) continue; // FX is cash, not a position
    if (r.DataDiscriminator && r.DataDiscriminator !== 'Order') continue;
    const sym = r.Symbol, qty = num(r.Quantity);
    if (!sym || !Number.isFinite(qty) || qty === 0) continue;
    if (!firstSighting(tradeKey(r))) { duplicateRows++; continue; }
    events.push({ date: dateOf(r['Date/Time']), symbol: sym, dq: qty, kind: 'trade' });
  }

  const positions = new Map();
  for (const r of st.get('Open Positions') ?? []) {
    if (r.DataDiscriminator !== 'Summary') continue;
    const sym = r.Symbol, qty = num(r.Quantity), value = num(r.Value);
    if (!sym || !Number.isFinite(qty)) continue;
    positions.set(sym, { qty, currency: r.Currency ?? '', value, reportDate: r['Report Date'] || null });
  }

  // The statement period end is the snapshot date; take it from the last event
  // or the filename when the Statement section is not machine-friendly.
  const stmt = st.get('Statement') ?? [];
  const periodRow = stmt.find((r) => r['Field Name'] === 'Period');
  let start = null, end = null;
  if (periodRow) {
    const value = String(periodRow['Field Value']);
    const iso = value.match(/^(\d{4}-\d{2}-\d{2})\s*-\s*(\d{4}-\d{2}-\d{2})$/);
    const m = value.match(/(\w+ \d+, \d{4})\s*-\s*(\w+ \d+, \d{4})/);
    if (iso) { start = iso[1]; end = iso[2]; }
    else if (m) { start = parseLongDate(m[1]); end = parseLongDate(m[2]); }
    else {
      const one = value.match(/(\w+ \d+, \d{4})/);
      if (one) { start = end = parseLongDate(one[1]); }
    }
  }
  if (!end) {
    const m = file.match(/(\d{8})[-_](\d{8})\.(?:csv|xml)$/i) || file.match(/_(\d{4})_(\d{4})\.csv$/);
    if (m && m[1].length === 8) { start = `${m[1].slice(0,4)}-${m[1].slice(4,6)}-${m[1].slice(6)}`; end = `${m[2].slice(0,4)}-${m[2].slice(4,6)}-${m[2].slice(6)}`; }
    else if (m) { start = `${m[1]}-01-01`; end = `${m[2]}-12-31`; }
  }
  if (positions.size && end) snapshots.push({ date: end, positions, file });

  // The TWR lives in its own one-column sub-table at the end of the NAV section.
  const navRows = st.get('Net Asset Value') ?? [];
  const twrRow = navRows.find((r) => r['Time Weighted Rate of Return']);
  const twr = twrRow ? num(String(twrRow['Time Weighted Rate of Return']).replace('%', '')) / 100 : null;
  if (end) periods.push({ start, end, twr, file: file.split('/').pop() });
}

events.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.kind === 'transfer' ? -1 : 1));
snapshots.sort((a, b) => (a.date < b.date ? -1 : 1));

/**
 * A year-to-date statement covers the same ground as the one before it, so
 * chaining both would compound the same months twice — 2026 counted once at
 * 20.8% and again at 19.6% turned a 52% record into 82%. The same goes for a
 * one-day report fetched to value the book on a decision date: its day is
 * already inside a longer statement. So a period that lies wholly inside
 * another is dropped from the return chain (its positions and trades still
 * count; only its return figure is ignored).
 */
{
  const byStart = [...periods].sort((a, b) =>
    (a.start ?? '') < (b.start ?? '') ? -1 : (a.start ?? '') > (b.start ?? '') ? 1 : a.end > b.end ? -1 : 1);
  const kept = [];
  for (const p of byStart) {
    // Only a period that HAS a return figure may stand in for another: a long
    // statement without one must not swallow a shorter one that has it.
    if (p.start && kept.some((q) => q.twr != null && q.start && q.start <= p.start && p.end <= q.end)) continue;
    kept.push(p);
  }
  for (const [i, p] of kept.entries()) {
    const q = kept.slice(0, i).find((k) => k.twr != null && p.twr != null && k.start && p.start && k.start <= p.end && p.start <= k.end);
    if (q) console.log(`! Statement periods overlap without one containing the other (${q.start}..${q.end} and ${p.start}..${p.end}): the stretch they share is counted twice in the return chain below.`);
  }
  const superseded = periods.length - kept.length;
  periods = kept;
  if (superseded > 0) {
    console.log(`Superseded statement period(s) ignored for the return chain: ${superseded}`);
  }
}
periods.sort((a, b) => (a.end < b.end ? -1 : 1));

/**
 * Brokers rename tickers (FAZEW became FAZEW.OLD after a corporate action) but
 * the ISIN is stable, so the ledger is keyed by ISIN. Keying by symbol would
 * split one holding into two and report a phantom mismatch against the
 * snapshot.
 */
const keyOf = (ibSymbol) => instruments.get(ibSymbol)?.isin || ibSymbol;
const aliasesOfKey = new Map(); // ISIN -> Set<ibSymbol>
for (const [sym] of instruments) {
  const k = keyOf(sym);
  if (!aliasesOfKey.has(k)) aliasesOfKey.set(k, new Set());
  aliasesOfKey.get(k).add(sym);
}
const labelOfKey = (key) => [...(aliasesOfKey.get(key) ?? [key])].sort()[0];

for (const e of events) e.key = keyOf(e.symbol);
for (const snap of snapshots) {
  const byKey = new Map();
  for (const [sym, pos] of snap.positions) {
    const k = keyOf(sym);
    const prev = byKey.get(k);
    byKey.set(k, prev ? { ...prev, qty: prev.qty + pos.qty, value: prev.value + pos.value } : pos);
  }
  snap.positions = byKey;
}

console.log(`Base currency: ${baseCurrency}`);
if (duplicateRows) console.log(`Overlapping statements: ${duplicateRows} repeated row(s) ignored.`);
console.log(`Instruments: ${instruments.size} (${aliasesOfKey.size} distinct by ISIN), events: ${events.length}, snapshots: ${snapshots.length}`);
console.log(`Track record starts: ${events[0]?.date ?? '—'} (first transfer or trade)`);

// ---- symbol map ----------------------------------------------------------
if (flags.has('--map-suggest')) {
  const out = {
    _README: [
      'Maps Interactive Brokers local symbols to Yahoo Finance tickers.',
      'Suggestions below are derived from the listing exchange and are NOT',
      'verified — confirm each against the ISIN before trusting it. Set a value',
      'to null to exclude an instrument from the book.',
    ],
  };
  for (const [sym, info] of [...instruments].sort()) {
    out[sym] = suggestYahoo(info);
  }
  console.log('\n' + JSON.stringify(out, null, 2));
  console.log('\n// reference:');
  for (const [sym, i] of [...instruments].sort()) {
    console.log(`//   ${sym.padEnd(12)} ${i.isin.padEnd(14)} ${i.exchange.padEnd(8)} ${i.category.padEnd(9)} ${i.description}`);
  }
  process.exit(0);
}

const symbolMap = loadSymbolMap(opt('map'));
const excluded = new Set();
const unmapped = new Set();

const yahooOf = (key) => {
  for (const alias of aliasesOfKey.get(key) ?? [key]) {
    if (alias in symbolMap) {
      const v = symbolMap[alias];
      if (v === null) { excluded.add(labelOfKey(key)); return null; }
      return v;
    }
  }
  unmapped.add(labelOfKey(key));
  return null;
};

// ---- reconstruct the quantity ledger ------------------------------------
const ledger = new Map(); // ibSymbol -> qty
const timeline = [];      // {date, before: Map, after: Map, touched: Set}
const problems = [];

const eventsByDate = new Map();
for (const e of events) {
  if (!eventsByDate.has(e.date)) eventsByDate.set(e.date, []);
  eventsByDate.get(e.date).push(e);
}

for (const date of [...eventsByDate.keys()].sort()) {
  const before = new Map(ledger);
  const touched = new Set();
  for (const e of eventsByDate.get(date)) {
    const cur = ledger.get(e.key) ?? 0;
    const next = cur + e.dq;
    if (next < -1e-9) problems.push(`${date}: ${labelOfKey(e.key)} would go negative — history is incomplete.${SHOW_QTY ? ` (${next})` : ''}`);
    if (Math.abs(next) < 1e-9) ledger.delete(e.key); else ledger.set(e.key, next);
    touched.add(e.key);
  }
  timeline.push({ date, before, after: new Map(ledger), touched });
}

// ---- verify against every snapshot --------------------------------------
console.log('\nVerifying reconstruction against IB Open Positions snapshots:');
let verified = problems.length === 0;
for (const snap of snapshots) {
  // Replay to the snapshot date.
  const q = new Map();
  for (const date of [...eventsByDate.keys()].sort()) {
    if (date > snap.date) break;
    for (const e of eventsByDate.get(date)) {
      const next = (q.get(e.key) ?? 0) + e.dq;
      if (Math.abs(next) < 1e-9) q.delete(e.key); else q.set(e.key, next);
    }
  }
  const all = new Set([...q.keys(), ...snap.positions.keys()]);
  const bad = [];
  for (const key of all) {
    const got = q.get(key) ?? 0;
    const want = snap.positions.get(key)?.qty ?? 0;
    if (Math.abs(got - want) > 1e-6) {
      const how = got === 0 ? 'IB holds it, the ledger does not' : want === 0 ? 'the ledger holds it, IB does not' : got > want ? 'the ledger has more than IB' : 'the ledger has less than IB';
      bad.push(`${labelOfKey(key)}: ${how}${SHOW_QTY ? ` (reconstructed ${got}, IB says ${want})` : ''}`);
    }
  }
  if (bad.length) { verified = false; console.log(`  ${snap.date}  MISMATCH`); for (const b of bad) console.log(`      ${b}`); }
  else console.log(`  ${snap.date}  ok — ${all.size} positions agree`);
}
if (problems.length) { console.log('\n!! Ledger problems:'); for (const p of problems) console.log(`   ${p}`); }

// ---- IB's own return, as a check on ours --------------------------------
if (periods.length) {
  console.log("\nIB's reported time-weighted return (use this to validate the engine):");
  let cum = 1;
  for (const p of periods) {
    if (p.twr == null) continue;
    cum *= 1 + p.twr;
    console.log(`  ${p.start} .. ${p.end}   ${(p.twr * 100).toFixed(4).padStart(9)}%   (cumulative ${((cum - 1) * 100).toFixed(2)}%)`);
  }
  console.log(`  => since inception: ${((cum - 1) * 100).toFixed(2)}%`);
  console.log('  Note: IB includes cash and instruments this importer may exclude, so expect');
  console.log('  a small gap rather than an exact match.');
}

// ---- unmapped / excluded -------------------------------------------------
for (const ev of events) yahooOf(ev.key);
if (unmapped.size) {
  console.log('\n! Unmapped IB symbols — run with --map-suggest, then edit scripts/ib-symbol-map.json:');
  for (const s of [...unmapped].sort()) {
    const i = instruments.get(s);
    console.log(`    ${s.padEnd(12)} ${i?.isin?.padEnd(14) ?? ''} ${i?.exchange?.padEnd(8) ?? ''} ${i?.description ?? ''}`);
  }
}
if (excluded.size) console.log(`\nExcluded by the map (weights are taken over the rest): ${[...excluded].join(', ')}`);

// ---- weights -------------------------------------------------------------
const prices = loadPrices(opt('prices'));
if (!prices) {
  console.log('\n! No price cache at src/data/prices.json — run `npm run prices` first.');
  console.log('  Weights need it (for FX, and wherever the broker did not value the day), so nothing can be emitted yet.');
  process.exit(verified ? 0 : 1);
}

/**
 * An option is quoted per share and held per contract, so its value is
 * quantity x multiplier x price. Leaving the multiplier out would shrink the
 * position a hundredfold and nothing would look broken — the snapshot check
 * above compares quantities only. Use the statement's own Multiplier column
 * when it has one; otherwise a listed equity option is 100 shares.
 */
const isOption = (category) => /option/i.test(category ?? '');
function multiplierOf(key) {
  let option = false;
  for (const alias of aliasesOfKey.get(key) ?? [key]) {
    const info = instruments.get(alias);
    if (info?.multiplier > 0) return info.multiplier;
    if (isOption(info?.category)) option = true;
  }
  return option ? 100 : 1;
}

// ---- broker marks ---------------------------------------------------------
/**
 * No public feed this project uses serves a daily history for a single option
 * contract (Nasdaq has the live chain only; Yahoo throttles, and its "close"
 * for a thinly traded contract is the last print, which can be days old). The
 * broker values every open position at each day's close, so the statement
 * itself is the price source: value / (quantity x multiplier) is the per-share
 * price of the contract on the position's report date.
 *
 * Rounded to the cent on purpose. The price is public; the two numbers it is
 * divided out of are not, and an unrounded quotient could give them away.
 *
 * Here that is one mark per statement, dated by the position's report date.
 * Day to day the series is advanced by scripts/ibkr-marks.mjs, which the
 * nightly Action runs with the Flex token from the repository secrets and
 * which does the same division on a one-day report. scripts/fetch-prices.mjs
 * leaves such a series alone (it is marked `source: 'broker'`) and never asks
 * a feed for it.
 */
const BROKER = 'broker';
const brokerMarks = new Map(); // ticker -> { currency, name, points: Map<date, price> }
for (const snap of snapshots) {
  for (const [key, pos] of snap.positions) {
    const aliases = [...(aliasesOfKey.get(key) ?? [key])];
    if (!aliases.some((a) => isOption(instruments.get(a)?.category))) continue;
    const y = yahooOf(key);
    if (!y) continue;
    // A statement ending on a weekend or a holiday still values the position,
    // at the last price; a bar there would be a day on which nothing traded.
    const date = [pos.reportDate, snap.date].find((d) => d && isUsTradingDay(d));
    const shares = pos.qty * multiplierOf(key);
    if (!date || !Number.isFinite(pos.value) || !shares) continue;
    const px = Math.round((pos.value / shares) * 100) / 100;
    if (!(px > 0)) continue;
    if (!brokerMarks.has(y)) {
      const name = aliases.map((a) => instruments.get(a)?.description).find(Boolean);
      brokerMarks.set(y, { currency: pos.currency || 'USD', name, points: new Map() });
    }
    brokerMarks.get(y).points.set(date, px);
  }
}

/**
 * The day a contract is sold it is gone from the positions, so no statement
 * ever prices it on or after that day — and the return engine applies a
 * decision on the first priced day on or after its date. Without a bar there
 * the exit entry would be dropped and the position would stay on the page for
 * ever. So a sale gets a CLOSING BAR that repeats the last price, and the
 * series is flagged `closed` (scripts/ibkr-marks.mjs does the same, and reads
 * the flag so it does not add another). The bar is flat: the sale day's own
 * move is not in the record, because the sale price is a price received.
 */
const optionTicker = (key) => {
  const aliases = [...(aliasesOfKey.get(key) ?? [key])];
  return aliases.some((a) => isOption(instruments.get(a)?.category)) ? yahooOf(key) : null;
};
const exitsOf = new Map(); // ticker -> [date]
for (const step of timeline) {
  for (const key of step.touched) {
    if (!step.before.has(key) || step.after.has(key)) continue;
    const y = optionTicker(key);
    if (!y) continue;
    if (!exitsOf.has(y)) exitsOf.set(y, []);
    exitsOf.get(y).push(step.date);
  }
}

let marksChanged = false;
const brokerTickers = new Set([...brokerMarks.keys(), ...exitsOf.keys()]);
for (const ticker of brokerTickers) {
  const m = brokerMarks.get(ticker);
  const cached = prices.series?.[ticker]?.source === BROKER ? prices.series[ticker] : null;
  const points = new Map();
  if (cached) cached.dates.forEach((d, i) => points.set(d, cached.adjClose[i]));
  for (const [d, v] of m?.points ?? []) points.set(d, v);
  for (const d of (exitsOf.get(ticker) ?? []).sort()) {
    if (points.has(d)) continue;
    const prior = [...points.keys()].filter((k) => k < d).sort().at(-1);
    if (prior) points.set(d, points.get(prior));
  }
  if (!points.size) continue;
  const dates = [...points.keys()].sort();
  const next = {
    symbol: ticker,
    name: (cached?.name && cached.name !== ticker ? cached.name : m?.name) || ticker,
    currency: m?.currency ?? cached?.currency ?? 'USD',
    instrumentType: 'OPTION',
    source: BROKER,
    dates,
    adjClose: dates.map((d) => points.get(d)),
  };
  // `closed`: the last bar is a closing bar. `checkedThrough`: how far
  // scripts/ibkr-marks.mjs has read past the last bar. Both are its place
  // markers; keep them unless a newer bar has made them moot.
  const closed = [exitsOf.get(ticker)?.sort().at(-1), cached?.closed].find((d) => d && d === dates.at(-1));
  if (closed) next.closed = closed;
  if (cached?.checkedThrough > dates.at(-1)) next.checkedThrough = cached.checkedThrough;
  if (JSON.stringify(next) !== JSON.stringify(prices.series?.[ticker])) marksChanged = true;
  prices.series[ticker] = next;
}
if (brokerTickers.size) {
  console.log('\nBroker marks (option contracts are priced from the statements, not a feed):');
  for (const ticker of brokerTickers) {
    const s = prices.series[ticker];
    if (!s) continue;
    const shown = s.dates.length > 6 ? `${s.dates[0]} .. ${s.dates.at(-1)}` : s.dates.join(', ');
    console.log(`  ${ticker}  ${s.dates.length} day(s): ${shown}${s.closed ? ` (closed ${s.closed})` : ''}`);
  }
}

// ---- broker valuations ----------------------------------------------------
/**
 * WHERE A WEIGHT COMES FROM
 *
 * A weight is value / total value, and the honest value of a holding is what
 * the broker says it is worth. Quantity x a public price is only a stand-in —
 * and a bad one when the cached series is a PROXY: the UCITS cybersecurity ETF
 * held in London is cached as its US sibling, a different fund at a price
 * about 1.6x higher, which overstated that holding by the same factor in
 * every weight this script produced, and understated everything else.
 *
 * So, in order of preference:
 *   1. The broker valued the book that very day (a statement's positions are
 *      dated the decision day — fetch a one-day report for it): use its value
 *      per share. These are the "IBKR-valued" decisions.
 *   2. Otherwise the cached price, scaled by how far the broker's value per
 *      share stood from that cached price on the nearest days it did value
 *      the holding (interpolated between the two around the date). For a
 *      series that is the real instrument the scale is 1 and nothing changes;
 *      for a proxy it removes the difference in price level.
 *
 * Value per share is a market price. It is used here and goes nowhere: what
 * is written is still only the weight.
 */
function fxToBase(ccy, date) {
  if (!ccy) return null;
  if (ccy === baseCurrency) return 1;
  const direct = prices.series?.[`${ccy}${baseCurrency}=X`];
  if (direct) {
    const j = asOfIndex(direct, date);
    if (j >= 0 && direct.adjClose[j] != null) return direct.adjClose[j];
  }
  const inverse = prices.series?.[`${baseCurrency}${ccy}=X`];
  if (inverse) {
    const j = asOfIndex(inverse, date);
    if (j >= 0 && inverse.adjClose[j]) return 1 / inverse.adjClose[j];
  }
  return null;
}

const brokerUnits = new Map(); // ledger key -> Map<date, value per share in base currency>
let snapshotDisagreement = 0;  // largest relative gap between two statements valuing the same holding on the same day
for (const snap of snapshots) {
  for (const [key, pos] of snap.positions) {
    const date = pos.reportDate ?? snap.date;
    const shares = pos.qty * multiplierOf(key);
    const fx = date ? fxToBase(pos.currency, date) : null;
    if (!date || !Number.isFinite(pos.value) || !shares || fx == null) continue;
    const unit = (pos.value / shares) * fx;
    if (!(unit > 0)) continue;
    if (!brokerUnits.has(key)) brokerUnits.set(key, new Map());
    const seen = brokerUnits.get(key).get(date);
    if (seen) snapshotDisagreement = Math.max(snapshotDisagreement, Math.abs(unit / seen - 1));
    brokerUnits.get(key).set(date, unit);
  }
}

/** [{date, ratio}] — broker value per share over the cached level, on days the cache has a bar. */
const anchorCache = new Map();
function anchorsOf(key, y) {
  if (anchorCache.has(key)) return anchorCache.get(key);
  const out = [];
  const series = prices.series?.[y];
  for (const [date, unit] of [...(brokerUnits.get(key) ?? [])].sort()) {
    if (!series?.dates?.includes(date)) continue; // a stale cached price would poison the ratio
    const cached = levelInBase(prices, y, date, baseCurrency);
    if (cached > 0) out.push({ date, ratio: unit / cached });
  }
  anchorCache.set(key, out);
  return out;
}

const dayNumber = (isoDay) => Date.parse(`${isoDay}T00:00:00Z`) / 86_400_000;
function scaleAt(key, y, date) {
  const anchors = anchorsOf(key, y);
  if (!anchors.length) return 1;
  if (date <= anchors[0].date) return anchors[0].ratio;
  if (date >= anchors.at(-1).date) return anchors.at(-1).ratio;
  const hi = anchors.findIndex((a) => a.date >= date);
  const a = anchors[hi - 1], b = anchors[hi];
  const t = (dayNumber(date) - dayNumber(a.date)) / (dayNumber(b.date) - dayNumber(a.date));
  return a.ratio + (b.ratio - a.ratio) * t;
}

/** Value per share in base currency on `date`, and whether the broker itself supplied it. */
function levelFor(key, y, date) {
  const unit = brokerUnits.get(key)?.get(date);
  if (unit) return { level: unit, valued: true };
  const cached = levelInBase(prices, y, date, baseCurrency);
  if (cached == null) return null;
  return { level: cached * scaleAt(key, y, date), valued: false };
}

const missing = new Set();
/** Weights of a book on a date. `estimated`, when given, collects the tickers the broker did not value that day. */
function weightsAt(qtyMap, date, estimated = null) {
  const vals = new Map();
  let total = 0;
  for (const [key, q] of qtyMap) {
    const y = yahooOf(key);
    if (!y) continue;
    const got = levelFor(key, y, date);
    if (!got) { missing.add(`${labelOfKey(key)} -> ${y}`); continue; }
    if (!got.valued) estimated?.push(y);
    const v = q * multiplierOf(key) * got.level;
    vals.set(y, v);
    total += v;
  }
  if (total <= 0) return new Map();
  const w = new Map();
  for (const [y, v] of vals) w.set(y, v / total);
  return w;
}

const roundW = (w) => Math.round(w * 200) / 200;

/**
 * A holding can be on the books before it has ever printed a close: an IPO
 * allocation is booked on pricing night, the day before the first trade. No
 * close exists for it on the trade date, so the step cannot be weighed there.
 * The return engine snaps such a leg forward to the first day the instrument
 * traded (W-SNAP-FIRST) and applies the declared weight on that day — so that
 * is the day to weigh it on. The entry keeps the trade date; only the prices
 * the weights are read at move.
 *
 * Only a short gap is treated this way (pricing night, plus a weekend or a
 * holiday). `dates[0]` is the first CACHED close, not a listing date: a series
 * that starts weeks late is a hole in the cache, and re-weighing the book at
 * the far end of it would be quietly wrong. Those are left on the trade date,
 * where the holding has no price, lands in `missing` and blocks the write.
 */
const MAX_SNAP_DAYS = 7;
const daysApart = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);

function weighDate(qtyMap, date) {
  let d = date;
  const late = [];
  for (const [key] of qtyMap) {
    const y = yahooOf(key);
    const first = y ? prices?.series?.[y]?.dates?.[0] : null;
    if (!first || first <= date || daysApart(date, first) > MAX_SNAP_DAYS) continue;
    late.push(y);
    if (first > d) d = first;
  }
  return { at: d, late };
}

const planned = [];
const snapped = [];
const unmarked = [];
for (const step of timeline) {
  // A broker-marked contract has a price only on the days someone asked the
  // broker for one. Weighing a trade with last week's price — and having the
  // engine then apply it on whatever day the next price turns up — is quietly
  // wrong, so it is refused until that day's mark has been fetched.
  for (const key of step.touched) {
    // Only what is still held after the step is weighed here: a sale lands on
    // its closing bar, and a contract bought and sold the same day never
    // appears in an entry at all.
    if (!step.after.has(key)) continue;
    const y = optionTicker(key);
    const series = y ? prices.series?.[y] : null;
    if (y && !(series?.source === BROKER && series.dates.includes(step.date))) unmarked.push({ ticker: y, date: step.date });
  }
  const { at, late } = weighDate(step.after, step.date);
  if (at !== step.date) {
    // The engine snaps each leg on its own, so a leg that DID have a close on
    // the trade date is applied there, not on the snap date: its "was" figure
    // and its weight below are read a day or more late. Say so by name.
    const listed = [...step.touched].map((key) => yahooOf(key)).filter((y) => y && !late.includes(y));
    snapped.push(
      `${step.date} weighed at ${at} closes (${late.join(', ')} had not traded yet)` +
        (listed.length ? ` — check by hand: ${listed.join(', ')} traded on ${step.date} and the engine applies it there` : '')
    );
  }
  const before = weightsAt(step.before, at);
  const estimated = [];
  const after = weightsAt(step.after, at, estimated);
  const touchedLegs = [...new Set([...step.touched].map((key) => yahooOf(key)).filter(Boolean))]
    .map((y) => ({ ticker: y, before: roundW(before.get(y) ?? 0), after: roundW(after.get(y) ?? 0), exact: after.get(y) ?? 0 }));
  // When this decision touched EVERY holding left in the book (the opening
  // entry, typically), its weights are the whole book and must add up to 1:
  // six weights each rounded to the half percent can land on 99.5% or 100.5%,
  // and the engine would park the difference in cash or scale everything
  // down. Hand the spare half points to the holdings that lost most in
  // rounding. A leg sold to zero is not a holding and stays at exactly 0.
  const held = touchedLegs.filter((l) => after.has(l.ticker));
  if (after.size && held.length === after.size) {
    const STEP = 0.005;
    const floors = held.map((l) => Math.floor(l.exact / STEP + 1e-9));
    let spare = Math.round(1 / STEP) - floors.reduce((a, b) => a + b, 0);
    const byLoss = held.map((l, i) => i).sort((i, j) => (held[j].exact / STEP - floors[j]) - (held[i].exact / STEP - floors[i]));
    for (const i of byLoss) { if (spare <= 0) break; floors[i]++; spare--; }
    held.forEach((l, i) => { l.after = floors[i] * STEP; });
  }
  const legs = touchedLegs.filter((l) => Math.abs(l.after - l.before) > 1e-9 || l.after > 0);
  if (!legs.length) continue;
  const up = legs.some((l) => l.after > l.before + 1e-9);
  const down = legs.some((l) => l.after < l.before - 1e-9);
  const kind = up && down ? 'rebalance'
    : legs.every((l) => l.after < 1e-9) ? 'exit'
    : legs.every((l) => l.before < 1e-9) ? 'open'
    : up ? 'add' : 'trim';
  planned.push({ date: step.date, kind, legs, estimated: [...new Set(estimated)] });
}

if (missing.size) {
  console.log(`\n! No price series for: ${[...missing].join(', ')}`);
  console.log('  Those holdings are dropped from the weight base, which skews every weight.');
  verified = false;
}

if (unmarked.length) {
  console.log('\n! No broker price on the trade date for an option contract. Fetch it, then run this again:');
  for (const day of [...new Set(unmarked.map((u) => u.date))].sort()) {
    const tickers = [...new Set(unmarked.filter((u) => u.date === day).map((u) => u.ticker))].join(', ');
    console.log(`    node scripts/ibkr-marks.mjs --day ${day}      # ${tickers}`);
  }
  verified = false;
}

if (snapped.length) {
  console.log('\n! Held before its first close — weighed on the first day it traded, as the engine does:');
  for (const line of snapped) console.log(`    ${line}`);
}

console.log(`\nWeight timeline (${planned.length} decisions):`);
for (const p of planned) {
  const legs = p.legs.map((l) => `${l.ticker} ${(l.before * 100).toFixed(1)}%→${(l.after * 100).toFixed(1)}%`).join(', ');
  console.log(`  ${p.date}  ${p.kind.padEnd(9)} ${legs}`);
}
{
  const est = planned.filter((p) => p.estimated.length);
  console.log(`\nPost-trade weights valued by IBKR on the day: ${planned.length - est.length} of ${planned.length} decisions.`);
  if (est.length) {
    console.log('Estimated from cached prices (no statement is dated that day — fetch a one-day report for an exact figure):');
    for (const p of est) console.log(`    ${p.date}   ${p.estimated.join(', ')}`);
  }
  if (snapshotDisagreement > 0.002) {
    console.log(`! Two statements value the same holding on the same day ${(snapshotDisagreement * 100).toFixed(2)}% apart — check their currencies.`);
  }
}

// ---- emit ----------------------------------------------------------------
const VERBS = { open: 'Opening', add: 'Adding to', trim: 'Trimming', exit: 'Exiting', rebalance: 'Rebalancing' };
const slugify = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);

const WRITE = flags.has('--write');
const REWEIGH = flags.has('--reweigh');
if (!WRITE && !REWEIGH) {
  console.log('\nDry run — nothing written. Re-run with --write to create draft entries, or --reweigh to update existing ones.');
  process.exit(verified ? 0 : 1);
}
if (!verified && !flags.has('--force')) {
  console.log('\nRefusing to write: the reconstruction did not verify (see above).');
  console.log('Fix the inputs, or pass --force if you are sure the weights are right.');
  process.exit(1);
}

if (marksChanged && WRITE) {
  // Same shape and key order fetch-prices.mjs writes, so the diff stays small.
  const sorted = {};
  for (const k of Object.keys(prices.series).sort()) sorted[k] = prices.series[k];
  const pricesPath = opt('prices') ? resolve(opt('prices')) : join(REPO, 'src/data/prices.json');
  writeFileSync(pricesPath, JSON.stringify({ ...prices, series: sorted }, null, 0) + '\n');
  console.log(`  broker marks written to ${pricesPath}`);
}

// ---- reweigh existing entries ----------------------------------------------
/**
 * `--reweigh` brings the entries already on disk in line with the weights
 * computed above, for when the way a weight is computed has improved. Only the
 * `weight:` line of each leg (and its "# was" comment) is touched: titles,
 * text, draft flags and every other field stay exactly as their author left
 * them. An entry is matched by its date and its set of tickers, not by a
 * recomputed file name, so a renamed entry is still found.
 */
function walkEntries(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walkEntries(full));
    else if (name.endsWith('.md') && !name.startsWith('_')) out.push(full);
  }
  return out;
}

const tickerSetKey = (tickers) => [...new Set(tickers)].sort().join(' ');
const diskEntries = walkEntries(join(REPO, 'src/content/portfolio')).map((file) => {
  const text = readFileSync(file, 'utf8');
  const fm = text.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? '';
  return {
    file,
    text,
    created: fm.match(/^created:\s*["']?(\d{4}-\d{2}-\d{2})/m)?.[1] ?? null,
    move: fm.match(/^move:\s*(\w+)/m)?.[1] ?? null,
    tickers: [...fm.matchAll(/^\s*-\s*ticker:\s*["']?([^\s"']+)["']?\s*$/gm)].map((m) => m[1]),
  };
});
/** Every entry on disk for this decision: same date, same set of tickers — whatever the file is called. */
const entriesFor = (p) => diskEntries.filter((e) => e.created === p.date && tickerSetKey(e.tickers) === tickerSetKey(p.legs.map((l) => l.ticker)));

if (REWEIGH) {
  let changedFiles = 0;
  console.log('\nReweighing existing entries:');
  for (const p of planned) {
    const matches = entriesFor(p);
    if (!matches.length) { console.log(`  ${p.date}  no entry on disk with legs ${tickerSetKey(p.legs.map((l) => l.ticker))} — left alone`); continue; }
    for (const entry of matches) {
      if (entry.move && entry.move !== p.kind) console.log(`  ${p.date}  ! entry says "${entry.move}", the weights now say "${p.kind}" — move left as written`);
      const lines = entry.text.split('\n');
      const notes = [];
      for (const leg of p.legs) {
        const escaped = leg.ticker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const at = lines.findIndex((l) => new RegExp(`^\\s*-\\s*ticker:\\s*["']?${escaped}["']?\\s*$`).test(l));
        if (at < 0) continue;
        let w = -1;
        for (let i = at + 1; i < lines.length && !/^\s*-\s|^\S/.test(lines[i]); i++) {
          if (/^\s*weight:/.test(lines[i])) { w = i; break; }
        }
        // weight: <number>, optionally quoted, optionally followed by a comment
        const m = w < 0 ? null : lines[w].match(/^(\s*)weight:\s*["']?(\d*\.?\d+)["']?\s*(#.*?)?(\r?)$/);
        if (!m) { notes.push(`${leg.ticker}: not sized by a plain weight — left alone`); continue; }
        const [, indent, oldText, comment, eol] = m;
        const old = Number(oldText);
        const sameNumber = Math.abs(old - leg.after) < 1e-9;
        // A comment that is not ours ("# sized to half the cash") is the
        // author's. Keep it when the number stands; a new number replaces it.
        if (sameNumber && comment && !/^#\s*was\b/.test(comment)) continue;
        const next = `${indent}weight: ${leg.after.toFixed(3)}   # was ${(leg.before * 100).toFixed(1)}%${eol}`;
        if (lines[w] === next) continue;
        notes.push(sameNumber ? `${leg.ticker} comment only` : `${leg.ticker} ${(old * 100).toFixed(1)}%→${(leg.after * 100).toFixed(1)}%`);
        lines[w] = next;
      }
      const updated = lines.join('\n');
      if (updated !== entry.text) {
        writeFileSync(entry.file, updated);
        entry.text = updated;
        changedFiles++;
      }
      console.log(`  ${p.date}  ${notes.length ? notes.join(', ') : 'unchanged'}${matches.length > 1 ? `   (${entry.file.split('/').pop()})` : ''}`);
    }
  }
  console.log(`${changedFiles} entr${changedFiles === 1 ? 'y' : 'ies'} updated in place.`);
}

if (!WRITE) process.exit(0);

let written = 0;
for (const p of planned) {
  const tickers = p.legs.map((l) => l.ticker);
  const title = `${VERBS[p.kind]} ${tickers.join(', ')}`;
  const slug = slugify(`${title}-${p.date}`);
  const dir = join(REPO, 'src/content/portfolio', p.date.slice(0, 4));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${slug}.md`);
  if (existsSync(file)) { console.log(`  skip (exists) ${file}`); continue; }
  // The same decision under another file name (renamed by hand, or named
  // after a move type the weights no longer produce) is still the same entry.
  const already = entriesFor(p)[0];
  if (already) { console.log(`  skip (same decision in ${already.file})`); continue; }
  const legYaml = p.legs
    .map((l) => `  - ticker: ${l.ticker}\n    weight: ${l.after.toFixed(3)}   # was ${(l.before * 100).toFixed(1)}%`)
    .join('\n');
  writeFileSync(file, `---
slug: ${slug}
created: ${p.date}
title: ${title}
tags: []
is_draft: true
move: ${p.kind}
legs:
${legYaml}
---

<!-- DRAFT, imported from a broker statement. The weights are real; the
     reasoning is not written yet. Replace the text below, set is_draft: false,
     and delete this comment. -->

**Why:** _(what was the thesis? what would prove it wrong? why this size?)_

**What changed:** _(what made you act now rather than earlier or later?)_
`);
  written++;
  console.log(`  wrote ${file}`);
}
console.log(`\n${written} draft entr${written === 1 ? 'y' : 'ies'} written, all is_draft: true.`);
