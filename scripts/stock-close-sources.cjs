'use strict';

const {setTimeout: delay} = require('node:timers/promises');
const TWSE = 'https://www.twse.com.tw';
const TPEX = 'https://www.tpex.org.tw';
const TWSE_API = 'https://openapi.twse.com.tw/v1';
const MOPS_HISTORY = 'https://mops.twse.com.tw/mops/#/web/t05st02';

const clean = value => String(value ?? '').replace(/<[^>]+>/g, '')
  .replace(/&nbsp;|&#160;/gi, ' ').replace(/&amp;/gi, '&').trim();
function number(value) {
  const text = clean(value).replace(/,/g, '').replace(/[−－]/g, '-').replace(/＋/g, '+');
  return /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(text) && Number.isFinite(Number(text))
    ? Number(text) : null;
}

function iso(value) {
  const input = clean(value).replace(/[\s./年月日-]/g, '');
  if (!/^\d{7,8}$/.test(input)) return '';
  const year = Number(input.slice(0, -4)) + (input.length === 7 ? 1911 : 0);
  const date = year + '-' + input.slice(-4, -2) + '-' + input.slice(-2);
  const utc = new Date(date + 'T00:00:00Z');
  return Number.isFinite(+utc) && utc.toISOString().slice(0, 10) === date ? date : '';
}

function titleDate(title) {
  return iso(clean(title).match(/\d{3,4}年\s*\d{2}月\s*\d{2}日|\d{3,4}\/\d{2}\/\d{2}/)?.[0]);
}

class SourceIssue extends Error {
  constructor(code, pending = false) {
    super(code);
    this.code = code;
    this.pending = pending;
  }
}

function fail(code) { throw new SourceIssue(code); }
function pending(code) { throw new SourceIssue(code, true); }

function assertDate(requested, ...values) {
  const dated = values.filter(value => clean(value));
  if (!dated.length || dated.some(value => !iso(value))) fail('missing_or_invalid_date');
  if (new Set(dated.map(iso)).size > 1) fail('conflicting_dates');
  if (iso(dated[0]) !== requested) pending('different_date');
}

function datedTables(report, requested) {
  if (!report || typeof report.stat !== 'string') fail('invalid_report');
  if (!/^ok$/i.test(report.stat)) {
    if (/沒有符合|查無|無資料|尚無/.test(report.stat)) pending('not_published');
    fail('invalid_report');
  }
  if (!Array.isArray(report.tables) || !report.tables.length) fail('missing_tables');
  assertDate(requested, report.date, ...report.tables.flatMap(t => [t.date, titleDate(t.title)]));
  return report.tables;
}

// The two exchange HTML export formats use plain tables and table titles.
function htmlReport(html) {
  const tables = [...html.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)].flatMap(([, table]) => {
    const body = table.match(/<tbody\b[^>]*>([\s\S]*?)<\/tbody>/i)?.[1];
    const head = table.match(/<thead\b[^>]*>([\s\S]*?)<\/thead>/i)?.[1];
    if (!head || !body) return [];
    const rows = part => [...part.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)]
      .map(([, row]) => [...row.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(([, cell]) => clean(cell)));
    const headers = rows(head);
    return [{title: headers.slice(0, -1).flat().join(' '), fields: headers.at(-1), data: rows(body)}];
  });
  if (!tables.length) fail('invalid_html_report');
  return {stat: 'OK', tables, notes: [...html.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)].map(([, li]) => clean(li))};
}

function selectTable(tables, columns) {
  const table = tables.find(t => Array.isArray(t.fields) && columns.every(col => t.fields.map(clean).includes(col)));
  if (!table || !Array.isArray(table.data)) fail('missing_columns');
  return table;
}

function readCells(table, row) {
  if (!Array.isArray(row) || row.length < table.fields.length) fail('invalid_row');
  return Object.fromEntries(table.fields.map((field, i) => [clean(field), clean(row[i])]));
}

