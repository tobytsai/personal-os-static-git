'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {collect, run} = require('./update-stock-close.cjs');
const {SourceIssue, iso, flows, htmlReport, materialInfo, openIndex, sourceUrls} = require('./stock-close-sources.cjs');

const date = '2026-12-02';
const now = new Date('2026-12-03T00:15:00Z');
const urls = sourceUrls(date);
const watch = [{code: '2408', name: '南亞科'}, {code: '2317', name: '鴻海'}];
const market = {stat: 'ok', fields: ['日期', '名稱', '說明'],
  data: [['2026-12-25', '行憲紀念日', '依規定放假1日。']]};

function daily(codes = watch.map(({code}) => code)) {
  return {stat: 'OK', date: '20261202', tables: [
    {title: '115年12月02日 價格指數', fields: ['指數', '收盤指數', '漲跌(+/-)', '漲跌點數', '漲跌百分比(%)'],
      data: [['發行量加權股價指數', '41,252.01', '-', '288.03', '-0.69']]},
    {title: '115年12月02日 每日收盤行情',
      fields: ['證券代號', '證券名稱', '收盤價', '開盤價', '最高價', '最低價', '漲跌(+/-)', '漲跌價差', '成交股數', '成交金額'],
      data: codes.map(code => [code, '測試公司', '357.5', '369', '391', '352', '−', '11.5', '53,428,053', '19,958,887,659'])}
  ]};
}

const otcReport = {
  stat: 'ok', date: '20261202', tables: [
    {date: '115/12/02', fields: ['指數', '收市指數', '漲跌', '漲跌幅度(%)'], data: [['櫃買指數', '310.92', '-6.54', '-2.06']]},
    {date: '115/12/02', fields: ['報酬指數', '收市指數', '漲跌', '漲跌幅度(%)'], data: [['櫃買指數', '578.41', '-12.18', '-2.06']]}
  ]
};

function flow(includesBlocks) {
  return {stat: 'OK', date: '20261202', title: '115年12月02日 三大法人買賣金額統計表',
    fields: ['單位名稱', '買進金額', '賣出金額', '買賣差額'],
    data: [['外資及陸資(不含外資自營商)', 10, 15, -5], ['投信', 20, 9, 11],
      ['自營商(自行買賣)', 3, 9, -6], ['自營商(避險)', 1, 2, -1], ['合計', 34, 35, -1]],
    notes: [includesBlocks ? '本統計資訊含一般、零股、盤後定價、鉅額，不含拍賣、標購。'
      : '本統計資訊含一般、零股、盤後定價，不含鉅額、拍賣、標購。']};
}

const ann = (code = '2408', speech = '1151202') => ({
  '出表日期': '1151203', '發言日期': speech, '發言時間': '95631',
  '公司代號': code, '公司名稱': '測試公司', '主旨 ': '受邀參加法人說明會', '符合條款': '第12款'
});

function transport(overrides = {}) {
  return async url => {
    const records = {
      [urls.calendar]: market,
      [urls.listedDaily]: daily(),
      [urls.otcIndex]: otcReport,
      // The type=day endpoint can return the all-trades report.
      [urls.flowRwd]: flow(true),
      [urls.flowRwdFull]: flow(false),
      [urls.listedAnnouncements]: [ann(), ann(), ann('9999')]
    };
    const value = Object.hasOwn(overrides, url) ? overrides[url] : records[url];
    if (value == null) throw new SourceIssue('network_error');
    return value;
  };
}

function verify(overrides, options = {}) {
  return collect({date, now, watch, get: transport(overrides), ...options});
}

test('normalizes official Gregorian and ROC dates, rejecting impossible dates', () => {
  assert.equal(iso('115年12月02日'), date);
  assert.equal(iso('20261202'), date);
  assert.equal(iso('2026-02-30'), '');
});

test('verifies two indices, observes BFI82U scope notes, and deduplicates exact speech dates', async () => {
  const {report, snapshot} = await verify();
  assert.equal(report.status, 'verified');
  assert.equal(snapshot.quotes['2408'].ChangePercent, -3.12);
  assert.equal(snapshot.tpexIndex['收盤指數'], 310.92);
  assert.equal(snapshot.tpexIndex['漲跌點數'], -6.54);
  assert.match(snapshot.institutionalRegularSession.source, /response=json/);
  assert.equal(snapshot.institutionalRegularSession.includesBlockTrades, false);
  assert.equal(snapshot.institutional.includesBlockTrades, true);
  const announcements = snapshot.closingSummary.companyAnnouncements;
  assert.equal(announcements.items.length, 1);
  assert.equal(announcements.items[0].time, '09:56:31');
});

