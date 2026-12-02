import assert from 'node:assert/strict';
import {test} from 'node:test';
import {reversalCandidate,reversalOutcome} from '../../src/research/paperReversalStudy.js';
import {lateFee} from '../../src/engine/scalpExecution.js';

test('flagged reversal counts only executable opposite depth and includes fees',()=>{
  const candidate = reversalCandidate({side:'yes',price:.90,secondsRemaining:180,feeMultiplier:1,
    book:{no:{price:.10,size:20}},reference:{estimatedCushion:.0002,
      movement:{15:{cushionChange:.00001},60:{cushionChange:.00002,range:.0003}}}},lateFee);
  assert.equal(candidate.flagged,true);
  assert.equal(candidate.opposite.count,20);
  assert.equal(candidate.opposite.side,'no');
  const fill={count:300,price:.90,fees:2};
  const loss=reversalOutcome({...candidate,fill},'no');
  assert.deepEqual(loss,{normalPnl:-272,skipFlaggedPnl:0,reverseFlaggedPnl:20-2-lateFee(20,.10)});
  assert.equal(reversalOutcome({...candidate,fill},'yes').reverseFlaggedPnl,-2-lateFee(20,.10));
});

test('missing opposite liquidity falls back to skip and unflagged trades provide controls',()=>{
  const input={side:'no',price:.95,secondsRemaining:60,feeMultiplier:1,
    guard:{currentCushion:.0002,targetCrossings:1},reference:{movement:{60:{range:.0003}}}};
  const fill={count:10,price:.95,fees:.05};
  const flagged=reversalCandidate(input,lateFee);
  assert.equal(flagged.flagged,true);
  assert.equal(flagged.opposite,null);
  assert.equal(reversalOutcome({...flagged,fill},'yes').reverseFlaggedPnl,0);

  const unflagged=reversalCandidate({...input,guard:null},lateFee);
  assert.equal(unflagged.flagged,false);
  const outcomes=reversalOutcome({...unflagged,fill},'no');
  assert.equal(outcomes.normalPnl,outcomes.reverseFlaggedPnl);
  assert.equal(outcomes.normalPnl,outcomes.skipFlaggedPnl);

  const limited=reversalCandidate({...input,book:{yes:{price:.05,size:1000}}},lateFee).opposite;
  assert.ok(limited.count*limited.price+limited.fees<=5);
  assert.ok((limited.count+1)*limited.price+lateFee(limited.count+1,limited.price)>5);
});
