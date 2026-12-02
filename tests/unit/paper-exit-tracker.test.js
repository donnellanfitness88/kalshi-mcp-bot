import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createPaperExitTracker} from '../../src/research/paperExitTracker.js';
import {lateFee} from '../../src/engine/scalpExecution.js';

test('paper exit uses held-side liquidity and compares a partial sale against settlement', () => {
  for (const result of ['yes','no']) {
    const events = [];
    const tracker = createPaperExitTracker(event=>events.push(event),lateFee);
    const trade = {ticker:'TEST',side:'no',mode:'LATE_SETTLEMENT',sim:false,startedAt:1000,
      count:100,amount:95,entryFees:.50};
    const quote = {asset:'USDCAD',trade,book:{noBid:.91,yes:{size:25.5},no:{size:100}},
      quoteAt:2000,now:2100,closeAt:9000,feeMultiplier:1,cushion:.0001};
    tracker.sample({...quote,now:4100});
    tracker.sample({...quote,trade:{...trade,sim:true}});
    tracker.sample(quote);
    tracker.sample(quote);
    const pnl = result === 'no' ? 4.50 : -95.50;
    tracker.finish('USDCAD',trade,result,pnl);
    assert.equal(events.length,2);
    assert.equal(events[0].modeledSaleCount,25.5);
    assert.equal(events[0].secondsRemaining,7);
    assert.equal(events[1].scenarios.length,1);
    const scenario = events[1].scenarios[0];
    assert.equal(scenario.threshold,4);
    const proceeds = 25.5*.91-lateFee(25.5,.91);
    assert.ok(Math.abs(scenario.hypotheticalPnl-(pnl+proceeds-(result==='no'?25.5:0)))<1e-9);
  }
});
