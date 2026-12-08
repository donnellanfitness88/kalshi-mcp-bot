import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MetalsObserver, observeUnderdog, underdogSettlement } from '../../src/research/metalsObserver.js';

const close = Date.parse('2026-12-07T20:00:00Z');
const row = () => ({ asset: 'GOLD', ticker: 'KXGOLD15M-TEST', target: 3776,
  closeTime: new Date(close).toISOString(), feeType: 'quadratic', feeMultiplier: 1,
  candidates: [], result: null });
const quotes = (bid, ask = .94, size = 100) => ({
  yes: { price: ask, size }, no: { price: 1 - bid, size }, yesBid: bid, noBid: 1 - ask,
});
const proxy = (cushion, change, range = 1) => ({
  snapshot: () => ({ status: 'FRESH_PROXY', estimatedCushion: cushion,
    movement: { 15: { cushionChange: change }, 60: { range } } }),
});

test('paper underdog records the first entry independently for each model', () => {
  const market = row();
  observeUnderdog(market, quotes(.96, .97), proxy(.9, -.1), close - 180001);
  assert.equal(market.underdogStudy, undefined);

  const first = close - 180000;
  observeUnderdog(market, quotes(.96, .97), proxy(2, .1), first);
  observeUnderdog(market, quotes(.94, .95), proxy(-.1, -.2), first + 1000);
  observeUnderdog(market, quotes(.92), proxy(.8, -.1), first + 5000);
  observeUnderdog(market, quotes(.91), proxy(.5, -.3), first + 10000);
  const { plans } = market.underdogStudy;
  assert.equal(plans.baseline.at, first);
  for (const name of ['fadingCushion', 'fadingWithinRange', 'fadingWithBidDrop']) {
    assert.equal(plans[name].at, first + 5000);
    assert.equal(plans[name].side, 'no');
    assert.ok(plans[name].estimatedCost <= 1);
  }
  const win = underdogSettlement({ ...market, result: 'no' });
  const loss = underdogSettlement({ ...market, result: 'yes' });
  assert.equal(win.models.fadingCushion.pnl, plans.fadingCushion.count - plans.fadingCushion.estimatedCost);
  assert.equal(loss.models.fadingCushion.pnl, -plans.fadingCushion.estimatedCost);
});

test('underdog-only observer persists and settles windows with zero qualifying entries', async () => {
  let now = close - 120000;
  const market = row();
  const store = { save: () => {}, load: () => ({ version: 1, totals: {}, markets: { [market.ticker]: market } }) };
  const events = [];
  const observer = new MetalsObserver({ store, now: () => now, proxy: proxy(.5, -.05),
    underdogEnabled: true, underdogOnlyAssets: ['GOLD'], log: event => events.push(event),
    read: async route => route.includes('orderbook')
      ? { orderbook_fp: { yes_dollars: [['0.70', '10']], no_dollars: [['0.25', '10']] } }
      : { market: { ticker: market.ticker, result: 'yes', status: 'settled' } },
  });
  observer.current.GOLD = { ticker: market.ticker, close_time: market.closeTime };
  await observer.observe('GOLD');
  now = close + 1000;
  await observer.settleOne();
  assert.deepEqual(events.map(event => event.event), ['PAPER_UNDERDOG_SETTLED']);
  assert.equal(events[0].samples, 1);
  assert.deepEqual(events[0].models, {});
  assert.equal(observer.state.markets[market.ticker].result, 'yes');
});
