import test from 'node:test';
import assert from 'node:assert/strict';
import { repeatedCrossingGuard, fxWickVolatilityGuard, lateEntryCrossingGuard } from '../../src/engine/repeatedCrossingGuard.js';

for (const [asset, buffer] of Object.entries({EURUSD:.0003, USDJPY:.03, GOLD:4, SILVER:.1})) {
  for (const [side, sign] of [['yes',1],['no',-1]]) {
    test(asset + ' ' + side + ' crossing threshold, equality, touches and incomplete history', () => {
      const evaluate = (moves, offset=0) => repeatedCrossingGuard({allowed:true},asset,side,100,
        180000,offset+(moves.length-1)*1000,moves.map((m,i)=>({price:100+sign*m,sourceAt:offset+i*1000})));
      assert.equal(evaluate([1,0,buffer/2]).allowed,true);
      assert.equal(evaluate([1,-1,0,buffer/2]).allowed,false);
      assert.equal(evaluate([1,-1,buffer]).allowed,true);
      assert.equal(evaluate([1,-1,-buffer]).allowed,asset !== 'USDJPY');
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


test('live CAD and JPY apply the crossing buffer to early crosses and near touches', () => {
  const close = 900_000;
  const now = 780_000;
  for (const [asset, target, buffer, cushion] of [
    ['USDCAD', 1.42359, .00030, .00021],
    ['USDJPY', 161.320, .030, .025],
  ]) {
    for (const side of ['yes', 'no']) {
      const sign = side === 'yes' ? 1 : -1;
      const history = Array.from({length: 182}, (_, i) => ({
        sourceAt: 599_000 + i * 1000, price: target + sign * cushion,
      }));
      const check = () => lateEntryCrossingGuard({allowed: true}, asset, side, target,
        close, now, history, buffer);
      history[0].price = target; // Just outside five minutes.
      assert.equal(check().allowed, true);
      history[30].price = target + sign * buffer / 3;
      assert.equal(check().nearStrike, true);
      assert.equal(check().targetCrossings, 0);
      assert.equal(check().reason, 'STRIKE_APPROACH_BUFFER');
      history[30].price = target - sign * cushion;
      assert.equal(check().targetCrossings, 2);
      assert.equal(check().reason, 'REPEATED_CROSSING_BUFFER');
      history.at(-1).price = target + sign * buffer;
      assert.equal(check().allowed, true);
    }
  }
});

test('live benchmark guard uses sourceTs and requires the buffer after one flip', () => {
  const history = Array.from({length: 181}, (_, i) => ({
    sourceTs: 600_000 + i * 1000, price: 100_000 + (i < 60 ? -30 : 40),
  }));
  const result = lateEntryCrossingGuard({allowed:true}, 'BTC', 'yes', 100_000,
    900_000, 780_000, history, 50);
  assert.equal(result.crossingHistoryComplete, true);
  assert.equal(result.targetCrossings, 1);
  assert.equal(result.nearStrike, false);
  assert.equal(result.reason, 'STRIKE_APPROACH_BUFFER');
});
