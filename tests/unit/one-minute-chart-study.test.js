import test from 'node:test';
import assert from 'node:assert/strict';
import { CompletedMinuteCandles, readOneMinuteChart, observeChartReading, chartReadingSettlement }
  from '../../src/research/oneMinuteChartStudy.js';
import { estimateMetalEntry, MetalsObserver, publicMetalRead } from '../../src/research/metalsObserver.js';

const bar = (i, open, high, low, close) => ({start: i * 60_000, open, high, low, close});
const cluster = [
  bar(0, 105, 106, 100, 104),
  bar(1, 105, 106, 100.5, 103),
  bar(2, 103, 107, 103, 106.5),
];
const mirror = b => bar(b.start / 60_000, 220-b.open, 220-b.low, 220-b.high, 220-b.close);

test('chart reader uses completed continuous candles and drops gapped candles', () => {
  const candles = new CompletedMinuteCandles();
  const ticks = Array.from({length:31}, (_, i) => ({sourceAt:i*2000, price:100+i}));
  candles.ingest(ticks.slice(0,-1), 59_999);
  assert.equal(candles.closed.length, 0);
  candles.ingest(ticks, 60_000);
  assert.deepEqual(candles.closed[0], {start:0, open:100, high:129, low:100, close:129, contiguous:true});
  candles.ingest([{sourceAt:65_000,price:140},{sourceAt:120_000,price:141}], 120_000);
  assert.equal(candles.closed.length, 1);
  assert.equal(readOneMinuteChart([cluster[0], cluster[1], {...cluster[2],start:180_000}], 105).length, 0);
});

test('chart reader sees lower-wick follow-through, its mirror and strike changes', () => {
  const yes = readOneMinuteChart(cluster, 105);
  assert.ok(yes.some(x => x.pattern === 'wick_cluster_with_follow_through' && x.side === 'yes'));
  assert.ok(yes.some(x => x.pattern === 'strike_reclaim'));
  const no = readOneMinuteChart(cluster.map(mirror), 115);
  assert.ok(no.some(x => x.pattern === 'wick_cluster_with_follow_through' && x.side === 'no'));
  assert.ok(no.some(x => x.pattern === 'strike_loss'));
  assert.ok(!readOneMinuteChart([...cluster.slice(0,2),bar(2,103,107,102,102.5)], 105)
    .some(x => x.pattern === 'wick_cluster_with_follow_through'));
});

test('chart reader recognizes a retest and waits for a staircase break', () => {
  const retest = [bar(0,100,107,99,106),bar(1,106,107,102,104),bar(2,104,110,103,109)];
  assert.ok(readOneMinuteChart(retest, 105).some(x => x.pattern === 'three_candle_wick_retest'));
  const descending = [
    bar(0,110,112,108,109),bar(1,109,110,106,107),
    bar(2,107,108,104,105),bar(3,105,106,102,103),
  ];
  const bounce = bar(4,103,106,102,105);
  const breakHigher = bar(4,103,108,102,107);
  assert.ok(!readOneMinuteChart([...descending,bounce], 104).some(x => x.pattern === 'staircase_break'));
  assert.ok(readOneMinuteChart([...descending,breakHigher], 104)
    .some(x => x.pattern === 'staircase_break' && x.side === 'yes'));
});

test('chart reader captures immediate and next-quote paper prices and cancels a failed reclaim', () => {
  const row = {closeTime:new Date(240_000).toISOString(),target:105,feeType:'quadratic',feeMultiplier:1};
  const book = {yes:{price:.25,size:100}};
  const candles = {closed:cluster,lastAt:180_000,current:{close:99}};
  const observe = (at, quote=book) => observeChartReading({row,book:quote,candles,at,estimate:estimateMetalEntry});
  observe(180_000);
  assert.equal(row.chartReading.lastDecision,'NO_CONFIRMED_PATTERN');
  candles.lastAt = 181_000;
  candles.current.close = 106;
  observe(181_000);
  assert.equal(row.chartReading.signal.side,'yes');
  candles.lastAt = 186_000;
  observe(186_000,{yes:{price:.50,size:3}});
  const result = chartReadingSettlement({...row,result:'yes'});
  assert.equal(result.signal.tenDollar.price,.25);
  assert.equal(result.nextQuote.tenDollar.count,3);
});

test('BTC chart observer records an official paper settlement without running underdog or decision models', async () => {
  const ticker = 'KXBTC15M-TEST';
  const row = {asset:'BTC',ticker,closeTime:new Date(240_000).toISOString(),target:105,
    feeType:'quadratic',feeMultiplier:1};
  let now=180_000;
  const log=[];
  const observer=new MetalsObserver({
    now:()=>now, chartStudyEnabled:true, log:event=>log.push(event), underdogEnabled:true,
    decisionStudyEnabled:true, store:{load:()=>({version:1,markets:{[ticker]:row},totals:{}}),save:()=>{}},
    read:async route=>route.endsWith('depth=1') ? {orderbook:{yes:[[74,40]],no:[[25,40]]}}
      : {market:{ticker,status:'settled',result:'yes'}},
  });
  observer.current.BTC={ticker,close_time:row.closeTime};
  observer.chartCandles.set('BTC',{closed:cluster,lastAt:now,current:{close:106}});
  await observer.observe('BTC');
  assert.equal(observer.state.markets[ticker].chartReading.signal.side,'yes');
  assert.equal(observer.state.markets[ticker].underdogStudy,undefined);
  assert.equal(observer.state.markets[ticker].decisionStudy,undefined);
  now=241_000;
  await observer.settleOne();
  assert.equal(log.filter(event=>event.event==='PAPER_CHART_SETTLED').length,1);
  assert.ok(log.find(event=>event.event==='PAPER_CHART_SETTLED').signal.oneDollar.pnl>0);
});


test('BTC chart market reads require opt-in and remain limited to public routes', async t => {
  const fetch = t.mock.method(globalThis,'fetch',async (url, options) => {
    assert.equal(options.method,'GET');
    assert.match(url,/KXBTC15M/);
    return {ok:true,json:async()=>({})};
  });
  const path='/markets/KXBTC15M-TEST/orderbook?depth=1';
  await assert.rejects(publicMetalRead(path),/not allowed/);
  await publicMetalRead(path,{allowBtcChart:true});
  await publicMetalRead('/markets?series_ticker=KXBTC15M&status=open&limit=100',{allowBtcChart:true});
  await assert.rejects(publicMetalRead('/portfolio/orders',{allowBtcChart:true}),/not allowed/);
  assert.equal(fetch.mock.callCount(),2);
});