test('uses the dated TWSE HTML fallback when JSON fails, rejecting any other date', async () => {
  const table = ({title, fields, data}) => '<table><thead><tr><th>' + title + '</th></tr><tr>'
    + fields.map(field => '<th>' + field + '</th>').join('') + '</tr></thead><tbody>'
    + data.map(row => '<tr>' + row.map(cell => '<td>' + cell + '</td>').join('') + '</tr>').join('') + '</tbody></table>';
  const html = daily().tables.map(table).join('');
  const valid = await verify({[urls.listedDaily]: null, [urls.listedHtml]: html});
  assert.equal(valid.snapshot.quotes['2408'].source, urls.listedHtml);
  const stale = await verify({[urls.listedDaily]: null, [urls.listedHtml]: html.replaceAll('12月02日', '12月01日')});
  assert.equal(stale.snapshot, null);
});

test('rejects absent or conflicting dates rather than using the date in the URL', async () => {
  const undated = daily();
  delete undated.date;
  undated.tables.forEach(t => delete t.title);
  assert.equal((await verify({[urls.listedDaily]: undated})).snapshot, null);
  const conflicting = {...daily(), date: '20261201'};
  assert.equal((await verify({[urls.listedDaily]: conflicting})).snapshot, null);
});

test('selects the requested TPEx index row even when a prior day appears first', () => {
  const data = [{Date: '20261201', Close: '317.46', Change: '14.37'},
    {Date: '20261202', Close: '310.92', Change: '-6.54'}];
  const index = openIndex(data, date, 'TPEx', urls.otcIndexOpen);
  assert.equal(index['漲跌百分比'], -2.06);
  assert.throws(() => openIndex(data, '2026-12-03', 'TPEx', urls.otcIndexOpen), {code: 'different_date'});
});

test('does not substitute one institutional scope for the other', async () => {
  const first = await verify({[urls.flowRwdFull]: flow(true)});
  assert.equal(first.snapshot.institutionalRegularSession, null);
  assert.equal(first.report.sections.flowsRegular.status, 'pending');
  const {snapshot} = await verify();
  const retry = await verify({[urls.flowRwdFull]: flow(true)}, {previous: snapshot});
  assert.deepEqual(retry.snapshot.institutionalRegularSession, snapshot.institutionalRegularSession);
  assert.equal(retry.report.sections.flowsRegular.lastAttempt, 'pending');
});

test('marks disagreement between two same-scope institutional reports', async () => {
  const newer = flow(true);
  newer.data[1].splice(1, 3, 21, 9, 12);
  newer.data.at(-1).splice(1, 3, 35, 35, 0);
  const {report, snapshot} = await verify({[urls.flowRwdFull]: newer});
  assert.equal(report.sections.flowsIncludingBlockTrades.reason, 'conflicting_same_scope_flows');
  assert.equal(snapshot.institutionalIncludingBlockTrades, null);
});

test('rejects flow totals off by one dollar and recognizes the HTML report notes', () => {
  const mismatch = flow(true);
  mismatch.data.at(-1).splice(1, 3, 34, 34, 0);
  assert.throws(() => flows(mismatch, date, urls.flowRwd), {code: 'flow_total_mismatch'});
  const valid = flow(false);
  const html = '<table><thead><tr><th><div>' + valid.title + '</div></th></tr><tr>'
    + valid.fields.map(x => '<th>' + x + '</th>').join('') + '</tr></thead><tbody>'
    + valid.data.map(row => '<tr>' + row.map(x => '<td>' + x + '</td>').join('') + '</tr>').join('')
    + '</tbody></table><li>' + valid.notes[0] + '</li>';
  assert.equal(flows(htmlReport(html), date, urls.flowHtmlRegular).includesBlockTrades, false);
});

test('requires exact-dated announcement coverage before interpreting an empty watchlist result', async () => {
  const stale = await verify({[urls.listedAnnouncements]: [ann('2408', '1151201')]});
  assert.equal(stale.report.sections.announcements.status, 'pending');
  assert.deepEqual(stale.snapshot.closingSummary.companyAnnouncements.items, []);
  const empty = await verify({[urls.listedAnnouncements]: []});
  assert.equal(empty.report.sections.announcements.status, 'pending');
  const missing = await verify({[urls.listedAnnouncements]: null});
  assert.equal(missing.report.sections.announcements.status, 'source_error');
  const covered = await verify({[urls.listedAnnouncements]: [ann('9999')]});
  assert.equal(covered.report.sections.announcements.status, 'verified');
  assert.equal(covered.report.sections.announcements.count, 0);
});

test('keeps matching announcements on mixed dates without claiming complete coverage', async () => {
  const {report, snapshot} = await verify({[urls.listedAnnouncements]: [ann(), ann('2317', '1151201')]});
  assert.equal(report.sections.announcements.status, 'pending');
  assert.equal(snapshot.closingSummary.companyAnnouncements.items.length, 1);
});

test('validates TPEx announcement fields separately', () => {
  const row = {Date: '1151203', '發言日期': '1151202', '發言時間': '181350',
    SecuritiesCompanyCode: '1234', CompanyName: '測試上櫃', '主旨': '測試'};
  const results = materialInfo([row], date, 'TPEx', new Set(['1234']), urls.otcAnnouncements);
  assert.equal(results.complete, true);
  assert.equal(results.items[0].code, '1234');
});

