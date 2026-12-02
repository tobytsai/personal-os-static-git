'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {isDeepStrictEqual} = require('node:util');
const official = require('./stock-close-sources.cjs');

const ROOT = path.resolve(__dirname, '..');
const DATA = 'public/data';
const LATEST = 'stocks-latest.json';
const STATUS = 'stocks-update-status.json';
const TAIPEI_DATE = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Taipei', dateStyle: 'short'});
const TAIPEI_HOUR = new Intl.DateTimeFormat('en-GB', {timeZone: 'Asia/Taipei', hour: '2-digit', hourCycle: 'h23'});

function defaultStocks(root) {
  const file = fs.readFileSync(path.join(root, 'public/stock-workspace.js'), 'utf8');
  const match = file.match(/const DEFAULTS=\[([\s\S]*?)\]\.map\(/);
  if (!match) throw new Error('Cannot parse publicly defined default watchlist');
  const items = [...match[1].matchAll(/\['([0-9A-Z.]+)','([^']+)','([^']+)'\]/g)]
    .map(([, code, name, sector]) => ({code, name, sector}));
  if (items.length < 10 || new Set(items.map(x => x.code)).size !== items.length) {
    throw new Error('Public watchlist is incomplete or has duplicate symbols');
  }
  return items;
}

const describe = ({value, ...status}) => status;
const sourceSet = (...values) => [...new Set(values.filter(Boolean))];

function withPrevious(result, previous, dateProperty, date) {
  if (result.status === 'verified') return result;
  if (previous?.[dateProperty] !== date) return result;
  return {
    status: 'verified', value: previous, source: previous.source,
    lastAttempt: result.status, reason: result.reason
  };
}

async function collectQuotes(get, specs, watch, previous) {
  const records = {};
  const failed = new Set();
  const invalid = new Set();
  const issues = [];
  for (const [market, plans] of specs) {
    const complete = watch.every(({code}) => records[code]);
    const otherMarket = Object.values(previous?.quotes || {}).some(record => record.market === market);
    if (complete && !otherMarket) continue;
    const results = [];
    for (const plan of plans) {
      const result = await official.attempt(get, plan);
      results.push(describe(result));
      if (result.status !== 'verified') continue;
      for (const code of result.value.invalid) invalid.add(code);
      for (const [code, record] of Object.entries(result.value.records)) {
        if (failed.has(code)) continue;
        if (records[code]?.market && records[code].market !== market) {
          delete records[code];
          failed.add(code);
          continue;
        }
        records[code] ??= record;
      }
      if (watch.every(({code}) => records[code])) break;
    }
    issues.push(...results.filter(result => result.status !== 'verified'));
  }
  return {records, conflicts: failed, invalid, issues};
}

function releaseStatus(sections) {
  const statuses = Object.values(sections).map(item => item.status);
  if (statuses.every(status => status === 'verified')) return 'verified';
  return statuses.includes('source_error') ? 'source_error' : 'pending';
}

function reportClose(snapshot, watch, previous) {
  const previousSummary = previous?.closingSummary || {};
  const comparable = Object.values(snapshot.quotes).filter(q => q.ChangePercent != null);
  const results = comparable.map(q => ({
    code: q.Code, name: watch.find(s => s.code === q.Code)?.name || q.Name,
    close: q.ClosingPrice, change: q.Change, pct: q.ChangePercent
  }));
  const up = results.filter(q => q.change > 0).sort((a, b) => b.pct - a.pct);
  const down = results.filter(q => q.change < 0).sort((a, b) => a.pct - b.pct);
  const incomparable = Object.values(snapshot.quotes).filter(q => q.ChangePercent == null).map(q => q.Code);
  const unchanged = Object.keys(snapshot.quotes).length === Object.keys(previous?.quotes || {}).length
    && Object.values(snapshot.quotes).every(q => {
      const p = previous?.quotes?.[q.Code];
      return p?.Date === q.Date && p.ClosingPrice === q.ClosingPrice
        && p.Change === q.Change && p.TradeVolume === q.TradeVolume;
    });
  const {nextWatch, ...summary} = previousSummary;
  return {
    ...summary, ...(unchanged && nextWatch ? {nextWatch} : {}),
    tradeDate: snapshot.tradeDate,
    indexClose: snapshot.index?.['收盤指數'] ?? null,
    indexChange: snapshot.index?.['漲跌點數'] ?? null,
    indexChangePct: snapshot.index?.['漲跌百分比'] ?? null,
    tpexIndexClose: snapshot.tpexIndex?.['收盤指數'] ?? null,
    tpexIndexChange: snapshot.tpexIndex?.['漲跌點數'] ?? null,
    tpexIndexChangePct: snapshot.tpexIndex?.['漲跌百分比'] ?? null,
    watchlistUp: up.length, watchlistDown: down.length, watchlistFlat: results.length - up.length - down.length,
    watchlistChangeNotComparable: incomparable.length, watchlistChangeNotComparableCodes: incomparable,
    topGainers: up.slice(0, 5), topDecliners: down.slice(0, 5),
    institutionalNetTWD: snapshot.institutional?.total ?? null
  };
}

async function collect({date, now, watch, previous, get: transport}) {
  const urls = official.sourceUrls(date);
  const get = official.client(transport);
  const statuses = ['quotes', 'weightedIndex', 'otcIndex', 'flowsRegular', 'flowsIncludingBlockTrades', 'announcements'];
  const skipped = (status, reason, source) => ({
    report: {date, status, reason, ...(source ? {source} : {}), quoteCount: 0, watchlistCount: watch.length,
      sections: Object.fromEntries(statuses.map(key => [key, {status, reason}]))},
    snapshot: null
  });
  const weekday = new Date(date + 'T00:00:00Z').getUTCDay();
  if (weekday === 0 || weekday === 6) return skipped('non_trading_day', 'weekend');

  const dayPlan = official.first(get, [
    [urls.calendar, body => official.calendar(body, date)],
    [urls.calendarHtml, body => {
      const report = official.htmlReport(body);
      return official.calendar({...report.tables[0], stat: 'OK'}, date);
    }, 'html']
  ]);
  // On a weekday before the post-close reporting window, retain yesterday's prices.
  if (date === TAIPEI_DATE.format(now) && Number(TAIPEI_HOUR.format(now)) < 14) {
    const day = await dayPlan;
    if (day.value?.closed) return skipped('non_trading_day', day.value.description, day.source);
    return skipped('pending', 'before_post_close');
  }

  const listedReport = (body, url) => official.quotes.reportQuotes(body, date, 'TWSE', watch, url);
  const batch = [
    ['TWSE', [
      [urls.listedDaily, listedReport],
      [urls.listedHtml, (body, url) => listedReport(official.htmlReport(body), url), 'html'],
      [urls.listedQuotes, (body, url) => official.quotes.openQuotes(body, date, 'TWSE', watch, url)]
    ]],
    ['TPEx', [
      [urls.otcQuotes, (body, url) => official.quotes.openQuotes(body, date, 'TPEx', watch, url)],
      [urls.otcDaily, (body, url) => official.quotes.reportQuotes(body, date, 'TPEx', watch, url)]
    ]]
  ];
  const listedIndex = (body, url) => official.reportIndex(body, date, 'TWSE', url);
  const indexPlan = official.first(get, [
    [urls.listedDaily, listedIndex],
    [urls.listedHtml, (body, url) => listedIndex(official.htmlReport(body), url), 'html'],
    [urls.listedIndex, (body, url) => official.openIndex(body, date, 'TWSE', url)]
  ]);
  const otcPlan = official.first(get, [
    [urls.otcIndex, (body, url) => official.reportIndex(body, date, 'TPEx', url)],
    [urls.otcIndexOpen, (body, url) => official.openIndex(body, date, 'TPEx', url)]
  ]);
  const flowPlan = Promise.all([
    [urls.flowRwd, 'json'], [urls.flowRwdFull, 'json'], [urls.flowHtmlRegular, 'html'], [urls.flowHtmlFull, 'html']
  ].map(([url, format]) => official.attempt(get, [url, (body, source) =>
    official.flows(format === 'html' ? official.htmlReport(body) : body, date, source), format])));
  const [day, quoteResult, rawIndex, rawOtc, allFlows] = await Promise.all([
    dayPlan, collectQuotes(get, batch, watch, previous), indexPlan, otcPlan, flowPlan
  ]);
  if (day.value?.closed) {
    if (Object.keys(quoteResult.records).length || rawIndex.status === 'verified') {
      throw new Error('Official calendar contradicts dated trading records for ' + date);
    }
    return skipped('non_trading_day', day.value.description, day.source);
  }

  const quotes = {};
  const noTrade = {};
  const missing = [];
  for (const {code} of watch) {
    const prior = previous?.quotes?.[code];
    const priorNoTrade = previous?.noTrade?.[code];
    const fresh = quoteResult.records[code];
    const retained = prior?.Date === date && prior.Code === code && prior.ClosingPrice > 0
      && Number.isSafeInteger(prior.TradeVolume) && prior.TradeVolume >= 0 ? prior
      : priorNoTrade?.Date === date && priorNoTrade.Code === code ? priorNoTrade : null;
    const record = fresh || retained;
    if (!record || quoteResult.conflicts.has(code)) {
      missing.push(code);
      continue;
    }
    if (record.status === 'no_trade') {
      noTrade[code] = record;
      continue;
    }
    quotes[code] = {
      ...(prior?.Date === date && prior.ClosingPrice === record.ClosingPrice && prior.Change === record.Change
        && prior.TradeVolume === record.TradeVolume ? prior : {}),
      ...record,
      ChangePercent: record.ChangePercent ?? (record.Change == null || record.ClosingPrice - record.Change <= 0
        ? null : Number((100 * record.Change / (record.ClosingPrice - record.Change)).toFixed(2)))
    };
  }

  const index = withPrevious(rawIndex, previous?.index, '日期', date);
  const otc = withPrevious(rawOtc, previous?.tpexIndex, '日期', date);
  const flowScope = (included, old) => {
    const records = allFlows.filter(s => s.value?.includesBlockTrades === included);
    if (records.length) {
      const {value: first} = records[0];
      const net = ['foreign', 'trust', 'dealerSelf', 'dealerHedge', 'total'];
      const conflict = records.some(({value}) => net.some(key => value[key] !== first[key]));
      return withPrevious(conflict
        ? {status: 'source_error', reason: 'conflicting_same_scope_flows'} : records[0], old, 'date', date);
    }
    const issue = allFlows.some(s => s.status === 'verified')
      ? {status: 'pending', reason: 'flow_scope_not_present'} : official.failure(allFlows);
    return withPrevious(issue, old, 'date', date);
  };
  // Version-one historical records included human-verified scope-specific fields.
  const regular = flowScope(false, previous?.institutionalRegularSession);
  const full = flowScope(true, previous?.institutionalIncludingBlockTrades);

  const byMarket = {'TWSE': new Set(), 'TPEx': new Set()};
  for (const record of [...Object.values(quotes), ...Object.values(noTrade)]) byMarket[record.market]?.add(record.Code);
  const annUrls = {TWSE: urls.listedAnnouncements, TPEx: urls.otcAnnouncements};
  const needed = Object.entries(byMarket).filter(([, codes]) => codes.size || missing.length);
  const annSets = await Promise.all(needed.map(async ([market, codes]) => {
    const filter = new Set([...codes, ...missing]);
    const result = await official.attempt(get, [annUrls[market], (body, url) => official.materialInfo(body, date, market, filter, url)]);
    return [market, result.value?.complete === false ? {...result, status: 'pending', reason: 'mixed_announcement_dates'} : result];
  }));
  const previousAnnouncements = previous?.closingSummary?.companyAnnouncements;
  const mergedAnnouncements = new Map();
  for (const item of [...(previousAnnouncements?.items || []), ...annSets.flatMap(([, r]) => r.value?.items || [])]) {
    if (item.date === date && watch.some(s => s.code === item.code)) {
      mergedAnnouncements.set([item.code, item.time, item.title].join('|'), item);
    }
  }
  const annItems = [...mergedAnnouncements.values()].sort((a, b) => a.time.localeCompare(b.time) || a.code.localeCompare(b.code));
  const annMarkets = Object.fromEntries(annSets.map(([market, result]) => {
    const prior = previousAnnouncements?.coverage?.[market];
    return [market, result.status !== 'verified' && previousAnnouncements?.date === date && prior?.status === 'verified'
      ? {...prior, lastAttempt: result.status, reason: result.reason}
      : describe(result)];
  }));
  const annStatus = releaseStatus({...annMarkets, ...(missing.length ? {unresolvedMarket: {status: 'pending'}} : {})});
  const announcements = {
    date, status: annStatus, coverage: annMarkets, items: annItems,
    asOf: now.toISOString(),
    mopsHistory: urls.mopsHistory
  };
  if (previousAnnouncements?.priorDateItems) announcements.priorDateItems = previousAnnouncements.priorDateItems;
  const priorNote = previousAnnouncements?.priorVerificationNote || previousAnnouncements?.note;
  if (priorNote) announcements.priorVerificationNote = priorNote;
  if (previousAnnouncements && isDeepStrictEqual({...announcements, asOf: undefined}, {...previousAnnouncements, asOf: undefined})) {
    announcements.asOf = previousAnnouncements.asOf;
  }

  const invalidMissing = missing.filter(code => quoteResult.invalid.has(code) || quoteResult.conflicts.has(code));
  const quoteIssue = official.failure(quoteResult.issues);
  const retainedCount = [...Object.keys(quotes), ...Object.keys(noTrade)]
    .filter(code => !quoteResult.records[code]).length;
  const sections = {
    quotes: {status: missing.length ? (invalidMissing.length ? 'source_error' : quoteIssue.status) : 'verified',
      ...(missing.length ? {reason: invalidMissing.length ? 'invalid_or_conflicting_quotes' : quoteIssue.reason} : {}),
      sources: sourceSet(...Object.values(quotes).map(q => q.source), ...Object.values(noTrade).map(q => q.source)),
      missingCodes: missing, invalidCodes: invalidMissing, noTradeCodes: Object.keys(noTrade), retainedCount,
      ...(retainedCount && !missing.length ? {lastAttempt: quoteIssue.status, reason: 'retained_same_date_quotes'} : {})},
    weightedIndex: describe(index), otcIndex: describe(otc), flowsRegular: describe(regular),
    flowsIncludingBlockTrades: describe(full),
    announcements: {status: annStatus, coverage: annMarkets, count: annItems.length, source: urls.mopsHistory}
  };
  const report = {date, status: releaseStatus(sections), quoteCount: Object.keys(quotes).length, watchlistCount: watch.length,
    sections, calendar: describe(day)};
  if (!report.quoteCount || missing.length) return {report, snapshot: null};

  const snapshot = {
    ...previous,
    version: 1, tradeDate: date, generatedAt: now.toISOString(), marketStatus: 'closed', quoteSourceDate: date,
    watchlistCount: watch.length, quoteCount: report.quoteCount, missingCodes: missing, quotes, noTrade,
    index: index.value ?? null, tpexIndex: otc.value ?? null,
    institutional: full.value ?? regular.value ?? null,
    institutionalRegularSession: regular.value ?? null, institutionalIncludingBlockTrades: full.value ?? null,
    sources: {...previous?.sources, stocks: sections.quotes.sources[0], index: index.source,
      tpex: urls.otcQuotes, flows: (full.value ?? regular.value)?.source, daily: urls.listedDaily,
      flowsRegular: regular.source, tpexIndex: otc.source, announcements: urls.listedAnnouncements},
    dataQuality: report
  };
  snapshot.closingSummary = {...reportClose(snapshot, watch, previous), companyAnnouncements: announcements};
  return {report, snapshot};
}

function readJson(file) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

function writeChanged(file, next, old) {
  const stripRunTime = value => value && Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'generatedAt'));
  const serializable = JSON.parse(JSON.stringify(next));
  if (isDeepStrictEqual(stripRunTime(serializable), stripRunTime(old))) return false;
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const temp = file + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(temp, JSON.stringify(serializable, null, 2) + '\n', {flag: 'wx'});
    fs.renameSync(temp, file);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
  return true;
}

