import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateMetalEntry, MetalsObserver } from '../../src/research/metalsObserver.js';
import { observeSettlementDecision, settleSettlementDecision } from '../../src/research/settlementDecisionStudy.js';

const at = 1_790_000_000_000;
const ticker = 'KXGOLD15M-TEST';
const key = 'GOLD/31-90/within-range/recent-crossing';
const book = {yes: {price: .90, size: 500}, no: {price: .12, size: 5}, yesBid: .88, noBid: .10};
const proxy = {
  status: 'FRESH_PROXY', sourceAt: at, price: 100.6,
  movement: {15: {priceChange: .4}, 60: {range: 2}},
};
const history = [{sourceAt: at - 2000, price: 99.9}, {sourceAt: at - 1000, price: 100.02}];
const makeRow = () => ({ticker, asset: 'GOLD', closeTime: new Date(at + 60_000).toISOString(),
  target: 100, feeType: 'quadratic', feeMultiplier: 1});
const observe = (row, training, overrides = {}) => observeSettlementDecision({
  row, book, proxy, history, at, training, estimate: estimateMetalEntry, ...overrides,
});

test('settlement decision learns once per window from passes and keeps pre-settlement forecasts', () => {
  const row = makeRow();
  const next = {};
  observe(row, {});
  observe(row, {}, {at: at + 1000});
  assert.equal(row.decisionStudy.reasons.TOO_FEW_COMPARABLE_WINDOWS, 2);
  assert.equal(row.decisionStudy.signal, undefined);
  assert.equal(row.decisionStudy.forecasts['31-90'].features.crossings, 1);
  assert.equal(row.decisionStudy.forecasts['31-90'].features.secondsHeldOnSide, 1);
  assert.equal(row.decisionStudy.favoriteBenchmark.count, 331);
  assert.equal(next.settlementDecisionTraining, undefined);

  const report = settleSettlementDecision(next, {...row, result: 'no'});
  assert.deepEqual(next.settlementDecisionTraining[key], {wins: 0, count: 1});
  assert.equal(report.forecasts['31-90'].modelBrier, null);
  assert.ok(report.forecasts['31-90'].marketBrier > .75);
  assert.ok(report.favoriteBenchmark.pnl < -299);
});

test('settlement decision scores both sides and caps the delayed plan at available size', () => {
  const row = makeRow();
  const training = {[key]: {wins: 70, count: 100}};
  observe(row, training);
  assert.deepEqual(row.decisionStudy.lastComparison.candidates.map(x => x.side), ['no', 'yes']);
  assert.equal(row.decisionStudy.signal.side, 'no');
  assert.equal(row.decisionStudy.signal.largerPaper.count, 5);
  observe(row, training, {at: at + 5000, proxy: {...proxy, sourceAt: at + 5000},
    book: {...book, no: {price: .14, size: 2}, yesBid: .86}});
  assert.equal(row.decisionStudy.delayed.largerPaper.count, 2);
  assert.equal(row.decisionStudy.signal.paper.price, .12);
  const report = settleSettlementDecision({}, {...row, result: 'no'});
  assert.ok(report.signal.largerPaper.pnl > report.delayed.largerPaper.pnl);
  assert.ok(Number.isFinite(report.forecasts['31-90'].modelBrier));

  const favorite = makeRow();
  observe(favorite, {[key]: {wins: 100, count: 100}});
  assert.equal(favorite.decisionStudy.signal.side, 'yes');
});

test('settlement decision passes on stale reference and insufficient conservative edge', () => {
  const row = makeRow();
  observe(row, {[key]: {wins: 89, count: 100}});
  assert.equal(row.decisionStudy.lastReason, 'INSUFFICIENT_EDGE');
  const stale = makeRow();
  observe(stale, {}, {at: at + 2001});
  assert.equal(stale.decisionStudy.lastReason, 'REFERENCE_UNAVAILABLE_OR_STALE');
  assert.deepEqual(stale.decisionStudy.trainingSamples, {});
});

test('paper observer persists decision training and emits settlement once', async () => {
  let now = at;
  const row = { ...makeRow(), underdogStudy: {firstAt: at, samples: 1, plans: {}} };
  const logs = [];
  const store = {
    load: () => ({version: 1, markets: {[ticker]: row}, totals: {}}),
    save: () => {},
  };
  const observer = new MetalsObserver({
    now: () => now, store, log: event => logs.push(event), decisionStudyEnabled: true,
    decisionChartOnlyAssets: ['GOLD'],
    proxy: { snapshot: () => proxy, history: {GOLD: history} },
    read: async route => route.includes('orderbook')
      ? {orderbook: {yes: [[88, 5]], no: [[10, 500]]}}
      : {market: {ticker, status: 'settled', result: 'no'}},
  });
  observer.current.GOLD = {ticker, close_time: row.closeTime};
  await observer.observe('GOLD');
  now += 61_000;
  await observer.settleOne();
  now += 61_000;
  await observer.settleOne();
  assert.equal(logs.filter(x => x.event === 'PAPER_DECISION_SETTLED').length, 1);
  assert.ok(!logs.some(x => x.event === 'PAPER_UNDERDOG_SETTLED'));
  assert.deepEqual(observer.state.markets[ticker].underdogStudy, row.underdogStudy);
  assert.deepEqual(observer.state.settlementDecisionTraining[key], {wins: 0, count: 1});
});