test('blocks partial publication and rejects missing volume or duplicate rows', async () => {
  const absent = await verify({[urls.listedDaily]: daily(['2408'])});
  assert.equal(absent.snapshot, null);
  assert.deepEqual(absent.report.sections.quotes.missingCodes, ['2317']);
  const duplicate = await verify({[urls.listedDaily]: daily(['2408', '2317', '2317'])});
  assert.equal(duplicate.snapshot, null);
  assert.deepEqual(duplicate.report.sections.quotes.invalidCodes, ['2317']);
  const broken = daily();
  broken.tables[1].data[1][8] = '';
  assert.equal((await verify({[urls.listedDaily]: broken})).snapshot, null);
});

test('records explicit no-trading quote rows and handles non-comparable prices', async () => {
  const report = daily();
  report.tables[1].data[0][6] = 'X';
  report.tables[1].data[1].splice(2, 8, '--', '--', '--', '--', '', '0', '0', '0');
  const {snapshot} = await verify({[urls.listedDaily]: report});
  assert.equal(snapshot.quotes['2408'].ChangePercent, null);
  assert.equal(snapshot.noTrade['2317'].status, 'no_trade');
});

test('keeps holiday, weekend, early morning, and outage statuses distinct', async () => {
  const weekend = await verify({}, {date: '2026-12-05'});
  assert.equal(weekend.report.status, 'non_trading_day');
  const holidayDate = '2026-12-25';
  const holiday = await verify({[sourceUrls(holidayDate).calendar]: market}, {date: holidayDate});
  assert.equal(holiday.report.status, 'non_trading_day');
  const morning = await verify({}, {now: new Date('2026-12-02T03:00:00Z')});
  assert.equal(morning.report.status, 'pending');
  const outage = await verify({[urls.listedDaily]: null, [urls.calendar]: null, [urls.otcIndex]: null});
  assert.equal(outage.report.status, 'source_error');
  assert.equal(outage.snapshot, null);
});

function tempRepo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stock-close-test-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  fs.mkdirSync(path.join(root, 'public/data/stocks-history'), {recursive: true});
  fs.copyFileSync(path.join(__dirname, '../public/stock-workspace.js'), path.join(root, 'public/stock-workspace.js'));
  const stockPage = fs.readFileSync(path.join(root, 'public/stock-workspace.js'), 'utf8');
  const codes = [...stockPage.match(/const DEFAULTS=\[([\s\S]*?)\]\.map\(/)[1].matchAll(/\['([^']+)'/g)].map(([, code]) => code);
  return {root, codes, data: path.join(root, 'public/data')};
}

test('dry runs and partial days preserve the latest and history files', async t => {
  const {root, codes, data} = tempRepo(t);
  const latest = path.join(data, 'stocks-latest.json');
  const prior = '{"tradeDate":"2026-12-01","quotes":{}}';
  fs.writeFileSync(latest, prior);
  const full = transport({[urls.listedDaily]: daily(codes)});
  assert.ok((await run({root, now, date, dryRun: true, get: full})).snapshot);
  assert.equal(fs.readFileSync(latest, 'utf8'), prior);
  assert.deepEqual(fs.readdirSync(path.join(data, 'stocks-history')), []);
  await run({root, now, date, get: transport()});
  assert.equal(fs.readFileSync(latest, 'utf8'), prior);
  assert.deepEqual(fs.readdirSync(path.join(data, 'stocks-history')), []);
  assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'stocks-update-status.json'))).date, date);
});

test('a same-day rerun is idempotent and a historical repair cannot roll back latest', async t => {
  const {root, codes, data} = tempRepo(t);
  const get = transport({[urls.listedDaily]: daily(codes)});
  const opts = {root, now, date, get};
  const latest = path.join(data, 'stocks-latest.json');
  const historical = path.join(data, 'stocks-history', date + '.json');
  await run(opts);
  const written = fs.readFileSync(historical, 'utf8');
  await run({...opts, now: new Date(+now + 3_600_000)});
  assert.equal(fs.readFileSync(historical, 'utf8'), written);
  assert.equal(fs.readFileSync(latest, 'utf8'), written);
  const newer = '{"tradeDate":"2026-12-03","quotes":{}}';
  fs.writeFileSync(latest, newer);
  await run(opts);
  assert.equal(fs.readFileSync(latest, 'utf8'), newer);
});

test('morning reconciliation uses Taipei dates and targets Friday on Monday', async t => {
  const {root} = tempRepo(t);
  const result = await run({root, now: new Date('2026-12-07T00:15:00Z'), previousDay: true, dryRun: true, get: transport()});
  assert.equal(result.report.date, '2026-12-04');
  await assert.rejects(run({root, now, date: '2026-02-30', dryRun: true}), /Invalid requested trading date/);
});