async function run({root = ROOT, now = new Date(), date, previousDay = false, dryRun = false, get} = {}) {
  const today = TAIPEI_DATE.format(now);
  const offset = new Date(today + 'T00:00:00Z').getUTCDay() === 1 ? 3 : 1;
  const previousTradingCandidate = TAIPEI_DATE.format(new Date(+now - offset * 86_400_000));
  const data = path.join(root, DATA);
  const latestFile = path.join(data, LATEST);
  const latest = readJson(latestFile);
  const requested = date || (previousDay ? previousTradingCandidate : today);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(requested) || official.iso(requested) !== requested || requested > today) {
    throw new Error('Invalid requested trading date: ' + requested);
  }
  const historyFile = path.join(data, 'stocks-history', requested + '.json');
  const historical = readJson(historyFile);
  const previous = historical?.tradeDate === requested ? historical : latest?.tradeDate === requested ? latest : null;
  const result = await collect({date: requested, now, watch: defaultStocks(root), previous, get});
  if (dryRun) return result;

  if (result.snapshot) {
    // Prepare the dated file before the latest pointer. Git publishes all
    // changed files in the same commit. Manual backfills cannot roll latest back.
    writeChanged(historyFile, result.snapshot, historical);
    if (!latest?.tradeDate || latest.tradeDate <= requested) writeChanged(latestFile, result.snapshot, latest);
  }
  const statusFile = path.join(data, STATUS);
  const oldStatus = readJson(statusFile);
  if ((!oldStatus?.date || oldStatus.date <= requested) && (!latest?.tradeDate || latest.tradeDate <= requested)) {
    writeChanged(statusFile, result.report, oldStatus);
  }
  return result;
}