function signed(value, sign) {
  const n = number(value);
  const s = clean(sign);
  if (n === null || /X|不比價/i.test(s)) return null;
  if (/[-−－▼▽跌]/.test(s)) return -Math.abs(n);
  if (/[+＋▲△漲]/.test(s)) return Math.abs(n);
  return n;
}

function quote(row, requested, market, source) {
  const {code, name, close, open, high, low, change, direction, volume, value} = row;
  const [c, o, h, l, v, amount] = [close, open, high, low, volume, value].map(number);
  if (v === 0 && /^--$/.test(clean(close)) && [o, h, l].every(n => n === null)) {
    return {Code: code, Date: requested, market, source, status: 'no_trade'};
  }
  if (!Number.isSafeInteger(v) || v < 0 || ![c, o, h, l].every(n => n > 0)
    || l > Math.min(o, c) || h < Math.max(o, c) || (amount !== null && (!Number.isSafeInteger(amount) || amount < 0))) {
    fail('invalid_quote');
  }
  const delta = signed(change, direction);
  const comparable = !/X|不比價/i.test(clean(direction || change));
  if (comparable && (delta === null || c - delta <= 0)) fail('invalid_quote_change');
  const pct = delta === null ? null : Number((100 * delta / (c - delta)).toFixed(2));
  return {
    Code: code, Name: name, Date: requested, ClosingPrice: c, Change: delta,
    OpeningPrice: o, HighestPrice: h, LowestPrice: l, TradeVolume: v, TradeValue: amount,
    ChangePercent: pct, changePercentBasis: pct === null ? null : 'computed_from_official_close_and_change',
    market, source
  };
}

function quoteRows(rows, watch, getCode, getQuote) {
  const wanted = new Set(watch.map(x => x.code));
  const records = {};
  const invalid = new Set();
  for (const row of rows) {
    const code = clean(getCode(row));
    if (!wanted.has(code)) continue;
    if (Object.hasOwn(records, code) || invalid.has(code)) {
      delete records[code];
      invalid.add(code);
      continue;
    }
    try {
      records[code] = getQuote(row);
    } catch (err) {
      if (!(err instanceof SourceIssue)) throw err;
      invalid.add(code);
    }
  }
  return {records, invalid: [...invalid]};
}

