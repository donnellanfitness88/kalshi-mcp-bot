import test from 'node:test';
import assert from 'node:assert/strict';
import { repeatedCrossingGuard, fxWickVolatilityGuard } from '../../src/engine/repeatedCrossingGuard.js';

for (const [asset, buffer] of Object.entries({EURUSD:.0003, USDJPY:.03, GOLD:4, SILVER:.1})) {
  for (const [side, sign] of [['yes',1],['no',-1]]) {
    test(asset + ' ' + side + ' crossing threshold, equality, touches and incomplete history', () => {
      const evaluate = (moves, offset=0) => repeatedCrossingGuard({allowed:true},asset,side,100,
        180000,offset+(moves.length-1)*1000,moves.map((m,i)=>({price:100+sign*m,sourceAt:offset+i*1000})));
      assert.equal(evaluate([1,0,buffer/2]).allowed,true);
      assert.equal(evaluate([1,-1,0,buffer/2]).allowed,false);
      assert.equal(evaluate([1,-1,buffer]).allowed,true);
      assert.equal(evaluate([1,-1,-buffer]).allowed,true); // Only one flip; independent side guards still apply.
      assert.equal(evaluate([1,-1,1,-buffer]).allowed,false);
      assert.equal(evaluate([buffer/2],50000).allowed,false);
      assert.equal(evaluate([buffer],50000).allowed,true);
    });
  }
}

test('only crossings and gaps inside the final three minutes count', () => {
  const history = [[0,101],[1000,99],[2000,101],[120000,101],[121000,101]];
  const check = () => repeatedCrossingGuard({allowed:true}, 'GOLD', 'yes', 100, 300000,
    history.at(-1)[0], history.map(([sourceAt,price]) => ({sourceAt,price})));
  assert.equal(check().crossingHistoryComplete, true);
  assert.equal(check().allowed, true);
  history.push([122000,99],[123000,101]);
  assert.equal(check().allowed, false);
});

test('full-window gold guard counts pre-entry crossings outside the last three minutes', () => {
  const close = 900000;
  const now = 760000;
  const history = Array.from({length:761}, (_,i) => ({
    sourceAt:i*1000, price:i >= 60 && i < 120 ? 99 : 102,
  }));
  const args = [{allowed:true}, 'GOLD', 'yes', 100, close, now];
  assert.equal(repeatedCrossingGuard(...args, history).allowed, true);

  const full = repeatedCrossingGuard(...args, history, undefined, close);
  assert.equal(full.targetCrossings, 2);
  assert.equal(full.crossingHistoryComplete, true);
  assert.equal(full.allowed, false);

  history.at(-1).price = 104;
  assert.equal(repeatedCrossingGuard(...args, history, undefined, close).allowed, true);

  history.at(-1).price = 102;
  const partial = repeatedCrossingGuard(...args, history.slice(700), undefined, close);
  assert.equal(partial.crossingHistoryComplete, false);
  assert.equal(partial.allowed, false);
});


test('USD/CAD full-window volatility guard checks crosses, near-touches and missing data', () => {
  const history = Array.from({length:761}, (_,i) => ({sourceAt:i*1000, price:1.40024}));
  const check = (range, rows=history) => fxWickVolatilityGuard(
    {allowed:true, reason:'SHRINK_OK', currentCushion:0.00024}, 'USDCAD', 1.4, 900000, rows, range);
  assert.equal(check(0.00030).usdCadVolatility.required, false);
  assert.equal(check(0.00030).allowed, true);

  history[60].price = 1.40010;
  assert.equal(check(0.00030).usdCadVolatility.nearStrike, true);
  assert.equal(check(0.00030).reason, 'USDCAD_WICK_RANGE_EXCEEDS_CUSHION');
  assert.equal(check(0.00024).allowed, true);
  assert.equal(check(null).reason, 'USDCAD_WICK_RANGE_UNAVAILABLE');

  history[60].price = 1.39980;
  assert.equal(check(0.00030).usdCadVolatility.crossings, 2);
  assert.equal(check(0.00030).allowed, false);
  assert.equal(check(0.00030, history.slice(700)).usdCadVolatility.historyComplete, false);
  assert.equal(check(0.00030, history.slice(700)).allowed, false);
});


test('GBP/USD full-window volatility guard compares the 60-second range to the cushion', () => {
  const history = Array.from({length:761}, (_,i) => ({
    sourceAt:i*1000, price:i === 60 ? 1.3038 : 1.3035,
  }));
  const check = range => fxWickVolatilityGuard(
    {allowed:true, reason:'SHRINK_OK', currentCushion:0.00021},
    'GBPUSD', 1.30371, 900000, history, range);
  assert.equal(check(0.00025).gbpUsdVolatility.crossings, 2);
  assert.equal(check(0.00025).reason, 'GBPUSD_WICK_RANGE_EXCEEDS_CUSHION');
  assert.equal(check(0.00021).allowed, true);
  assert.equal(check(null).reason, 'GBPUSD_WICK_RANGE_UNAVAILABLE');
});