if (require.main === module) {
  run({date: process.env.STOCK_TRADE_DATE, previousDay: process.argv.includes('--previous-close'),
    dryRun: process.argv.includes('--dry-run')}).then(({report, snapshot}) => {
    console.log(JSON.stringify(report, null, 2));
    const output = process.env.GITHUB_OUTPUT;
    if (output) fs.appendFileSync(output, 'trade_date=' + report.date + '\n');
    const summary = process.env.GITHUB_STEP_SUMMARY;
    if (summary) fs.appendFileSync(summary, '### Stock close: ' + report.date + ' (' + report.status + ')\n\n'
      + Object.entries(report.sections).map(([key, s]) => '- ' + key + ': ' + s.status + (s.reason ? ' (' + s.reason + ')' : '')).join('\n') + '\n');
    if (process.argv.includes('--dry-run') && snapshot) {
      console.log(JSON.stringify({index: snapshot.index, tpexIndex: snapshot.tpexIndex,
        institutionalRegularSession: snapshot.institutionalRegularSession,
        institutionalIncludingBlockTrades: snapshot.institutionalIncludingBlockTrades,
        announcements: snapshot.closingSummary.companyAnnouncements.items}, null, 2));
    }
  }).catch(error => {console.error(error.stack || error); process.exitCode = 1;});
}

module.exports = {collect, run};