function reportQuotes(report, requested, market, watch, url) {
  const listed = market === 'TWSE';
  const tables = datedTables(report, requested);
  const names = listed
    ? ['證券代號', '證券名稱', '收盤價', '開盤價', '最高價', '最低價', '漲跌價差', '成交股數', '成交金額']
    : ['代號', '名稱', '收盤', '開盤', '最高', '最低', '漲跌', '成交股數', '成交金額(元)'];
  const [code, name, close, open, high, low, change, volume, value] = names;
  const table = selectTable(tables, names);
  const codeCol = table.fields.map(clean).indexOf(code);
  return quoteRows(table.data, watch, row => row?.[codeCol], row => {
    const cells = readCells(table, row);
    const direction = listed ? Object.keys(cells).find(field => /^漲跌[（(]/.test(field)) : null;
    if (listed && !direction) fail('missing_change_direction');
    return quote({
      code: cells[code], name: cells[name], close: cells[close], open: cells[open], high: cells[high],
      low: cells[low], change: cells[change], direction: cells[direction], volume: cells[volume], value: cells[value]
    }, requested, market, url);
  });
}

function openQuotes(rows, requested, market, watch, url) {
  const listed = market === 'TWSE';
  const codeKey = listed ? 'Code' : 'SecuritiesCompanyCode';
  if (!Array.isArray(rows) || !rows.length || !rows.every(row => /^\w/.test(clean(row?.[codeKey])) && iso(row?.Date))) {
    fail('invalid_quote_feed');
  }
  if (!rows.some(row => iso(row.Date) === requested)) pending('different_date');
  return quoteRows(rows.filter(row => iso(row.Date) === requested), watch, row => row[codeKey], row =>
    quote({
      code: clean(row[codeKey]), name: clean(listed ? row.Name : row.CompanyName),
      close: listed ? row.ClosingPrice : row.Close, change: row.Change,
      open: listed ? row.OpeningPrice : row.Open, high: listed ? row.HighestPrice : row.High,
      low: listed ? row.LowestPrice : row.Low, volume: listed ? row.TradeVolume : row.TradingShares,
      value: listed ? row.TradeValue : row.TransactionAmount
    }, requested, market, url));
}

function indexValue(requested, name, close, points, percent, source) {
  if (!(close > 0) || points === null || percent === null
    || !Number.isFinite(percent) || Math.sign(points) !== Math.sign(percent) && Math.abs(points) >= close * .00005) {
    fail('invalid_index');
  }
  return {'日期': requested, '指數': name, '收盤指數': close, '漲跌點數': points, '漲跌百分比': percent, source};
}

function reportIndex(report, requested, market, url) {
  const listed = market === 'TWSE';
  const name = listed ? '發行量加權股價指數' : '櫃買指數';
  const close = listed ? '收盤指數' : '收市指數';
  const points = listed ? '漲跌點數' : '漲跌';
  const pct = listed ? '漲跌百分比(%)' : '漲跌幅度(%)';
  const tables = datedTables(report, requested);
  const table = selectTable(tables, ['指數', close, points, pct]);
  const matches = table.data.map(row => readCells(table, row)).filter(row => row['指數'] === name);
  if (matches.length !== 1) fail('missing_or_duplicate_index');
  const row = matches[0];
  const sign = listed ? row['漲跌(+/-)'] : '';
  const direction = sign || row[pct];
  return indexValue(requested, name, number(row[close]), signed(row[points], direction),
    signed(row[pct], sign), url);
}

function openIndex(rows, requested, market, url) {
  const listed = market === 'TWSE';
  const name = listed ? '發行量加權股價指數' : '櫃買指數';
  const key = listed ? '日期' : 'Date';
  if (!Array.isArray(rows) || !rows.length) fail('invalid_index_feed');
  const relevant = listed ? rows.filter(row => clean(row?.['指數']) === name) : rows;
  if (!relevant.length || !relevant.every(row => iso(row?.[key]))) fail('missing_or_invalid_date');
  const matches = relevant.filter(row => iso(row[key]) === requested);
  if (!matches.length) pending('different_date');
  if (matches.length !== 1) fail('duplicate_index');
  const row = matches[0];
  const close = number(listed ? row['收盤指數'] : row.Close);
  const points = listed ? signed(row['漲跌點數'], row['漲跌'] || row['漲跌百分比']) : number(row.Change);
  const pct = listed ? signed(row['漲跌百分比'], row['漲跌'])
    : points !== null && close - points > 0 ? Number((100 * points / (close - points)).toFixed(2)) : null;
  return indexValue(requested, name, close, points, pct, url);
}

function flows(report, requested, url) {
  if (!report || !/^ok$/i.test(report.stat)) {
    if (/沒有符合|查無|無資料|尚無/.test(report?.stat)) pending('not_published');
    fail('invalid_flow_report');
  }
  const table = selectTable(report.tables || [report], ['單位名稱', '買進金額', '賣出金額', '買賣差額']);
  assertDate(requested, report.date, titleDate(table.title));
  const notes = Array.isArray(report.notes) ? report.notes.map(clean) : [];
  const scope = notes.find(note => /統計資訊|本統計/.test(note) && note.includes('鉅額'));
  if (!scope) fail('missing_flow_scope');
  const excluded = /(?:不含|不包括|不包含)[^。；;]*鉅額/.test(scope);
  const included = /(?:^|資訊|統計)(?:包括|包含|含)[^。；;]*鉅額/.test(scope.split(/，(?:不含|不包括|不包含)/)[0]);
  if (excluded === included) fail('unknown_flow_scope');
  const labels = [
    ['foreign', /^外資及陸資/], ['trust', /^投信/],
    ['dealerSelf', /^自營商\s*[（(]自行買賣/], ['dealerHedge', /^自營商\s*[（(]避險/],
    ['total', /^合計$/]
  ];
  const totalRows = table.data.map(row => readCells(table, row));
  const sums = Object.fromEntries(labels.map(([key, pattern]) => {
    const matches = totalRows.filter(row => pattern.test(row['單位名稱']));
    if (matches.length !== 1) fail('missing_or_duplicate_flow_category');
    const row = matches[0];
    const [buy, sell, net] = ['買進金額', '賣出金額', '買賣差額'].map(col => number(row[col]));
    if (![buy, sell, net].every(Number.isSafeInteger) || buy < 0 || sell < 0 || buy - sell !== net) fail('flow_row_mismatch');
    return [key, net];
  }));
  if (sums.foreign + sums.trust + sums.dealerSelf + sums.dealerHedge !== sums.total) fail('flow_total_mismatch');
  return {date: requested, unit: 'TWD', ...sums, source: url, scope,
    includesBlockTrades: included, ...(excluded && notes.some(note => /投信.*(?:不含|不包含).*綜合帳戶/.test(note))
      ? {trustIncludesOmnibusAccounts: false} : {})};
}

function materialInfo(rows, requested, market, codes, url) {
  if (!Array.isArray(rows)) fail('invalid_announcement_feed');
  if (!rows.length) pending('no_dated_coverage');
  const listed = market === 'TWSE';
  const records = rows.map(row => {
    const date = iso(row?.['發言日期']);
    const publication = iso(listed ? row?.['出表日期'] : row?.Date);
    const code = clean(listed ? row?.['公司代號'] : row?.SecuritiesCompanyCode);
    const name = clean(listed ? row?.['公司名稱'] : row?.CompanyName);
    const title = clean(row?.['主旨'] ?? row?.['主旨 ']).replace(/\s+/g, ' ');
    const time = clean(row?.['發言時間']).padStart(6, '0');
    if (!date || !publication || publication < date || !/^[0-9A-Z.]{2,10}$/.test(code)
      || !title || !clean(row?.['發言時間']) || !/^([01]\d|2[0-3])[0-5]\d[0-5]\d$/.test(time)) fail('invalid_announcement_row');
    return {code, name, date, time: time.match(/../g).join(':'), title, clause: clean(row['符合條款']), source: url};
  });
  // A daily feed with mixed dates can confirm individual rows, but cannot
  // establish that this was the complete daily report for the requested date.
  const exact = records.filter(row => row.date === requested);
  if (!exact.length) pending('different_announcement_date');
  const items = new Map(exact.filter(row => codes.has(row.code))
    .map(row => [[row.code, row.date, row.time, row.title].join('|'), row]));
  return {complete: exact.length === records.length, items: [...items.values()]};
}

function calendar(report, requested) {
  if (!/^ok$/i.test(report?.stat) || !Array.isArray(report.data)
    || !Array.isArray(report.fields) || !report.data.length) fail('invalid_calendar');
  const year = Number(requested.slice(0, 4));
  const yearLabel = clean(report.title).match(/^(\d{3,4})\s*年市場開休市日期/);
  const declared = Number(report.queryYear || iso(report.date).slice(0, 4) || yearLabel?.[1]);
  if (declared && declared !== year && declared + 1911 !== year) pending('wrong_calendar_year');
  if (!report.data.some(row => iso(row[0]).startsWith(year + '-'))) pending('wrong_calendar_year');
  const table = selectTable([report], ['日期', '名稱']);
  const row = table.data.map(cells => readCells(table, cells)).find(item => iso(item['日期']) === requested);
  const description = row ? [row['名稱'], row['說明']].filter(Boolean).join(' ') : '';
  return /(?:開始|最後)交易日/.test(row?.['名稱'] ?? '') ? {closed: false, description}
    : {closed: /放假|補假|休市|市場無交易|僅辦理結算/.test(description), description};
}

async function download(url, format) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, {signal: AbortSignal.timeout(12_000), headers: {
        'User-Agent': 'TaiwanStockResearch/1.0', 'Accept': format === 'html' ? 'text/html' : 'application/json'
      }});
      if (!res.ok) {
        if (attempt === 0 && (res.status === 429 || res.status >= 500)) { await delay(800); continue; }
        fail('http_' + res.status);
      }
      return format === 'html' ? await res.text() : await res.json();
    } catch (err) {
      if (err instanceof SourceIssue) throw err;
      if (attempt === 0 && (err instanceof TypeError || err.name === 'TimeoutError')) { await delay(800); continue; }
      fail(err instanceof SyntaxError ? 'invalid_json' : 'network_error');
    }
  }
}

