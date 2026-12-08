import test from 'node:test';
import assert from 'node:assert/strict';
import { observeChartReading, chartReadingSettlement } from '../../src/research/oneMinuteChartStudy.js';
import { estimateMetalEntry } from '../../src/research/metalsObserver.js';

function fixture(close = 360_000) {
  const row = {asset:'BTC',ticker:'KXBTC15M-TEST',closeTime:new Date(close).toISOString(),
    target:105,feeType:'quadratic',feeMultiplier:1};
  const candles = {lastAt:180_000,current:{close:106},closed:[
    {start:0,open:105,high:106,low:100,close:104},
    {start:60_000,open:105,high:106,low:100.5,close:103},
    {start:120_000,open:103,high:107,low:103,close:106.5},
  ]};
  const sample = (at, bid, size, price=106, sourceAt=at) => {
    candles.lastAt = sourceAt;
    candles.current.close = price;
    const book = {yes:{price:.25,size:100}, yesBid:bid, no:{price:1-bid,size}};
    observeChartReading({row,book,candles,at,estimate:estimateMetalEntry});
  };
  sample(180_000,.24,100);
  return {row,sample,outcome:result=>chartReadingSettlement({...row,result})};
}

test('paper chart scalp uses executable bid and fees and preserves unsold contracts at settlement', () => {
  const f = fixture();
  f.sample(185_000,.29,100);
  assert.equal(f.row.chartReading.scalps.tenDollar.profitTarget,undefined);
  f.sample(190_000,.40,2.9);
  f.sample(195_000,.90,100);
  const outcome = f.outcome('no').scalpComparison.tenDollar;
  assert.equal(outcome.profitTarget.sale.count,2);
  assert.equal(outcome.profitTarget.sale.fee,.04);
  assert.equal(outcome.profitTarget.sale.bid,.40);
  assert.equal(outcome.profitTarget.remainingAtSettlement,
    f.row.chartReading.signal.tenDollar.count-2);
  assert.ok(Math.abs(outcome.profitTarget.deltaFromHold-.76)<1e-8);
  const win = f.outcome('yes').scalpComparison.tenDollar;
  assert.ok(Math.abs(win.profitTarget.deltaFromHold+1.24)<1e-8);
});

test('paper chart scalp ignores zero depth and only invalidates on a fresh reference', () => {
  const f = fixture();
  f.sample(185_000,.80,0);
  f.sample(190_000,.15,100,99,187_000);
  assert.equal(f.row.chartReading.scalps.oneDollar.chartManaged,undefined);
  f.sample(195_000,.15,100,99);
  assert.equal(f.outcome('no').scalpComparison.oneDollar.chartManaged.sale.reason,'CHART_INVALIDATED');
  assert.equal(f.outcome('no').scalpComparison.oneDollar.profitTarget.sale,null);
});

test('paper chart scalp times out after two minutes or when settlement approaches', () => {
  const long = fixture();
  long.sample(300_000,.20,100);
  assert.equal(long.outcome('no').scalpComparison.oneDollar.chartManaged.sale.reason,'MAX_HOLD');

  const short = fixture(240_000);
  short.sample(225_000,.20,100);
  assert.equal(short.outcome('no').scalpComparison.oneDollar.chartManaged.sale.reason,'CLOSE_APPROACHING');
});