function client(get = download) {
  const requests = new Map();
  return (url, format = 'json') => {
    if (!requests.has(url)) requests.set(url, Promise.resolve().then(() => get(url, format)));
    return requests.get(url);
  };
}

async function attempt(get, [url, parse, format]) {
  try {
    return {status: 'verified', source: url, value: parse(await get(url, format), url)};
  } catch (err) {
    if (!(err instanceof SourceIssue)) throw err;
    return {status: err.pending ? 'pending' : 'source_error', source: url, reason: err.code};
  }
}

function failure(results) {
  const errors = results.filter(r => r.status === 'source_error');
  const issue = (errors.length ? errors : results)[0];
  return issue ? {status: issue.status, source: issue.source, reason: issue.reason}
    : {status: 'pending', reason: 'not_published'};
}

async function first(get, specs) {
  const results = [];
  for (const spec of specs) {
    const result = await attempt(get, spec);
    if (result.status === 'verified') return result;
    results.push(result);
  }
  return failure(results);
}

function sourceUrls(date) {
  const compact = date.replaceAll('-', '');
  const tpexDate = encodeURIComponent(date.replaceAll('-', '/'));
  const year = date.slice(0, 4);
  return {
    listedQuotes: TWSE_API + '/exchangeReport/STOCK_DAY_ALL',
    listedIndex: TWSE_API + '/exchangeReport/MI_INDEX',
    listedDaily: TWSE + '/rwd/zh/afterTrading/MI_INDEX?date=' + compact + '&type=ALLBUT0999&response=json',
    listedHtml: TWSE + '/exchangeReport/MI_INDEX?response=html&type=ALLBUT0999',
    otcQuotes: TPEX + '/openapi/v1/tpex_mainboard_daily_close_quotes',
    otcDaily: TPEX + '/www/zh-tw/afterTrading/otc?date=' + tpexDate + '&type=AL&response=json',
    otcIndex: TPEX + '/www/zh-tw/afterTrading/indexSummary?date=' + tpexDate + '&response=json',
    otcIndexOpen: TPEX + '/openapi/v1/tpex_index',
    flowRwd: TWSE + '/rwd/zh/fund/BFI82U?dayDate=' + compact + '&type=day&response=json',
    flowRwdFull: TWSE + '/rwd/zh/fund/BFI82U?dayDate=' + compact + '&response=json',
    flowHtmlRegular: TWSE + '/fund/BFI82U?response=html&type=day',
    flowHtmlFull: TWSE + '/fund/BFI82U?dayDate=&response=html',
    listedAnnouncements: TWSE_API + '/opendata/t187ap04_L',
    otcAnnouncements: TPEX + '/openapi/v1/mopsfin_t187ap04_O',
    calendar: TWSE + '/rwd/zh/holidaySchedule/holidaySchedule?date=' + year + '0101&response=json',
    calendarHtml: TWSE + '/holidaySchedule/holidaySchedule?date=' + year + '0101&response=html',
    mopsHistory: MOPS_HISTORY
  };
}

module.exports = {
  SourceIssue, iso, htmlReport, calendar, quotes: {reportQuotes, openQuotes}, reportIndex, openIndex,
  flows, materialInfo, client, first, attempt, failure, sourceUrls
};
