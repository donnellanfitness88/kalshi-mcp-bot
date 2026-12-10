import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createScalpExecutor,lateFee,lateStage,productionLateStage,trialAllowsOrder,trialEntryScan} from '../../src/engine/scalpExecution.js';
import {LIVE_LATE_MARKETS,MANAGED_ASSETS} from '../../src/engine/lateMarkets.js';
import {CRYPTO_WICK_ASSETS} from '../../src/engine/cryptoWickTiers.js';
import {LateMarketRunner} from '../../src/engine/lateMarketRunner.js';
process.env.SCALP_ENABLED='true';process.env.DRY_RUN='false';
process.env.LATE_MARKETS_LIVE_ENABLED='true';
function fixture(options={}) {
  const now=Date.now(),shared={simMode:false,paperBalance:1000,balance:1000,disabledAssets:['ETH']};
  for(const asset of MANAGED_ASSETS)shared[asset]={ticker:(LIVE_LATE_MARKETS[asset]?.series??'KXBTC15M')+'-TEST',
    activeTrade:null,farmArmed:true,lastExitTime:0,lastLossTime:0,consecutiveLosses:0,
    sessionStartBalance:null,dailyStartBalance:null,sessionPnL:0,dailyPnL:0,totalPnL:0,tradeCount:0,
    marketCloseTs:now+170000,yesAsk:.90,yesBid:.89,lastQuoteMessageTs:now,
    lateFeeType:'quadratic',lateFeeMultiplier:1,yesAskSize:1000,noAskSize:1000};
  const requests=[],balances=[],logs=[];let saved=null,retry=now;
  const proxy={snapshot:()=>({status:'FRESH_PROXY',price:2010,sourceAt:Date.now()}),
    history:Object.fromEntries(Object.keys(LIVE_LATE_MARKETS).map(a=>[a,
      Array.from({length:151},(_,i)=>({sourceAt:now-30000+i*200,price:2010}))]))};
  const refresh=async asset=>{const s=shared[asset];s.lastQuoteMessageTs=Date.now();
    s.lateBook={yes:{price:s.yesAsk,size:s.yesAskSize},no:{price:1-s.yesBid,size:s.noAskSize}};};
  // Keep latest snapshot/history identical, with fresh contiguous data for every check.
  proxy.snapshot=asset=>{const at=Date.now();proxy.history[asset]=Array.from({length:151},(_,i)=>({sourceAt:at-30000+i*200,price:2010}));
    return {status:'FRESH_PROXY',sourceAt:at,price:2010};};
  const api={getMarket:async ticker=>{
    const asset=Object.keys(LIVE_LATE_MARKETS).find(a=>ticker.startsWith(LIVE_LATE_MARKETS[a].series+'-'));
    const close=shared[asset].marketCloseTs;
    return {ticker,status:'open',strike_type:'greater_or_equal',floor_strike:2000,
      exchange_index:LIVE_LATE_MARKETS[asset].exchangeIndex,
      open_time:new Date(close-900000).toISOString(),close_time:new Date(close).toISOString()};
  },getPositions:async()=>MANAGED_ASSETS.flatMap(a=>{const t=shared[a].activeTrade;
    return t&&!t.sim?[{ticker:t.ticker,position_fp:String(t.side==='yes'?t.count:-t.count)}]:[];}),
    getOrders:async()=>[],getBalance:async index=>{balances.push(index);return 100000;},
    placeOrder:async body=>{requests.push({...body});return {order_id:'order-'+requests.length,
      fill_count:body.count,remaining_count:'0.00',average_fill_price:body.price,average_fee_paid:'0.0100'};}};
  const executor=createScalpExecutor({...options,state:shared,api:Object.fromEntries(['getMarket','getMarketOrderbook','getPositions','getOrders','getBalance','placeOrder','getOrder','getAllFills','getAllSettlements'].map(k=>[k,(...args)=>api[k](...args)])),now:()=>retry,
    save:value=>saved=structuredClone(value),log:event=>logs.push(event)});
  const ctx=asset=>({asset,s:shared[asset],balance:1000,proxy,refreshQuote:()=>refresh(asset)});
  return {shared,requests,balances,logs,api,proxy,executor,ctx,saved:()=>saved,advance:()=>retry+=3001};
}
test('four markets buy with their own cash shard and coexist, restore holdings and budgets',async()=>{
  const f=fixture();
  for(const asset of Object.keys(LIVE_LATE_MARKETS))await f.executor.tick(f.ctx(asset));
  assert.equal(f.requests.length,4,JSON.stringify(f.logs));
  assert.deepEqual(f.balances,[2,2,0,0]);
  assert.deepEqual(f.requests.map(b=>b.exchange_index),[2,2,0,0]);
  for(const asset of Object.keys(LIVE_LATE_MARKETS)) {
    assert.equal(f.shared[asset].activeTrade.mode,'LATE_SETTLEMENT');
    assert.ok(f.shared[asset].activeTrade.originalCost<=2);
  }
  const g=fixture();g.executor.restore(f.saved());
  assert.equal(g.shared.USDJPY.activeTrade.count,2);
  assert.equal(g.executor.snapshot().lateStages[f.shared.GOLD.ticker].spent,1.82);
  assert.ok(g.shared.GOLD.sessionStartBalance>0);
});
test('every tier uses the requested fee-inclusive incremental budget',async()=>{
  for(const [seconds,price,budget] of [[170,.90,2],[140,.93,5],[110,.95,25],[55,.97,50],[40,.98,100]]) {
    const f=fixture();f.shared.GOLD.marketCloseTs=Date.now()+seconds*1000;
    f.shared.GOLD.yesAsk=price;f.shared.GOLD.yesBid=price-.01;
    await f.executor.tick(f.ctx('GOLD'));
    assert.equal(f.requests.length,1,JSON.stringify(f.logs));
    const b=f.requests[0],n=Number(b.count);
    assert.ok(n*price+lateFee(n,price)<=budget+1e-9);
    assert.equal(f.saved().pending,null);
  }
});
test('Gold ladder applies the Gold crossing buffer after a near-strike move',async()=>{
  const f=fixture();f.proxy.snapshot=asset=>{
    const at=Date.now();f.proxy.history[asset]=Array.from({length:1551},(_,i)=>({sourceAt:at-310000+i*200,price:2000.0001}));
    return {status:'FRESH_PROXY',sourceAt:at,price:2000.0001};};
  await f.executor.tick(f.ctx('GOLD'));
  assert.equal(f.requests.length,0,JSON.stringify(f.logs));
  assert.ok(f.logs.some(event => event.reason === 'STRIKE_APPROACH_BUFFER'));
});
test('stale feed, wrong winning side, missing continuous history and wrong exchange all block',async()=>{
  for(const defect of ['stale','losing','history','exchange']) {
    const f=fixture(),base=f.proxy.snapshot;
    if(defect==='stale')f.proxy.snapshot=()=>({status:'STALE_PROXY'});
    if(defect==='losing')f.proxy.snapshot=()=>({status:'FRESH_PROXY',sourceAt:Date.now(),price:1999});
    if(defect==='history')f.proxy.snapshot=asset=>{const p=base(asset);f.proxy.history[asset]=[];return p;};
    if(defect==='exchange'){const get=f.api.getMarket;f.api.getMarket=async t=>({...await get(t),exchange_index:0});}
    await f.executor.tick(f.ctx('GOLD'));assert.equal(f.requests.length,0,defect);
  }
});
test('initial purchase is blocked by rapid shrinking cushion',async()=>{
  const f=fixture();f.proxy.snapshot=asset=>{const at=Date.now();
    f.proxy.history[asset]=Array.from({length:151},(_,i)=>({sourceAt:at-30000+i*200,price:2020-i*.1}));
    return {status:'FRESH_PROXY',sourceAt:at,price:2005};};
  await f.executor.tick(f.ctx('GOLD'));assert.equal(f.requests.length,0);
  assert.ok(f.logs.some(e=>e.shrinkingGuard&&!e.shrinkingGuard.allowed));
});
test('zero available exchange cash and unknown positions block; unrelated sports do not',async()=>{
  for(const defect of ['cash','position','sports']) {
    const f=fixture();
    if(defect==='cash')f.api.getBalance=async()=>0;
    else f.api.getPositions=async()=>[{ticker:defect==='sports'?'KXNFL-TEST':'KXGOLD15M-UNKNOWN',position_fp:'1'}];
    await f.executor.tick(f.ctx('GOLD'));assert.equal(f.requests.length,defect==='sports'?1:0,defect);
  }
});
test('partial fills retain unused stage budget; uncertain orders block other assets',async()=>{
  const f=fixture();f.api.placeOrder=async body=>{f.requests.push(body);return {
    order_id:'partial',fill_count:'1.00',remaining_count:'0.00',average_fill_price:body.price,average_fee_paid:'0.0100'};};
  await f.executor.tick(f.ctx('GOLD'));assert.equal(f.shared.GOLD.activeTrade.count,1);
  assert.ok(f.saved().lateStages[f.shared.GOLD.ticker].records.under_180.spent<2);
  const g=fixture();g.api.placeOrder=async body=>{g.requests.push(body);throw new Error('timeout');};
  await g.executor.tick(g.ctx('GOLD'));assert.ok(g.saved().pending);
  await g.executor.tick(g.ctx('EURUSD'));assert.equal(g.requests.length,1);
});
test('disable flag and DRY_RUN prevent new real orders, and completed stages cannot duplicate',async()=>{
  const f=fixture();process.env.LATE_MARKETS_LIVE_ENABLED='false';
  try{await f.executor.tick(f.ctx('GOLD'));assert.equal(f.requests.length,0);}
  finally{process.env.LATE_MARKETS_LIVE_ENABLED='true';}
  process.env.DRY_RUN='true';
  try{await f.executor.tick(f.ctx('GOLD'));assert.equal(f.requests.length,0);assert.equal(f.shared.GOLD.activeTrade.sim,true);}
  finally{process.env.DRY_RUN='false';}
  const g=fixture();await g.executor.tick(g.ctx('GOLD'));g.advance();
  await g.executor.tick(g.ctx('GOLD'));assert.equal(g.requests.length,1);
});
test('runner still services restored holdings without an open market or feed',async()=>{
  const f=fixture(),seen=[];f.shared.GOLD.activeTrade={mode:'LATE_SETTLEMENT',ticker:'old'};
  const observer={current:{},series:{},proxy:null};
  const runner=new LateMarketRunner(observer,{shared:f.shared,executor:{tick:async c=>seen.push(c.asset)},log:()=>{}});
  await runner.tick();assert.deepEqual(seen,['GOLD']);
});
test('all five stages can fill once within $182; restored sequence never rebuys a spent tier',async()=>{
  const realNow=Date.now,base=realNow();let clock=base;
  Date.now=()=>clock;
  try {
    const f=fixture();
    for(const [elapsed,price] of [[0,.90],[30000,.93],[60000,.95],[115000,.97],[130000,.98]]) {
      clock=base+elapsed;f.advance();f.shared.GOLD.yesAsk=price;f.shared.GOLD.yesBid=price-.01;
      await f.executor.tick(f.ctx('GOLD'));
    }
    assert.equal(f.requests.length,5,JSON.stringify(f.logs));
    const t=f.shared.GOLD.activeTrade;assert.ok(t.originalCost<=182);
    assert.equal(f.saved().lateStages[t.ticker].attempted.length,5);
    f.advance();await f.executor.tick(f.ctx('GOLD'));assert.equal(f.requests.length,5);
  }finally{Date.now=realNow;}
});
test('settlement records actual tracked profit and persists cleared position and risk together',async()=>{
  const f=fixture();
  const ctx=f.ctx('EURUSD');
  ctx.s.marketCloseTs=Date.now()+119000;
  ctx.s.yesAsk=.95;
  ctx.s.yesBid=.94;
  await f.executor.tick(ctx);
  const t=ctx.s.activeTrade;
  assert.ok(t,JSON.stringify(f.logs));
  f.api.getMarket=async ticker=>({ticker,status:'finalized',result:'yes'});
  f.api.getPositions=async()=>[];
  f.api.getAllSettlements=async()=>[{ticker:t.ticker,settled_time:new Date(t.startedAt+1000).toISOString(),market_result:'yes'}];
  f.api.getAllFills=async()=>[];
  await f.executor.tick(f.ctx('EURUSD'));
  assert.equal(f.shared.EURUSD.activeTrade,null,JSON.stringify(f.logs));
  assert.equal(f.saved().positions.EURUSD,null);
  assert.ok(Math.abs(f.saved().marketRisk.EURUSD.dailyPnL-(t.count-t.originalCost))<1e-8);
  assert.equal(f.saved().lateStages[t.ticker].closed,true);
  const comparison=f.logs.find(event=>event.event==='PAPER_REVERSAL_SETTLED');
  assert.equal(comparison?.ticker,t.ticker);
  assert.ok(Math.abs(comparison.normalPnl-(t.count-t.originalCost))<1e-8);
  assert.equal(comparison.skipFlaggedPnl,comparison.normalPnl);

});
test('displayed liquidity limits actual requests and a price change during account checks cancels entry',async()=>{
  const f=fixture();f.shared.SILVER.yesAskSize=1;
  await f.executor.tick(f.ctx('SILVER'));assert.equal(f.requests[0].count,'1.00');
  const g=fixture();let reads=0;
  g.api.getOrders=async()=>{if(++reads===2){g.shared.GOLD.yesAsk=.91;g.shared.GOLD.yesBid=.90;}return [];};
  await g.executor.tick(g.ctx('GOLD'));assert.equal(g.requests.length,0);
});
test('NO entry uses NO-side cushion and YES-book ask order conversion',async()=>{
  const f=fixture();f.shared.USDJPY.marketCloseTs=Date.now()+119000;
  f.shared.USDJPY.yesAsk=.06;f.shared.USDJPY.yesBid=.05;
  f.proxy.snapshot=asset=>{const at=Date.now();f.proxy.history[asset]=Array.from({length:151},(_,i)=>({sourceAt:at-30000+i*200,price:1990}));
    return {status:'FRESH_PROXY',sourceAt:at,price:1990};};
  await f.executor.tick(f.ctx('USDJPY'));
  assert.equal(f.requests.length,1,JSON.stringify(f.logs));
  assert.equal(f.requests[0].side,'ask');assert.equal(f.requests[0].price,'0.0500');
  assert.equal(f.shared.USDJPY.activeTrade.side,'no');
  assert.ok(Math.abs(f.shared.USDJPY.activeTrade.entrySidePrice-.95)<1e-9);
});
test('restored daily-loss cap blocks additions before sending another order',async()=>{
  const f=fixture();await f.executor.tick(f.ctx('GOLD'));const saved=f.saved();
  saved.marketRisk.GOLD.dailyPnL=-250;saved.marketRisk.GOLD.dailyStartBalance=1000;
  const g=fixture();g.executor.restore(saved);g.advance();
  g.shared.GOLD.yesAsk=.95;g.shared.GOLD.yesBid=.94;
  await g.executor.tick(g.ctx('GOLD'));assert.equal(g.requests.length,0);
  assert.ok(g.logs.some(e=>e.reason==='DAILYCAP'),JSON.stringify(g.logs));
});
test('runner rejects delayed books and copies executable sizes only from fresh data',async()=>{
  const f=fixture();let now=Date.now();
  const observer={current:{GOLD:{ticker:f.shared.GOLD.ticker,status:'open'}},series:{},
    read:async()=>({orderbook_fp:{yes_dollars:[['0.89','5']],no_dollars:[['0.10','3']]}})};
  const runner=new LateMarketRunner(observer,{shared:f.shared,now:()=>now,log:()=>{}});
  await runner.refreshQuote('GOLD');assert.equal(f.shared.GOLD.yesAskSize,3);
  observer.read=async()=>{now+=2001;return {orderbook_fp:{yes_dollars:[['0.89','5']],no_dollars:[['0.10','3']]}};};
  await assert.rejects(()=>runner.refreshQuote('GOLD'),/STALE_RESPONSE/);
  assert.equal(f.shared.GOLD.lastQuoteMessageTs,0);
});
test('one-sided YES and NO books pass the full guarded executor without invented quotes',async()=>{
  for(const asset of Object.keys(LIVE_LATE_MARKETS))for(const side of ['yes','no']) {
    const f=fixture(),s=f.shared[asset];
    const raw={orderbook_fp:{yes_dollars:side==='no'?[['0.0100','10.00']]:[],
      no_dollars:side==='yes'?[['0.0100','10.00']]:[]}};
    if(side==='no')f.proxy.snapshot=a=>{const at=Date.now();f.proxy.history[a]=Array.from({length:151},(_,i)=>({sourceAt:at-30000+i*200,price:1990}));return {status:'FRESH_PROXY',sourceAt:at,price:1990};};
    const runner=new LateMarketRunner({current:{[asset]:{ticker:s.ticker,status:'open'}},read:async()=>raw},
      {shared:f.shared,log:()=>{}});
    const ctx={...f.ctx(asset),refreshQuote:()=>runner.refreshQuote(asset)};
    await f.executor.tick(ctx);
    assert.equal(f.requests.length,1,asset+' '+side+' '+JSON.stringify(f.logs));
    const b=f.requests[0];assert.equal(b.side,side==='yes'?'bid':'ask');
    assert.equal(b.price,side==='yes'?'0.9900':'0.0100');
    assert.equal(s.activeTrade.side,side);assert.ok(s.activeTrade.originalCost<=2);
    assert.equal(side==='yes'?s.yesBid:s.yesAsk,null);
  }
});
test('directional path still blocks empty, crossed, stale, sub-contract and below-threshold liquidity',async()=>{
  for(const defect of ['empty','crossed','stale','fraction','cheap']) {
    const f=fixture(),s=f.shared.GOLD;let now=Date.now();
    const raw=defect==='empty'?{orderbook_fp:{yes_dollars:[],no_dollars:[]}}:
      defect==='crossed'?{orderbook_fp:{yes_dollars:[['0.7000','10']],no_dollars:[['0.4000','10']]}}:
      {orderbook_fp:{yes_dollars:[],no_dollars:[[defect==='cheap'?'0.1100':'0.0100',defect==='fraction'?'0.50':'10']]}};
    const runner=new LateMarketRunner({current:{GOLD:{ticker:s.ticker,status:'open'}},
      read:async()=>{if(defect==='stale')now+=2001;return raw;}},{shared:f.shared,now:()=>now,log:()=>{}});
    await f.executor.tick({...f.ctx('GOLD'),refreshQuote:()=>runner.refreshQuote('GOLD')});
    assert.equal(f.requests.length,0,defect);
    if(['empty','crossed','stale'].includes(defect))assert.ok(f.logs.some(e=>e.error?.includes('EXECUTABLE_BOOK_')),defect);
  }
});
test('selected-side liquidity disappearing on final recheck prevents an order',async()=>{
  const f=fixture(),s=f.shared.GOLD;let reads=0;
  const runner=new LateMarketRunner({current:{GOLD:{ticker:s.ticker,status:'open'}},read:async()=>({
    orderbook_fp:{yes_dollars:[['0.9800','10']],no_dollars:++reads<2?[['0.0100','10']]:[]}
  })},{shared:f.shared,log:()=>{}});
  await f.executor.tick({...f.ctx('GOLD'),refreshQuote:()=>runner.refreshQuote('GOLD')});
  assert.equal(f.requests.length,0);assert.equal(reads,2);
});

import {silverEntryBuffer} from '../../src/engine/silverEntryBuffer.js';
test('silver crossing buffer blocks a 13-second margin, equality, and respects source age',()=>{
  const now=Date.now(),check={allowed:true,reason:'SHRINK_OK',sourceTs:now,
    approachUsdPerSecond:.001,projectedSecondsToTarget:70,stabilized:true};
  assert.equal(silverEntryBuffer(check,'SILVER',57,now).allowed,false);
  assert.equal(silverEntryBuffer(check,'SILVER',50,now).allowed,false);
  assert.equal(silverEntryBuffer(check,'SILVER',49,now).allowed,true);
  const older={...check,sourceTs:now-1500};
  assert.equal(silverEntryBuffer(older,'SILVER',49,now).allowed,false);
  assert.equal(silverEntryBuffer(check,'SILVER',57,now).reason,'SILVER_CROSSING_TIME_BUFFER');
});
test('silver buffer cannot be cleared by stabilization alone or bypass existing blocked checks',()=>{
  const now=Date.now(),check={allowed:true,reason:'SHRINK_OK',sourceTs:now,
    approachUsdPerSecond:.001,projectedSecondsToTarget:70,stabilized:true};
  assert.equal(silverEntryBuffer(check,'SILVER',57,now).allowed,false);
  const blocked={...check,allowed:false,reason:'SHRINK_RAPID_APPROACH'};
  assert.equal(silverEntryBuffer(blocked,'SILVER',10,now),blocked);
  for(const a of ['BTC','GOLD'])assert.equal(silverEntryBuffer(check,a,57,now),check);
  assert.equal(silverEntryBuffer({...check,approachUsdPerSecond:0,projectedSecondsToTarget:null},'SILVER',57,now).allowed,true);
  assert.equal(silverEntryBuffer({...check,projectedSecondsToTarget:NaN},'SILVER',57,now).allowed,false);
});
test('silver delays a marginal entry and resumes when the projection clears the buffer',async()=>{
  const f=fixture(),s=f.shared.SILVER; s.marketCloseTs=Date.now()+57000;s.yesAsk=.98;s.yesBid=.97;
  let projection=70;
  f.proxy.snapshot=asset=>{const at=Date.now(),speed=10/projection;
    f.proxy.history[asset]=Array.from({length:151},(_,i)=>({sourceAt:at-30000+i*200,
      price:2010+speed*(30-i*.2)}));
    return {status:'FRESH_PROXY',sourceAt:at,price:2010};};
  await f.executor.tick(f.ctx('SILVER'));
  assert.equal(f.requests.length,0,JSON.stringify(f.logs));
  assert.ok(f.logs.some(e=>e.reason==='SILVER_CROSSING_TIME_BUFFER'));
  projection=100;f.advance();await f.executor.tick(f.ctx('SILVER'));
  assert.equal(f.requests.length,1,JSON.stringify(f.logs));
  assert.ok(f.logs.find(e=>e.event==='ENTRY_CONFIRMED').shrinkingGuard.projectedMarginSeconds>20);
});
test('silver buffer also delays NO purchases and rechecks after account reads',async()=>{
  for(const finalOnly of [false,true]) {
    const f=fixture(),s=f.shared.SILVER;s.marketCloseTs=Date.now()+57000;
    s.yesAsk=.03;s.yesBid=.02;let projection=finalOnly?100:70;
    f.proxy.snapshot=asset=>{const at=Date.now(),speed=10/projection;
      f.proxy.history[asset]=Array.from({length:151},(_,i)=>({sourceAt:at-30000+i*200,
        price:1990-speed*(30-i*.2)}));
      return {status:'FRESH_PROXY',sourceAt:at,price:1990};};
    let accountReads=0;f.api.getOrders=async()=>{if(++accountReads===2)projection=70;return [];};
    await f.executor.tick(f.ctx('SILVER'));
    assert.equal(f.requests.length,0,JSON.stringify(f.logs));
    assert.ok(f.logs.some(e=>e.reason==='SILVER_CROSSING_TIME_BUFFER'));
    if(finalOnly)assert.equal(accountReads,2);
  }
});
test('EUR/USD requires more than 15 seconds while silver still requires more than 20',()=>{
  const now=Date.now(),base={allowed:true,reason:'SHRINK_OK',sourceTs:now,
    approachUsdPerSecond:.000001,projectedSecondsToTarget:41.25,stabilized:true};
  assert.equal(silverEntryBuffer(base,'EURUSD',37,now).allowed,false);
  assert.equal(silverEntryBuffer({...base,projectedSecondsToTarget:52},'EURUSD',37,now).allowed,false);
  const wider={...base,projectedSecondsToTarget:53};
  assert.equal(silverEntryBuffer(wider,'EURUSD',37,now).allowed,true);
  assert.equal(silverEntryBuffer(wider,'SILVER',37,now).allowed,false);
  assert.equal(silverEntryBuffer({...wider,sourceTs:now-1500},'EURUSD',37,now).allowed,false);
  assert.equal(silverEntryBuffer(base,'EURUSD',37,now).reason,'EURUSD_CROSSING_TIME_BUFFER');
  assert.equal(silverEntryBuffer(base,'EURUSD',37,now).entryTimeBufferSeconds,15);
  assert.equal(silverEntryBuffer({...base,sourceTs:now-2001},'EURUSD',37,now).allowed,false);
  assert.equal(silverEntryBuffer({...base,approachUsdPerSecond:0,projectedSecondsToTarget:null},'EURUSD',37,now).allowed,true);
  const blocked={...base,allowed:false,reason:'SHRINK_PROJECTED_CROSSING'};
  assert.equal(silverEntryBuffer(blocked,'EURUSD',10,now),blocked);
});
test('EUR/USD final-stage entries require a safe projection and a flat or widening cushion',async()=>{
  for(const side of ['yes','no']) {
    const f=fixture(),s=f.shared.EURUSD;s.marketCloseTs=Date.now()+37000;
    s.yesAsk=side==='yes'?.98:.03;s.yesBid=side==='yes'?.97:.02;
    let projection=41.25;
    f.proxy.snapshot=asset=>{const at=Date.now(),speed=.001/projection,sign=side==='yes'?1:-1;
      f.proxy.history[asset]=Array.from({length:151},(_,i)=>({sourceAt:at-30000+i*200,
        price:2000+sign*(.001+speed*(30-i*.2))}));
      return {status:'FRESH_PROXY',sourceAt:at,price:2000+sign*.001};};
    await f.executor.tick(f.ctx('EURUSD'));assert.equal(f.requests.length,0,JSON.stringify(f.logs));
    assert.ok(f.logs.some(e=>e.reason==='EURUSD_CROSSING_TIME_BUFFER'));
    projection=65;f.advance();await f.executor.tick(f.ctx('EURUSD'));
    assert.equal(f.requests.length,0,JSON.stringify(f.logs));
    assert.ok(f.logs.some(e=>e.reason==='EURUSD_LADDER_CUSHION_NARROWING'));

    projection=Infinity;f.advance();await f.executor.tick(f.ctx('EURUSD'));
    assert.equal(f.requests.length,1,JSON.stringify(f.logs));
    assert.equal(s.activeTrade.side,side);
    const check=f.logs.find(e=>e.event==='ENTRY_CONFIRMED').shrinkingGuard;
    assert.equal(check.entryTimeBufferSeconds,15);assert.equal(check.projectedCrossingSecondsFromNow,null);
  }
});

test('USD/JPY has the same independent 15-second buffer as EUR/USD, including the overnight 4.5-second margin',()=>{
  const now=Date.now(),base={allowed:true,reason:'SHRINK_OK',sourceTs:now-104,
    approachUsdPerSecond:.0005333333333333333,projectedSecondsToTarget:22.5,stabilized:true};
  const r=silverEntryBuffer(base,'USDJPY',17.896,now);
  assert.equal(r.allowed,false);assert.equal(r.reason,'USDJPY_CROSSING_TIME_BUFFER');
  assert.ok(Math.abs(r.projectedMarginSeconds-4.5)<1e-8);assert.equal(r.entryTimeBufferSeconds,15);
  assert.equal(silverEntryBuffer({...base,sourceTs:now,projectedSecondsToTarget:35},'USDJPY',20,now).allowed,false);
  assert.equal(silverEntryBuffer({...base,sourceTs:now,projectedSecondsToTarget:36},'USDJPY',20,now).allowed,true);
  assert.equal(silverEntryBuffer({...base,sourceTs:now-2001},'USDJPY',20,now).allowed,false);
  assert.equal(silverEntryBuffer({...base,approachUsdPerSecond:0,projectedSecondsToTarget:null},'USDJPY',20,now).allowed,true);
});
test('USD/JPY buffer blocks YES and NO purchases, including a deteriorating final pre-submit check',async()=>{
  for(const side of ['yes','no'])for(const finalOnly of [false,true]) {
    const f=fixture(),s=f.shared.USDJPY;s.marketCloseTs=Date.now()+170000;
    s.yesAsk=side==='yes'?.99:.02;s.yesBid=side==='yes'?.98:.01;
    let projection=finalOnly?220:174.5;
    f.proxy.snapshot=asset=>{const at=Date.now(),speed=.012/projection,sign=side==='yes'?1:-1;
      f.proxy.history[asset]=Array.from({length:1551},(_,i)=>({sourceAt:at-310000+i*200,
        price:2000+sign*(.012+speed*(310-i*.2))}));
      return {status:'FRESH_PROXY',sourceAt:at,price:2000+sign*.012};};
    let reads=0,deteriorate=true;f.api.getOrders=async()=>{if(++reads===2 && deteriorate)projection=174.5;return [];};
    await f.executor.tick(f.ctx('USDJPY'));
    assert.equal(f.requests.length,0,JSON.stringify(f.logs));
    assert.ok(f.logs.some(e=>e.reason==='USDJPY_CROSSING_TIME_BUFFER'));
    if(finalOnly)assert.equal(reads,2);
    projection=220;deteriorate=false;f.advance();await f.executor.tick(f.ctx('USDJPY'));
    assert.equal(f.requests.length,1,JSON.stringify(f.logs));
    assert.equal(s.activeTrade.side,side);
  }
});
test('all four live markets retain warnings for $25+ stages on a short rebound, including partial-budget retries',async()=>{
  for(const asset of Object.keys(LIVE_LATE_MARKETS))for(const side of ['yes','no'])
  for(const [seconds,price,budget,stageId] of [[110,.95,25,'under_120'],[55,.97,50,'under_60'],[40,.98,100,'under_45']]) {
    const f=fixture(),s=f.shared[asset],sign=side==='yes'?1:-1;
    s.marketCloseTs=Date.now()+seconds*1000;s.yesAsk=side==='yes'?price:1-price+.01;s.yesBid=side==='yes'?price-.01:1-price;
    const snapshot=f.executor.snapshot();snapshot.shrinkingGuards={[asset]:{asset,ticker:s.ticker,side,
      blocked:true,triggeredAt:Date.now()-30000,triggerReason:'SHRINK_RAPID_APPROACH'}};
    // Stage protection follows the original allocation, even if only $1 remains.
    snapshot.lateStages[s.ticker]={ticker:s.ticker,side,sim:false,attempted:[stageId],spent:budget-1,records:{[stageId]:{spent:budget-1}}};
    f.executor.restore(snapshot);
    f.proxy.snapshot=a=>{const at=Date.now();
      f.proxy.history[a]=Array.from({length:301},(_,i)=>{const sec=i*.2;
        const cushion=sec<=45?4-sec*3/45:sec<58?1+(sec-45)/13:2;
        return {sourceAt:at-60000+i*200,price:2000+sign*cushion};});
      return {status:'FRESH_PROXY',sourceAt:at,price:2000+sign*2};};
    await f.executor.tick(f.ctx(asset));
    assert.equal(f.requests.length,0,JSON.stringify(f.logs));
    assert.ok(f.logs.some(e=>e.reason==='SHRINK_LONG_TREND_RECOVERY'),JSON.stringify(f.logs));
    assert.equal(f.executor.snapshot().shrinkingGuards[asset].blocked,true);
  }
});

test('large-stage warning persists across restart then resumes after full trend recovery',async()=>{
  const f=fixture(),s=f.shared.GOLD;
  s.marketCloseTs=Date.now()+110000;s.yesAsk=.95;s.yesBid=.94;
  const snap=f.executor.snapshot();snap.shrinkingGuards={GOLD:{asset:'GOLD',ticker:s.ticker,side:'yes',
    blocked:true,triggeredAt:Date.now()-30000,triggerReason:'SHRINK_RAPID_APPROACH'}};
  f.executor.restore(JSON.parse(JSON.stringify(snap)));
  let recovering=false;
  f.proxy.snapshot=asset=>{const at=Date.now();f.proxy.history[asset]=Array.from({length:1551},(_,i)=>{
    const sec=Math.max(0,i*.2-250),cushion=recovering?2:sec<=45?4-sec*3/45:sec<58?1+(sec-45)/13:2;
    return {sourceAt:at-310000+i*200,price:2000+cushion};});
    return {status:'FRESH_PROXY',sourceAt:at,price:2002};};
  await f.executor.tick(f.ctx('GOLD'));assert.equal(f.requests.length,0);
  f.executor.restore(JSON.parse(JSON.stringify(f.executor.snapshot())));
  recovering=true;f.advance();await f.executor.tick(f.ctx('GOLD'));
  assert.equal(f.requests.length,1,JSON.stringify(f.logs));
  assert.equal(f.saved().shrinkingGuards.GOLD.blocked,false);
  assert.equal(f.logs.find(e=>e.event==='ENTRY_CONFIRMED').shrinkingGuard.allowed,true);
});
test('large-stage recovery is checked again after account reads and saves a newly detected warning',async()=>{
  const f=fixture(),s=f.shared.GOLD;
  s.marketCloseTs=Date.now()+110000;s.yesAsk=.95;s.yesBid=.94;
  let deteriorating=false;
  f.proxy.snapshot=asset=>{const at=Date.now();f.proxy.history[asset]=Array.from({length:301},(_,i)=>{
    const sec=i*.2,cushion=deteriorating?(sec<58?4-sec*2/58:2):4;
    return {sourceAt:at-60000+i*200,price:2000+cushion};});
    return {status:'FRESH_PROXY',sourceAt:at,price:2000+(deteriorating?2:4)};};
  let reads=0;f.api.getOrders=async()=>{if(++reads===2)deteriorating=true;return [];};
  await f.executor.tick(f.ctx('GOLD'));
  assert.equal(reads,2);assert.equal(f.requests.length,0,JSON.stringify(f.logs));
  assert.equal(f.saved().shrinkingGuards.GOLD.blocked,true);
  assert.ok(f.logs.some(e=>e.reason==='SHRINK_LONG_TREND_RECOVERY'));
});

function extraHistory(f,fn=()=>10) {
  f.proxy.snapshot=asset=>{const at=Date.now();f.proxy.history[asset]=Array.from({length:351},(_,i)=>({sourceAt:at-70000+i*200,price:2000+fn(i*.2-70)}));
    return {status:'FRESH_PROXY',sourceAt:at,price:f.proxy.history[asset].at(-1).price};};
}
test('sixth stage follows qualifying fifth fills and always checks broader trends',async()=>{
  for(const asset of Object.keys(LIVE_LATE_MARKETS))for(const side of ['yes','no']) {
    const f=fixture(),s=f.shared[asset];s.marketCloseTs=Date.now()+40000;
    s.yesAsk=side==='yes'?.99:.02;s.yesBid=side==='yes'?.98:.01;
    const sign=side==='yes'?1:-1;extraHistory(f,()=>sign*10);
    f.api.placeOrder=async body=>{f.requests.push({...body});return {order_id:'extra-'+f.requests.length,fill_count:body.count,remaining_count:'0.00',average_fill_price:body.price,average_fee_paid:'0.0000'};};
    await f.executor.tick(f.ctx(asset));
    assert.equal(f.logs.find(e=>e.event==='ENTRY_CONFIRMED').stage,'under_45');
    assert.ok(f.executor.snapshot().lateStages[s.ticker].records.under_45.spent>=99);
    f.advance();await f.executor.tick(f.ctx(asset));
    const extra=f.logs.filter(e=>e.event==='ENTRY_CONFIRMED').at(-1);
    assert.equal(extra.stage,'under_45_extra',JSON.stringify(f.logs));
    assert.equal(extra.shrinkingGuard.stabilizationSeconds,5);
    assert.equal(extra.shrinkingGuard.longRecovery.allowed,true);
    assert.ok(f.executor.snapshot().lateStages[s.ticker].records.under_45_extra.spent<=900);
    f.executor.restore(f.executor.snapshot());f.advance();await f.executor.tick(f.ctx(asset));
    assert.ok(f.executor.snapshot().lateStages[s.ticker].records.under_45_extra.spent<=900);
    assert.ok(f.executor.snapshot().lateStages[s.ticker].spent<=1082);
  }
});
test('partial fifth fill cannot unlock sixth stage',async()=>{
  const f=fixture(),s=f.shared.GOLD;s.marketCloseTs=Date.now()+40000;s.yesAsk=.99;s.yesBid=.98;s.yesAskSize=2;
  extraHistory(f);await f.executor.tick(f.ctx('GOLD'));f.advance();await f.executor.tick(f.ctx('GOLD'));
  assert.ok(f.logs.filter(e=>e.event==='ENTRY_CONFIRMED').every(e=>e.stage==='under_45'));
});
test('sixth stage blocks adverse broad trend, missing history and final-check deterioration',async()=>{
  for(const defect of ['trend','missing','final']) {
    const f=fixture(),s=f.shared.GOLD;s.marketCloseTs=Date.now()+40000;s.yesAsk=.99;s.yesBid=.98;
    extraHistory(f);await f.executor.tick(f.ctx('GOLD'));assert.equal(f.requests.length,1);
    if(defect==='trend')extraHistory(f,t=>10-t*.01);
    if(defect==='missing') {const base=f.proxy.snapshot;f.proxy.snapshot=a=>{const p=base(a);f.proxy.history[a]=f.proxy.history[a].slice(-151);return p;};}
    if(defect==='final') {let reads=0;f.api.getOrders=async()=>{if(++reads===2)extraHistory(f,t=>10-t*.01);return [];};}
    f.advance();await f.executor.tick(f.ctx('GOLD'));
    assert.equal(f.requests.length,1,defect+JSON.stringify(f.logs));
  }
});

test('sixth-stage unlock is exactly $50 confirmed fee-inclusive fifth spending for all five markets',()=>{
  for(const asset of ['BTC',...Object.keys(LIVE_LATE_MARKETS)]) {
    for(const spent of [0,26.75,49.99,NaN,Infinity])
      assert.equal(lateStage(40,asset,{records:{under_45:{spent}}}).id,'under_45');
    for(const spent of [50,50.01,99,100])
      assert.equal(lateStage(40,asset,{records:{under_45:{spent}}}).id,'under_45_extra');
    assert.equal(lateStage(45,asset,{records:{under_45:{spent:50}}}).id,'under_60');
  }
  assert.equal(lateStage(40,'ETH',{records:{under_45:{spent:100}}}).id,'under_60');
});
test('a half-filled fifth stage unlocks $900; an unflagged recent dip does not force five-second waiting',async()=>{
  for(const asset of Object.keys(LIVE_LATE_MARKETS))for(const side of ['yes','no']) {
    const f=fixture(),s=f.shared[asset],sign=side==='yes'?1:-1;
    s.marketCloseTs=Date.now()+40000;s.yesAsk=side==='yes'?.99:.02;s.yesBid=side==='yes'?.98:.01;
    extraHistory(f,()=>sign*10);
    f.api.placeOrder=async body=>{f.requests.push({...body});return {order_id:'half-'+f.requests.length,
      fill_count:f.requests.length===1?'51.00':body.count,remaining_count:'0.00',average_fill_price:body.price,average_fee_paid:'0.0000'};};
    await f.executor.tick(f.ctx(asset));assert.equal(f.requests.length,1);
    assert.equal(f.executor.snapshot().lateStages[s.ticker].records.under_45.spent,50.49);
    extraHistory(f,t=>sign*(Math.abs(t+2.4)<.01?9.999999:10));
    f.advance();await f.executor.tick(f.ctx(asset));
    assert.equal(f.requests.length,2,JSON.stringify(f.logs));
    const entry=f.logs.filter(e=>e.event==='ENTRY_CONFIRMED').at(-1);
    assert.equal(entry.stage,'under_45_extra');assert.equal(entry.shrinkingGuard.stabilized,false);
    assert.equal(entry.shrinkingGuard.longRecovery.allowed,true);
    const ledger=f.executor.snapshot().lateStages[s.ticker];
    assert.equal(ledger.records.under_45.spent,50.49);
    assert.ok(ledger.records.under_45_extra.spent<=900);assert.ok(ledger.spent<=950.49);
  }
});
test('a warned sixth stage needs five stable seconds, persists on restart and rechecks on every retry',async()=>{
  const f=fixture(),s=f.shared.GOLD;s.marketCloseTs=Date.now()+40000;s.yesAsk=.99;s.yesBid=.98;
  extraHistory(f);await f.executor.tick(f.ctx('GOLD'));assert.equal(f.requests.length,1);
  const saved=f.executor.snapshot();saved.shrinkingGuards.GOLD={asset:'GOLD',ticker:s.ticker,side:'yes',
    blocked:true,triggeredAt:Date.now()-30000,triggerReason:'SHRINK_RAPID_APPROACH'};
  f.executor.restore(saved);
  extraHistory(f,t=>Math.abs(t+2.4)<.01?9.999999:10);
  f.advance();await f.executor.tick(f.ctx('GOLD'));assert.equal(f.requests.length,1);
  assert.equal(f.executor.snapshot().shrinkingGuards.GOLD.blocked,true);
  f.executor.restore(JSON.parse(JSON.stringify(f.executor.snapshot())));
  extraHistory(f);f.advance();
  f.api.placeOrder=async body=>{f.requests.push({...body});return {order_id:'part-extra',fill_count:'10.00',
    remaining_count:'0.00',average_fill_price:body.price,average_fee_paid:'0.0000'};};
  await f.executor.tick(f.ctx('GOLD'));assert.equal(f.requests.length,2,JSON.stringify(f.logs));
  assert.ok(f.executor.snapshot().lateStages[s.ticker].records.under_45_extra.spent<900);
  extraHistory(f,t=>10-t*.01);f.advance();await f.executor.tick(f.ctx('GOLD'));
  assert.equal(f.requests.length,2);assert.equal(f.executor.snapshot().shrinkingGuards.GOLD.blocked,true);
});

test('five-second live wick uses its own fee-inclusive budget once per ticker', async () => {
  const f = fixture({liveWick:true, selectLateStage:()=>null});
  const place=f.api.placeOrder;
  f.api.placeOrder=async body=>({...await place(body),average_fee_paid:'0.0064'});
  f.proxy.snapshot = asset => {
    const at = Date.now();
    f.proxy.history[asset] = Array.from({length:1001}, (_,i)=>({sourceAt:at-(1000-i)*200,price:2010}));
    return {status:'FRESH_PROXY',sourceAt:at,price:2010};
  };
  for (const asset of Object.keys(LIVE_LATE_MARKETS)) {
    const before = f.requests.length;
    await f.executor.tick(f.ctx(asset));
    assert.equal(f.requests.length,before+1,JSON.stringify(f.logs));
    const record = f.saved().lateStages[f.shared[asset].ticker].records.wick_5s;
    const budget = asset === 'SILVER' ? 50 : 200;
    assert.ok(record.spent > 0 && record.spent <= budget);
    if (asset !== 'SILVER') assert.ok(record.spent > 10);
    await f.executor.tick(f.ctx(asset));
    assert.equal(f.requests.length,before+1);
  }
});
test('wick requires contiguous history and never submits from a quote alone', async () => {
  const f=fixture({liveWick:true,selectLateStage:()=>null});
  await f.executor.tick(f.ctx('GOLD'));
  assert.equal(f.requests.length,0);
});
test('silver wick uses the final 60-second range to reject a cushion at or inside it', async () => {
  for (const { side, cushion, range60, blocked } of [
    { side: 'no', cushion: .1089, range60: .11293, blocked: true },
    { side: 'yes', cushion: .12425, range60: .09734, blocked: false },
    { side: 'yes', cushion: .1, range60: .1, blocked: true },
  ]) {
    const f = fixture({ liveWick: true, selectLateStage: () => null });
    const place = f.api.placeOrder;
    f.api.placeOrder = async body => ({ ...await place(body), average_fee_paid: '0.0030' });
    const s = f.shared.SILVER;
    s.marketCloseTs = Date.now() + 138000;
    s.yesAsk = side === 'yes' ? .95 : .11;
    s.yesBid = side === 'yes' ? .94 : .10;
    const ctx = f.ctx('SILVER');
    const refresh = ctx.refreshQuote;
    let finalBook = false;
    ctx.refreshQuote = async phase => {
      finalBook = phase === 'FINAL';
      await refresh();
    };
    f.proxy.snapshot = asset => {
      const at = Date.now();
      const direction = side === 'yes' ? 1 : -1;
      const price = 2000 + direction * cushion;
      f.proxy.history[asset] = Array.from({ length: 1001 }, (_, i) => ({
        sourceAt: at - (1000 - i) * 200,
        price: price - direction * Math.min((1000 - i) * .0001, .03),
      }));
      return { status: 'FRESH_PROXY', sourceAt: at, price, estimatedCushion: cushion,
        movement: { 60: { range: finalBook ? range60 : .01 } } };
    };
    await f.executor.tick(ctx);
    assert.equal(f.requests.length, blocked ? 0 : 1, JSON.stringify(f.logs));
    const event = f.logs.find(e => blocked ? e.reason === 'SILVER_WICK_CUSHION_WITHIN_60S_RANGE'
      : e.event === 'ENTRY_CONFIRMED');
    assert.deepEqual(blocked ? event?.silverWickRange : event?.shrinkingGuard.silverWickRange,
      { cushion, range60 }, JSON.stringify(f.logs));
  }
});

test('BTC wick uses directional book depth and stays separate from stage five spend', async () => {
  const quote=()=>({source:'CF_BENCHMARKS',price:2100,sourceTs:Date.now(),receivedAt:Date.now()});
  const f=fixture({liveWick:true,selectLateStage:()=>null,getReferenceQuote:quote,
    getReferenceHistory:()=>{const now=Date.now();return Array.from({length:1551},(_,i)=>({sourceTs:now-(1550-i)*200,price:2100}));}});
  f.api.getMarket=async ticker=>({ticker,strike_type:'greater_or_equal',floor_strike:2000});
  f.api.getMarketOrderbook=async()=>({orderbook_fp:{no_dollars:[['0.0950','3.00']],yes_dollars:[]}});
  await f.executor.tick(f.ctx('BTC'));
  assert.equal(f.requests.length,1,JSON.stringify(f.logs));
  assert.equal(f.requests[0].count,'3.00');
  assert.equal(f.requests[0].price,'0.9050');
  const records=f.saved().lateStages[f.shared.BTC.ticker].records;
  assert.ok(records.wick_5s.spent>0 && records.wick_5s.spent<10);
  assert.equal(records.under_45,undefined);
});

test('all live altcoin wick entries are limited to the final two minutes', async testContext => {
  const previous = process.env.CRYPTO_WICK_LIVE_ENABLED;
  process.env.CRYPTO_WICK_LIVE_ENABLED = 'true';
  testContext.after(() => {
    if (previous === undefined) delete process.env.CRYPTO_WICK_LIVE_ENABLED;
    else process.env.CRYPTO_WICK_LIVE_ENABLED = previous;
  });
  const now = Date.now();
  testContext.mock.method(Date, 'now', () => now);
  for (const [asset, remainingMs, shouldEnter] of [
    ['DOGE', 178_885, false], ['ZEC', 165_352, false],
    ...CRYPTO_WICK_ASSETS.flatMap(asset => [
      [asset, 120_001, false], [asset, 120_000, true],
      [asset, 119_000, true], [asset, 0, false],
    ]),
  ]) {
    const target = .05474;
    const f = fixture({ liveWick: true, selectLateStage: () => null });
    const ctx = f.ctx(asset);
    ctx.s.ticker = 'KX' + asset + '15M-TEST';
    ctx.s.marketCloseTs = now + remainingMs;
    ctx.getReferenceHistory = () => Array.from({ length: 1551 }, (_, i) => ({
      sourceTs: now - (1550 - i) * 200, price: target - .000186,
    }));
    f.api.getMarket = async ticker => ({
      ticker, status: 'open', strike_type: 'greater_or_equal', floor_strike: target, exchange_index: 2,
      open_time: new Date(ctx.s.marketCloseTs - 900_000).toISOString(),
      close_time: new Date(ctx.s.marketCloseTs).toISOString(),
    });
    f.api.getMarketOrderbook = async () => ({ orderbook_fp: { yes_dollars: [['0.0490', '100.00']], no_dollars: [] } });
    await f.executor.tick(ctx);
    assert.equal(f.requests.length, shouldEnter ? 1 : 0, JSON.stringify({ asset, remainingMs, logs: f.logs }));
  }
});

test('live order book aborts at its freshness deadline and records why',async()=>{
  const {setTimeout:wait}=await import('node:timers/promises');
  const shared={WTI:{ticker:'KXWTI15M-TEST',lastQuoteMessageTs:1}};
  const market={ticker:shared.WTI.ticker,status:'active',close_time:new Date(Date.now()+60000).toISOString()};
  const logs=[];
  const observer={current:{WTI:market},read:async(_route,{signal})=>{
    await wait(10000,null,{signal});
    assert.fail('The stale order-book read should have aborted');
  }};
  const runner=new LateMarketRunner(observer,{shared,log:event=>logs.push(event)});
  await assert.rejects(runner.refreshQuote('WTI'),/EXECUTABLE_BOOK_STALE_RESPONSE/);
  assert.equal(shared.WTI.lastQuoteMessageTs,0);
  assert.equal(logs.length,1);
  assert.equal(logs[0].deadlineAborted,true);
  assert.equal(logs[0].limitMs,2000);
});

test('rising 90-cent live entries use the $1 fee-inclusive budget, recheck reference and do not stack',async()=>{
  const setup=(asset='WTI',options={})=>{
    const f=fixture(options),s=f.shared[asset];
    s.marketCloseTs=Date.now()+170000;
    let calls=0;
    f.proxy.snapshot=()=>({status:'FRESH_PROXY',estimatedCushion:.06,
      movement:{15:{cushionChange:.01},60:{cushionChange:++calls===2&&options.fallLate?-.001:.001}}});
    f.api.placeOrder=async body=>{
      f.requests.push(body);
      return {order_id:'n90',fill_count:options.zeroFill?'0.00':body.count,remaining_count:'0.00',
        average_fill_price:body.price,average_fee_paid:'0.0063'};
    };
    const signal={ticker:s.ticker,at:Date.now(),side:'yes',target:2000,direction:'rising'};
    return {f,s,ctx:{...f.ctx(asset),getFallingNinetySignal:()=>signal}};
  };
  const a=setup('WTI',{liveWick:true});
  await a.f.executor.tick(a.ctx);
  assert.equal(a.f.requests.length,1,JSON.stringify(a.f.logs));
  assert.equal(a.f.requests[0].count,'1.00');
  assert.equal(a.f.requests[0].time_in_force,'immediate_or_cancel');
  assert.equal(a.f.requests[0].exchange_index,2);
  assert.equal(a.s.activeTrade.strategy,'falling_90_cushion_trend');
  assert.ok(a.s.activeTrade.originalCost<=1);
  a.s.marketCloseTs=Date.now()+90000;
  await a.f.executor.tick(a.ctx);
  assert.equal(a.f.requests.length,1);
  const blocked=setup('WTI',{fallLate:true});
  await blocked.f.executor.tick(blocked.ctx);
  assert.equal(blocked.f.requests.length,0);
  const zero=setup('COPPER',{zeroFill:true});
  zero.s.marketCloseTs=Date.now()+135000;
  await zero.f.executor.tick(zero.ctx);
  zero.f.executor.restore(zero.f.saved());
  await zero.f.executor.tick(zero.ctx);
  assert.equal(zero.f.requests.length,1);
  assert.equal(zero.f.saved().pending,null);
  assert.equal(zero.s.activeTrade,null);
  const wtiWithWick=setup();
  const state={lateStages:{[wtiWithWick.s.ticker]:{spent:99,side:'yes',attempted:['wick_5s']}}};
  wtiWithWick.f.executor.restore(state);
  await wtiWithWick.f.executor.tick(wtiWithWick.ctx);
  assert.equal(wtiWithWick.f.requests.length,0);
  const wrongPrice=setup('USDCAD');
  wrongPrice.s.marketCloseTs=Date.now()+100000;
  wrongPrice.s.yesAsk=.899;
  await wrongPrice.f.executor.tick(wrongPrice.ctx);
  assert.equal(wrongPrice.f.requests.length,0);
  wrongPrice.s.yesAsk=.94;
  await wrongPrice.f.executor.tick(wrongPrice.ctx);
  assert.equal(wrongPrice.f.requests[0].price,'0.9400');
  assert.equal(wrongPrice.f.requests[0].count,'1.00');
});

test('copper wick respects its entry cutoff and the 60-second projected crossing cushion', async testContext => {
  const now = Date.now();
  testContext.mock.method(Date, 'now', () => now);
  for (const { cushion, ageMs, blocked, reason = 'SHRINK_PROJECTED_CROSSING', earlierWarning = false,
    remainingMs = 135_000 } of [
    { cushion: .0085, ageMs: 15_646, blocked: true, remainingMs: 163_154 },
    { cushion: .0085, ageMs: 15_646, blocked: true, remainingMs: 135_001 },
    { cushion: .0085, ageMs: 15_646, blocked: false, remainingMs: 135_000 },
    { cushion: .0036, ageMs: 13_655, blocked: true },
    { cushion: .0055, ageMs: 41_728, blocked: true },
    { cushion: .0055, ageMs: 60_000, blocked: true },
    { cushion: .006, ageMs: 13_655, blocked: false },
    { cushion: .0036, ageMs: 60_001, blocked: false },
    { cushion: .0036, ageMs: 13_655, blocked: false, reason: 'SHRINK_LONG_TREND_RECOVERY' },
    { cushion: .0036, ageMs: 13_655, blocked: true, reason: 'SHRINK_LONG_TREND_RECOVERY', earlierWarning: true },
  ]) {
    const f = fixture({ liveWick: true, selectLateStage: () => null });
    const ctx = f.ctx('COPPER');
    const { ticker } = ctx.s;
    ctx.s.marketCloseTs = now + remainingMs;
    ctx.s.yesAsk = .93;
    ctx.s.yesBid = .92;
    ctx.s.yesAskSize = 100;
    const price = 2000 + cushion;
    f.proxy.history.COPPER = Array.from({ length: 1551 }, (_, i) => ({
      sourceAt: now - (1550 - i) * 200,
      price: price - Math.min((1550 - i) * .000005, .0015),
    }));
    f.proxy.snapshot = () => ({ status: 'FRESH_PROXY', sourceAt: now, price });
    f.executor.restore({ ...f.executor.snapshot(), shrinkingGuards: {
      'wick:COPPER:yes': { asset: 'COPPER', ticker, side: 'yes', blocked: true,
        triggeredAt: now - ageMs, triggerReason: reason,
        ...(earlierWarning ? { projectedCrossingAt: now - ageMs } : {}) },
    } });
    await f.executor.tick(ctx);
    assert.equal(f.requests.length, blocked ? 0 : 1, JSON.stringify(f.logs));
    if (blocked && remainingMs <= 135_000) {
      const log = f.logs.find(event => event.reason === 'COPPER_WICK_PROJECTED_CROSSING_CUSHION_TOO_SMALL');
      assert.equal(log?.shrinkingGuard.minimumCushion, .006);
      assert.equal(log?.shrinkingGuard.warningAgeMs, ageMs);
    }
  }
});

test('USD/CAD wick entries open at exactly two minutes', async testContext => {
  const now = Date.now();
  testContext.mock.method(Date, 'now', () => now);
  const f = fixture({ liveWick: true, selectLateStage: () => null });
  const ctx = f.ctx('USDCAD');
  ctx.s.yesAsk = .93;
  ctx.s.yesBid = .92;
  ctx.s.yesAskSize = 100;
  f.proxy.history.USDCAD = Array.from({ length: 1551 }, (_, i) => ({
    sourceAt: now - (1550 - i) * 200,
    price: 2000.01,
  }));
  f.proxy.snapshot = () => ({ status: 'FRESH_PROXY', sourceAt: now, price: 2000.01 });

  ctx.s.marketCloseTs = now + 120_001;
  await f.executor.tick(ctx);
  assert.equal(f.requests.length, 0);

  ctx.s.marketCloseTs = now + 120_000;
  await f.executor.tick(ctx);
  assert.equal(f.requests.length, 1, JSON.stringify(f.logs));
});

test('rising 90-cent entries respect the WTI, Copper and USD/CAD cutoffs',async testContext=>{
  const now=Date.now();
  testContext.mock.method(Date,'now',()=>now);
  for(const [asset, windowMs] of [['WTI', 180_000], ['COPPER', 135_000], ['USDCAD', 120_000]]){
    const f=fixture(),ctx=f.ctx(asset);
    const signal={ticker:ctx.s.ticker,at:now,side:'yes',target:2000,direction:'rising'};
    ctx.getFallingNinetySignal=()=>signal;
    f.proxy.snapshot=()=>({status:'FRESH_PROXY',estimatedCushion:.06,
      movement:{15:{cushionChange:.001},60:{cushionChange:.001}}});
    ctx.s.marketCloseTs=now+windowMs+1;
    await f.executor.tick(ctx);
    assert.equal(f.requests.length,0,asset);

    ctx.s.marketCloseTs=now+windowMs;
    await f.executor.tick(ctx);
    assert.equal(f.requests.length,1,JSON.stringify(f.logs));
  }
});

test('batch scan shares one read but preserves the single-market execution refresh',async()=>{
  const f=fixture(),requests=[],seen=[];
  let now=Date.now();
  const markets=Object.fromEntries(['GOLD','SILVER','COPPER'].map(asset=>{
    const ticker=f.shared[asset].ticker;
    return [asset,{ticker,status:'active',close_time:new Date(now+120000).toISOString()}];
  }));
  const rows=Object.values(markets).map(({ticker})=>({ticker,orderbook_fp:{
    yes_dollars:[['.20','5'],['.89','17']],no_dollars:[['.10','9']]}}));
  const observer={current:markets,series:{},read:async(path)=>{
    requests.push(path);
    return path.startsWith('/markets/orderbooks?')?{orderbooks:rows}:rows[0];
  }};
  const runner=new LateMarketRunner(observer,{shared:f.shared,now:()=>now,log:()=>{},
    executor:{tick:async ctx=>{
      await ctx.refreshInitialQuote();
      seen.push([ctx.asset,ctx.s.yesAsk,ctx.s.yesAskSize,ctx.s.lastQuoteMessageTs]);
      if(ctx.asset==='GOLD') await ctx.refreshQuote();
      if(ctx.asset==='SILVER') now+=2001;
    }}});
  await runner.tick();
  assert.deepEqual(seen.map(v=>v.slice(0,3)),[['GOLD',.9,9],['SILVER',.9,9],['COPPER',.9,9]]);
  assert.equal(seen[0][3],seen[1][3]);
  assert.ok(seen[2][3]-seen[1][3]>2000);
  assert.equal(requests.length,3);
  assert.deepEqual(new URL(requests[0],'https://example.invalid').searchParams.getAll('tickers'),
    Object.values(markets).map(m=>m.ticker));
  assert.equal(requests[1],'/markets/'+markets.GOLD.ticker+'/orderbook?depth=1');
  assert.equal(requests[2],'/markets/'+markets.COPPER.ticker+'/orderbook?depth=1');
});

test('batch scan falls back to single books when the batch route slows or fails',async()=>{
  const f=fixture(),requests=[];
  let now=Date.now();
  const markets=Object.fromEntries(['GOLD','SILVER'].map(asset=>[asset,{
    ticker:f.shared[asset].ticker,status:'active',close_time:new Date(now+120000).toISOString()}]));
  const observer={current:markets,series:{},read:async(path)=>{
    requests.push(path);
    if(path.startsWith('/markets/orderbooks?')){now+=2001;return {orderbooks:[]};}
    return {orderbook_fp:{yes_dollars:[['.89','5']],no_dollars:[['.10','9']]}};
  }};
  const runner=new LateMarketRunner(observer,{shared:f.shared,now:()=>now,log:()=>{},
    executor:{tick:async ctx=>ctx.refreshInitialQuote()}});
  await runner.tick();
  await runner.tick();
  assert.equal(requests.filter(p=>p.startsWith('/markets/orderbooks?')).length,1);
  assert.equal(requests.filter(p=>p.endsWith('/orderbook?depth=1')).length,4);
});

test('batch scan cannot substitute for the final live wick book',async()=>{
  const f=fixture({liveWick:true,selectLateStage:()=>null});
  const ctx=f.ctx('WTI');
  f.proxy.snapshot=asset=>{
    const at=Date.now();
    f.proxy.history[asset]=Array.from({length:1001},(_,i)=>({sourceAt:at-(1000-i)*200,price:2010}));
    return {status:'FRESH_PROXY',sourceAt:at,price:2010};
  };
  let initial=0, singles=0;
  ctx.refreshInitialQuote=async()=>{initial++;await f.ctx('WTI').refreshQuote();};
  ctx.refreshQuote=async phase=>{
    assert.equal(phase,'FINAL');
    singles++;
    ctx.s.yesAsk=.91;
    await f.ctx('WTI').refreshQuote();
  };
  await f.executor.tick(ctx);
  assert.equal(initial,1);
  assert.equal(singles,1);
  assert.equal(f.requests.length,0);
});

test('Pyth ladder reads one final book after both account checks and sizes from its liquidity',async()=>{
  const f=fixture(),ctx=f.ctx('GOLD'),refresh=ctx.refreshQuote;
  ctx.s.marketCloseTs=Date.now()+40000;
  ctx.s.yesAsk=.98;ctx.s.yesBid=.97;
  let accountChecks=0;
  const phases=[];
  f.api.getOrders=async()=>{accountChecks++;return [];};
  ctx.refreshInitialQuote=async()=>{
    assert.equal(accountChecks,0);
    phases.push('INITIAL');
    ctx.s.yesAskSize=1;
    await refresh();
  };
  ctx.refreshQuote=async phase=>{
    assert.equal(phase,'FINAL');
    assert.equal(accountChecks,2);
    phases.push(phase);
    ctx.s.yesAskSize=3;
    await refresh();
  };
  await f.executor.tick(ctx);
  assert.deepEqual(phases,['INITIAL','FINAL']);
  assert.equal(f.requests.length,1);
  assert.equal(f.requests[0].count,'3.00');
});

test('shared executor queues a market behind a live order and runs it after reconciliation',async()=>{
  const f=fixture();
  const hold=Promise.withResolvers(),started=Promise.withResolvers();
  const place=f.api.placeOrder;
  f.api.placeOrder=async body=>{
    if (body.ticker===f.shared.GOLD.ticker) {
      started.resolve();
      await hold.promise;
    }
    return place(body);
  };
  const gold=f.executor.tick(f.ctx('GOLD'));
  await started.promise;
  const silver=f.executor.tick(f.ctx('SILVER'));
  await Promise.resolve();
  assert.equal(f.requests.length,0);
  hold.resolve();
  await Promise.all([gold,silver]);
  assert.deepEqual(f.requests.map(body=>body.ticker),[f.shared.GOLD.ticker,f.shared.SILVER.ticker]);
  assert.equal(f.saved().pending,null);
});

test('Pyth live ladder and wick accept a 2.5s history gap and reject a wider gap',async()=>{
  const clock=Date.now, now=clock();
  Date.now=()=>now;
  try {
    for(const wick of [false,true]) {
      for(const gapMs of [2500,2600]) {
        const f=fixture(wick?{liveWick:true,selectLateStage:()=>null}:{});
        const s=f.shared.GOLD;
        s.marketCloseTs=now+(wick?80000:50000);
        s.yesAsk = wick ? 0.90 : 0.97;
        s.yesBid=s.yesAsk-.01;
        const gapStart=now-(wick?48300:11300);
        f.proxy.history.GOLD=Array.from({length:701},(_,i)=>now-70000+i*100)
          .filter(t=>t<=gapStart || t>=gapStart+gapMs)
          .map(sourceAt=>({sourceAt,price:2010}));
        f.proxy.snapshot=()=>({status:'FRESH_PROXY',sourceAt:now,price:2010});

        await f.executor.tick(f.ctx('GOLD'));
        assert.equal(f.requests.length,gapMs===2500?1:0,JSON.stringify(f.logs));
        if(gapMs>2500) {
          const history=f.logs.find(e=>e.event==='ENTRY_BLOCKED')?.shrinkingGuard?.referenceHistory;
          assert.equal(history?.gapMs,gapMs);
          assert.equal(history?.maximumGapMs,2500);
        }
      }
    }
  } finally { Date.now=clock; }
});

test('Rising-90 books start with the full warmup and reach the executor in the entry window', async () => {
  const at = Date.now();
  for (const [asset, entrySeconds] of [['WTI', 180], ['COPPER', 135], ['USDCAD', 120]]) {
    for (const [offset, reads, ticks] of [[60_001, 0, 0], [60_000, 1, 0], [1, 1, 0], [0, 1, 1]]) {
      const f = fixture();
      const ticker = f.shared[asset].ticker;
      const current = {[asset]: {ticker, status:'open',
        close_time:new Date(at + entrySeconds * 1000 + offset).toISOString()}};
      const scans = [], executions = [], bookReads = [];
      const data = {current, series:{}, canSampleFalling:marketAsset=>marketAsset===asset,
        read: async route => {
          bookReads.push(route);
          return {orderbook_fp:{yes_dollars:[], no_dollars:[['.11','2']]}};
        },
        sampleFallingBook:marketAsset=>scans.push(marketAsset)};
      const executor = {entryScanFor:()=>({wick:false, ladder:false, falling:true}),
        tick:async ctx=>executions.push(ctx.asset)};
      const runner = new LateMarketRunner(data,{shared:f.shared,executor,now:()=>at,log:()=>{}});
      await runner.tick();
      assert.equal(bookReads.length, reads, asset);
      assert.deepEqual(scans, reads ? [asset] : [], asset);
      assert.deepEqual(executions, ticks ? [asset] : [], asset);
    }
  }
});

test('live-only rising 90 signal comes from live scan books with batch or single reads',async()=>{
  const {LiveLateMarketData}=await import('../../src/engine/liveLateMarketData.js');
  const previous=process.env.LATE_MARKETS_BATCH_BOOKS_ENABLED;
  try {
    for(const batching of [true,false]) {
      process.env.LATE_MARKETS_BATCH_BOOKS_ENABLED=String(batching);
      const f=fixture(), reads=[], signals=[];
      let now=Date.now(), price=.89;
      const data=new LiveLateMarketData({
        now:()=>now,
        log:()=>{},
        proxy:{snapshot:()=>({status:'FRESH_PROXY'})},
        read:async route=>{
          reads.push(route);
          const book={orderbook_fp:{yes_dollars:[],no_dollars:[[(1-price).toFixed(2),'500']]}};
          if(route.startsWith('/markets/orderbooks?')) {
            const tickers=new URL(route,'https://example.invalid').searchParams.getAll('tickers');
            return {orderbooks:tickers.map(ticker=>({ticker,...book}))};
          }
          return book;
        },
      });
      for(const asset of Object.keys(LIVE_LATE_MARKETS)) {
        data.nextDiscovery[asset]=now+60000;
        if(!['WTI','COPPER'].includes(asset)) continue;
        data.current[asset]={ticker:f.shared[asset].ticker,status:'open',floor_strike:2000,
          close_time:new Date(now+130000).toISOString()};
        data.series[asset]={fee_type:'quadratic',fee_multiplier:1};
      }
      const runner=new LateMarketRunner(data,{shared:f.shared,now:()=>now,log:()=>{},
        executor:{tick:async ctx=>signals.push(ctx.getFallingNinetySignal())}});
      await runner.tick();
      assert.deepEqual(signals,[null,null]);
      now+=5000;price=.94;
      await runner.tick();
      assert.deepEqual(signals.slice(2).map(s=>[s.ticker,s.side,s.target,s.direction]),[
        [f.shared.WTI.ticker,'yes',2000,'rising'],
        [f.shared.COPPER.ticker,'yes',2000,'rising'],
      ]);
      assert.equal(reads.length,batching?2:4);
      assert.ok(reads.every(route=>batching?route.startsWith('/markets/orderbooks?'):route.endsWith('/orderbook?depth=1')));
      now+=5000;price=.90;
      await runner.tick();
      assert.deepEqual(signals.slice(4),[null,null]);
      now+=5000;price=.91;
      await runner.tick();
      assert.deepEqual(signals.slice(6),[null,null]);
    }
  } finally {
    if(previous===undefined) delete process.env.LATE_MARKETS_BATCH_BOOKS_ENABLED;
    else process.env.LATE_MARKETS_BATCH_BOOKS_ENABLED=previous;
  }
});

test('live-only metadata rolls at expiry and drops signals from the previous ticker',async()=>{
  const {LiveLateMarketData}=await import('../../src/engine/liveLateMarketData.js');
  let now=Date.now(), close=now+20000, ticker='KXWTI15M-FIRST';
  const data=new LiveLateMarketData({
    now:()=>now,
    log:()=>{},
    proxy:{snapshot:()=>({status:'FRESH_PROXY'})},
    read:async route=>{
      if(route==='/series/KXWTI15M')
        return {series:{ticker:'KXWTI15M',frequency:'fifteen_min',fee_type:'quadratic',fee_multiplier:1}};
      if(route.startsWith('/markets?'))
        return {markets:[{ticker,status:'open',open_time:new Date(close-900000).toISOString(),
          close_time:new Date(close).toISOString()}]};
      assert.equal(route,'/markets/'+ticker);
      return {market:{ticker,floor_strike:2000}};
    },
  });
  await data.refreshAsset('WTI');
  assert.equal(data.current.WTI.floor_strike,2000);
  data.sampleFallingBook('WTI',data.current.WTI,{yes:{price:.89,size:500}},now);
  now+=5000;
  data.sampleFallingBook('WTI',data.current.WTI,{yes:{price:.90,size:500}},now-2001);
  assert.equal(data.getFallingNinetySignal('WTI'),null);
  data.sampleFallingBook('WTI',data.current.WTI,{yes:{price:.90,size:500}},now);
  assert.equal(data.getFallingNinetySignal('WTI').ticker,ticker);
  now=close;
  close+=900000;
  ticker='KXWTI15M-NEXT';
  await data.refreshAsset('WTI');
  assert.equal(data.current.WTI.ticker,ticker);
  assert.equal(data.getFallingNinetySignal('WTI'),undefined);
});

test('USD/JPY wick requires 2.0 pips before and after account checks and caps live entries at $50',async()=>{
  const clock=Date.now, now=clock();
  Date.now=()=>now;
  try {
    for(const side of ['yes','no']) {
      for(const [initial, final, expected] of [[.0199,.0199,0],[.020,.020,1],[.021,.0199,0]]) {
        const f=fixture({liveWick:true,entryScan:trialEntryScan,allowOrder:trialAllowsOrder,
          selectLateStage:()=>null}), ctx=f.ctx('USDJPY');
        ctx.s.marketCloseTs = now + 119000;
        const price = .925;
        ctx.s.yesAsk = side === 'yes' ? price : .085;
        ctx.s.yesBid = side === 'yes' ? .915 : 1 - price;
        const place = f.api.placeOrder;
        f.api.placeOrder = async body => {
          const count = Number(body.count);
          return {...await place(body), average_fee_paid: String(lateFee(count, price) / count)};
        };
        let cushion=initial;
        f.proxy.snapshot=asset=>{
          const sign=side==='yes'?1:-1;
          const history=Array.from({length: 1551},(_,i)=>({
            sourceAt:now-310000+i*200,
            price:2000+sign*(cushion-(1550 - i)*.000005),
          }));
          f.proxy.history[asset]=history;
          return {status:'FRESH_PROXY',sourceAt:now,price:history.at(-1).price};
        };
        const refresh=ctx.refreshQuote;
        ctx.refreshQuote=async phase=>{
          if(phase==='FINAL') cushion=final;
          await refresh();
        };
        await f.executor.tick(ctx);
        assert.equal(f.requests.length,expected,JSON.stringify(f.logs));
        if(!expected) {
          const blocked=f.logs.find(e=>e.reason==='USDJPY_WICK_CUSHION_TOO_SMALL');
          assert.equal(blocked?.shrinkingGuard.minimumCushion,.020);
          assert.equal(blocked?.shrinkingGuard.targetCrossings,0);
        } else {
          const count = Number(f.requests[0].count);
          assert.equal(ctx.s.activeTrade?.side, side);
          assert.equal(ctx.s.activeTrade.sim, false);
          assert.ok(Number.isInteger(count));
          assert.ok(count * price + lateFee(count, price) <= 50);
          assert.ok((count + 1) * price <= 50);
          assert.ok((count + 1) * price + lateFee(count + 1, price) > 50);
          assert.ok(ctx.s.activeTrade.originalCost <= 50);
        }
      }
    }
  } finally { Date.now=clock; }
});

test('markets added after November 27 cannot submit fresh orders',async()=>{
  const f=fixture({liveWick:true});
  for(const asset of ['GBPUSD','PLATINUM','USDMXN']){
    const ctx=f.ctx(asset);
    ctx.s.marketCloseTs=Date.now()+75000;
    ctx.s.yesAsk=.97;
    ctx.s.yesBid=.96;
    await f.executor.tick(ctx);
  }
  assert.equal(f.requests.length,0);
});

test('Gold wick entries open at exactly two minutes', async t => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const f = fixture({ liveWick: true, selectLateStage: () => null });
  const ctx = f.ctx('GOLD');
  ctx.s.yesAsk = .94;
  ctx.s.yesBid = .93;
  f.proxy.history.GOLD = Array.from({ length: 1001 }, (_, i) => ({
    sourceAt: now - (1000 - i) * 200,
    price: 2010,
  }));
  f.proxy.snapshot = () => ({ status: 'FRESH_PROXY', sourceAt: now, price: 2010 });

  ctx.s.marketCloseTs = now + 120_001;
  await f.executor.tick(ctx);
  assert.equal(f.requests.length, 0);

  ctx.s.marketCloseTs = now + 120_000;
  await f.executor.tick(ctx);
  assert.equal(f.requests.length, 1, JSON.stringify(f.logs));
});

test('Brent live wick requires the two-minute window and a five-second five-cent cushion', async t => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const [remainingMs, heldMs, cushion, shouldEnter] of [
    [120_001, 60_000, .05, false],
    [120_000, 4_800, .05, false],
    [120_000, 60_000, .049, false],
    [120_000, 5_000, .05, true],
    [30_000, 60_000, .05, false],
  ]) {
    const f = fixture({ liveWick: true, selectLateStage: () => null });
    const ctx = f.ctx('BRENT');
    ctx.s.marketCloseTs = now + remainingMs;
    f.proxy.history.BRENT = Array.from({ length: 1001 }, (_, i) => {
      const age = (1000 - i) * 200;
      return { sourceAt: now - age, price: 2000 + (age <= heldMs ? cushion : .049) };
    });
    f.proxy.snapshot = () => ({ status: 'FRESH_PROXY', sourceAt: now, price: 2000 + cushion });
    await f.executor.tick(ctx);
    assert.equal(f.requests.length, Number(shouldEnter), JSON.stringify(f.logs));
  }
});

test('EUR/USD and USD/JPY enforce wick and ladder entry cutoffs',async testContext=>{
  const now=Date.now();
  testContext.mock.method(Date,'now',()=>now);
  for(const pair of ['EURUSD','USDJPY']){
    for(const wick of [false,true]){
      const f=fixture(wick ? {liveWick:true,selectLateStage:()=>null} : {});
      const ctx=f.ctx(pair);
      ctx.s.yesAsk=.95;
      ctx.s.yesBid=.94;
      f.proxy.snapshot=asset=>{
        f.proxy.history[asset]=Array.from({length:1001},(_,i)=>({
          sourceAt:now-(1000-i)*200,price:2010-(1000-i)*.00001,
        }));
        return {status:'FRESH_PROXY',sourceAt:now,price:2010};
      };
      const cutoffMs = pair === 'EURUSD' && wick ? 105_000 : 120_000;
      ctx.s.marketCloseTs = now + cutoffMs + 1;
      await f.executor.tick(ctx);
      assert.equal(f.requests.length,0);

      ctx.s.marketCloseTs = now + cutoffMs;
      await f.executor.tick(ctx);
      assert.equal(f.requests.length,1,JSON.stringify(f.logs));
    }
  }
});

test('EUR/USD ladder enforces the 0.4-pip floor in the final minute', async t => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const [remainingMs, cushion, price, shouldEnter] of [
    [60_001, .00003, .95, true],
    [60_000, .00003, .97, false],
    [60_000, .00004, .97, true],
    [21_000, .00003, .98, false],
  ]) {
    const f = fixture();
    const ctx = f.ctx('EURUSD');
    ctx.s.marketCloseTs = now + remainingMs;
    ctx.s.yesAsk = price;
    ctx.s.yesBid = price - .01;
    const referencePrice = 2000 + cushion;
    f.proxy.history.EURUSD = Array.from({ length: 1551 }, (_, i) => ({
      sourceAt: now - (1550 - i) * 200,
      price: referencePrice,
    }));
    f.proxy.snapshot = () => ({ status: 'FRESH_PROXY', sourceAt: now, price: referencePrice });
    await f.executor.tick(ctx);
    assert.equal(f.requests.length, Number(shouldEnter), JSON.stringify(f.logs));
    if (!shouldEnter) {
      assert.ok(f.logs.some(event => event.reason === 'EURUSD_LADDER_CUSHION_TOO_SMALL'));
    }
  }
});

test('USD/JPY ladder applies the 2.4-pip floor only to under_60', async t => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const [remainingMs, cushion, ask, shouldEnter] of [
    [55_000, .023, .97, false],
    [55_000, .024, .97, true],
    [40_000, .023, .98, true],
  ]) {
    const f = fixture();
    const ctx = f.ctx('USDJPY');
    ctx.s.marketCloseTs = now + remainingMs;
    ctx.s.yesAsk = ask;
    ctx.s.yesBid = ask - .01;
    const price = 2000 + cushion;
    f.proxy.history.USDJPY = Array.from({ length: 1551 }, (_, i) => ({
      sourceAt: now - (1550 - i) * 200,
      price,
    }));
    f.proxy.snapshot = () => ({ status: 'FRESH_PROXY', sourceAt: now, price });
    await f.executor.tick(ctx);
    assert.equal(f.requests.length, Number(shouldEnter), JSON.stringify(f.logs));
    if (!shouldEnter) {
      assert.ok(f.logs.some(event => event.reason === 'USDJPY_LADDER_CUSHION_TOO_SMALL'));
    }
  }
});

test('EUR/USD ladder requires a flat or widening 15-second cushion for under_45', async t => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const [remainingMs, ask, change, shouldEnter] of [
    [40_000, .98, -.00002, false],
    [40_000, .98, 0, true],
    [40_000, .98, .00002, true],
    [55_000, .97, -.00002, true],
  ]) {
    const f = fixture();
    const ctx = f.ctx('EURUSD');
    ctx.s.marketCloseTs = now + remainingMs;
    ctx.s.yesAsk = ask;
    ctx.s.yesBid = ask - .01;
    const price = 2000.00020;
    f.proxy.history.EURUSD = Array.from({ length: 1551 }, (_, i) => {
      const ageMs = (1550 - i) * 200;
      return { sourceAt: now - ageMs, price: price - change * Math.min(ageMs, 15_000) / 15_000 };
    });
    f.proxy.snapshot = () => ({ status: 'FRESH_PROXY', sourceAt: now, price });
    await f.executor.tick(ctx);
    assert.equal(f.requests.length, Number(shouldEnter), JSON.stringify(f.logs));
    if (!shouldEnter) {
      assert.ok(f.logs.some(event => event.reason === 'EURUSD_LADDER_CUSHION_NARROWING'));
    }
  }
});

test('live lineup expansion permits only the approved stages and wick rules', () => {
  const base = {kind: 'entry', mode: 'LATE_SETTLEMENT', sim: false};
  const wick = {...base, stageId: 'wick_5s', side: 'yes', body: {price: .96}, entrySecondsRemaining: 100, shrinkingGuard: {currentCushion: .00020}};
  for (const asset of MANAGED_ASSETS) {
    const shrinkingGuard = {currentCushion: asset === 'USDJPY' ? .020 : .00020};
    assert.equal(trialAllowsOrder({...wick, asset, shrinkingGuard}),
      ['BTC', 'GOLD', 'COPPER', 'EURUSD', 'WTI', 'USDCAD', 'USDJPY', 'AUDUSD'].includes(asset));
    for (const stageId of ['under_60', 'under_45', 'under_45_extra']) {
      const allowed = ['BTC', 'GOLD', 'SILVER'].includes(asset) ||
        (asset === 'EURUSD' && stageId === 'under_45') ||
        (asset === 'USDJPY' && ['under_60', 'under_45'].includes(stageId));
      assert.equal(trialAllowsOrder({...base, asset, stageId}), allowed);
    }
    assert.equal(trialAllowsOrder({...base, asset, stageId:'falling_90_cushion_trend'}),
      ['WTI', 'COPPER', 'USDCAD'].includes(asset));
    for (const stageId of [undefined, 'unknown']) {
      assert.equal(trialAllowsOrder({...base, asset, stageId}), false);
    }
  }
  for (const asset of ['BTC', 'GOLD']) {
    assert.equal(trialAllowsOrder({...wick, asset, body: {price: .97}}), false);
    assert.equal(trialAllowsOrder({...wick, asset, side: 'no', body: {price: .03}}), false);
    assert.equal(trialAllowsOrder({...wick, asset, side: 'no', body: {price: .0301}}), true);
  }
  for (const [asset, seconds] of [['COPPER', 135], ['EURUSD', 105], ['WTI', 120], ['USDCAD', 120]]) {
    assert.equal(trialAllowsOrder({...wick, asset, entrySecondsRemaining: seconds}), true);
    for (const value of [0, seconds + .001, undefined]) {
      assert.equal(trialAllowsOrder({...wick, asset, entrySecondsRemaining: value}), false);
    }
  }
  assert.equal(trialAllowsOrder({...base, asset: 'BTC', stageId: 'under_45', retestSignal: {}}), false);
  assert.equal(trialAllowsOrder({...base, asset: 'BTC', mode: 'SCALP', chartSignal: {}}), false);
  assert.equal(trialAllowsOrder({...base, kind: 'exit', asset: 'BRENT'}), true);
  assert.equal(trialAllowsOrder({...base, asset: 'BRENT', sim: true, stageId: 'wick_5s'}), true);
});

test('live lineup trial blocks excluded requests before journaling and permits Silver ladder', async () => {
  const f = fixture({allowOrder: trialAllowsOrder});
  const eur = f.ctx('EURUSD');
  eur.s.marketCloseTs = Date.now() + 50_000;
  eur.s.yesAsk = .97;
  eur.s.yesBid = .96;
  await f.executor.tick(eur);
  await f.executor.tick(eur);
  assert.equal(f.requests.length, 0);
  assert.equal(f.executor.snapshot().pending, null);
  assert.equal(f.executor.snapshot().lateStages[eur.s.ticker], undefined);
  const skips = f.logs.filter(event => event.event === 'TRIAL_ENTRY_SKIPPED');
  assert.equal(skips.length, 1, JSON.stringify(f.logs));
  assert.equal(skips[0].strategy, 'under_60');

  const silver = f.ctx('SILVER');
  silver.s.marketCloseTs = Date.now() + 50_000;
  silver.s.yesAsk = .97;
  silver.s.yesBid = .96;
  await f.executor.tick(silver);
  assert.equal(f.requests.length, 1, JSON.stringify(f.logs));
  assert.equal(f.requests[0].ticker, silver.s.ticker);
});

test('live lineup trial settles an existing position in an excluded market', async () => {
  const previous = fixture();
  const ctx = previous.ctx('EURUSD');
  ctx.s.marketCloseTs = Date.now() + 50_000;
  ctx.s.yesAsk = .97;
  ctx.s.yesBid = .96;
  await previous.executor.tick(ctx);
  const trade = ctx.s.activeTrade;
  assert.ok(trade, JSON.stringify(previous.logs));

  const f = fixture({allowOrder: trialAllowsOrder});
  f.executor.restore(previous.saved());
  f.api.getMarket = async ticker => ({ticker, status: 'finalized', result: trade.side});
  f.api.getPositions = async () => [];
  f.api.getAllSettlements = async () => [{ticker: trade.ticker,
    settled_time: new Date(trade.startedAt + 1000).toISOString(), market_result: trade.side}];
  f.api.getAllFills = async () => [];
  await f.executor.tick(f.ctx('EURUSD'));
  assert.equal(f.shared.EURUSD.activeTrade, null, JSON.stringify(f.logs));
  assert.equal(f.requests.length, 0);
  assert.ok(f.logs.some(event => event.event === 'SETTLED' && event.ticker === trade.ticker));
});


test('live lineup expansion opens the WTI wick at two minutes with the existing late cutoff', async t => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const [remainingMs, allowed] of [[120_001, false], [120_000, true], [90_001, true], [30_000, false]]) {
    const f = fixture({allowOrder: trialAllowsOrder, liveWick: true, selectLateStage: () => null});
    const ctx = f.ctx('WTI');
    ctx.s.marketCloseTs = now + remainingMs;
    ctx.s.yesAsk = .94;
    ctx.s.yesBid = .93;
    f.proxy.history.WTI = Array.from({ length: 1551 }, (_, i) => ({
      sourceAt: now - (1550 - i) * 200, price: 2010,
    }));
    f.proxy.snapshot = () => ({ status: 'FRESH_PROXY', sourceAt: now, price: 2010 });
    await f.executor.tick(ctx);
    assert.equal(f.requests.length, Number(allowed), JSON.stringify(f.logs));
  }
});

test('live lineup expansion enforces the FX ladder stage and cushion together', async t => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const [asset, milliseconds, ask, cushion, allowed] of [
    ['EURUSD', 55_000, .97, .00020, false],
    ['EURUSD', 40_000, .98, .00012, false],
    ['EURUSD', 40_000, .98, .00013, true],
    ['USDJPY', 55_000, .97, .023, false],
    ['USDJPY', 55_000, .97, .024, true],
    ['USDJPY', 40_000, .98, .023, true],
  ]) {
    const f = fixture({allowOrder: trialAllowsOrder});
    const ctx = f.ctx(asset);
    ctx.s.marketCloseTs = now + milliseconds;
    ctx.s.yesAsk = ask;
    ctx.s.yesBid = ask - .01;
    const price = 2000 + cushion;
    f.proxy.history[asset] = Array.from({ length: 1551 }, (_, i) => ({
      sourceAt: now - (1550 - i) * 200,
      price,
    }));
    f.proxy.snapshot = () => ({ status: 'FRESH_PROXY', sourceAt: now, price });
    await f.executor.tick(ctx);
    assert.equal(f.requests.length, Number(allowed), JSON.stringify(f.logs));
  }
});


test('Gold early ladder reuses the $50 stage and its 97-cent threshold', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const [seconds, ask, expected] of [[100.001, .97, 0], [100, .969, 0], [100, .97, 1]]) {
    const f = fixture({selectLateStage: productionLateStage, allowOrder: trialAllowsOrder,
      entryScan: trialEntryScan});
    const ctx = f.ctx('GOLD');
    ctx.s.marketCloseTs = now + seconds * 1000;
    ctx.s.yesAsk = ask;
    ctx.s.yesBid = ask - .01;
    f.proxy.snapshot = () => {
      f.proxy.history.GOLD = Array.from({length: 1551}, (_, i) => ({
        sourceAt: now - (1550 - i) * 200, price: 2010,
      }));
      return {status: 'FRESH_PROXY', sourceAt: now, price: 2010};
    };
    await f.executor.tick(ctx);
    assert.equal(f.requests.length, expected, JSON.stringify(f.logs));
    if (expected) {
      const entry = f.logs.find(event => event.event === 'ENTRY_CONFIRMED');
      assert.equal(entry.stage, 'under_60');
      assert.equal(entry.sim, false);
      assert.ok(entry.totalCost <= 50);
      now += 41_000;
      f.advance();
      await f.executor.tick(ctx);
      assert.equal(f.requests.length, 1);
    }
  }
});

test('live entry scan uses the approved pre-book timing and stages', () => {
  assert.deepEqual(trialEntryScan('GOLD', 121), {wick:false,ladder:false,falling:false});
  assert.deepEqual(trialEntryScan('GOLD', 120), {wick:true,ladder:false,falling:false});
  assert.equal(trialEntryScan('GOLD', 100.001).ladder, false);
  assert.equal(trialEntryScan('GOLD', 100).ladder, true);
  assert.equal(trialEntryScan('BTC', 100.001).ladder, false);
  assert.equal(trialEntryScan('BTC', 100).ladder, true);
  assert.equal(trialEntryScan('SILVER', 90).ladder, false);
  assert.deepEqual(trialEntryScan('GOLD', 59), {wick:true,ladder:true,falling:false});
  assert.equal(trialEntryScan('EURUSD', 50).ladder, false);
  assert.equal(trialEntryScan('EURUSD', 44).ladder, true);
  assert.equal(trialEntryScan('USDJPY', 59).ladder, true);
  assert.equal(trialEntryScan('USDJPY', 120).wick, true);
  assert.equal(trialEntryScan('USDJPY', 120.001).wick, false);
  assert.equal(trialEntryScan('USDJPY', 0).wick, false);
  assert.equal(trialEntryScan('WTI', 121).wick, false);
  assert.equal(trialEntryScan('WTI', 120).wick, true);
  assert.equal(trialEntryScan('WTI', 30).wick, false);
  assert.equal(trialEntryScan('COPPER', 135).wick, true);
  assert.equal(trialEntryScan('SOL', 80).wick, false);
  assert.deepEqual(trialEntryScan('USDCAD', 120), {wick:true,ladder:false,falling:true});
  assert.equal(trialEntryScan('USDCAD', 121).wick, false);
  assert.equal(trialEntryScan('USDCAD', 30).wick, false);
});

test('live entry scan drops blocked tickers from books and retains held and pending work', async () => {
  const f = fixture(), now = Date.now(), requests = [], seen = [], watched = [];
  const current = Object.fromEntries(['GOLD','EURUSD','BRENT','GBPUSD'].map(asset => [asset,{
    ticker:f.shared[asset].ticker, status:'open', close_time:new Date(now+110000).toISOString(),
  }]));
  f.shared.BRENT.activeTrade = {ticker:current.BRENT.ticker};
  const observer = {current, series:{}, canSampleFalling:()=>true,
    sampleFallingBook:()=>assert.fail('Live lineup excludes falling-90 entry'),
    read:async path=>{
      requests.push(path);
      const tickers = new URL(path,'https://example.invalid').searchParams.getAll('tickers');
      return {orderbooks:tickers.map(ticker=>({ticker,orderbook_fp:{
        yes_dollars:[['.89','5']],no_dollars:[['.10','9']],
      }}))};
    }};
  const runner = new LateMarketRunner(observer,{shared:f.shared,now:()=>now,log:()=>{},
    executor:{
      entryScanFor:(asset,ticker,seconds)=>trialEntryScan(asset,seconds),
      hasPendingOrder:asset=>asset==='USDCAD',
      observeExitQuote:({asset})=>watched.push(asset),
      tick:async ({asset,refreshInitialQuote})=>{
        seen.push(asset);
        if(asset==='GOLD') await refreshInitialQuote();
      },
    }});
  await runner.tick();
  assert.equal(requests.length,1);
  assert.deepEqual(new URL(requests[0],'https://example.invalid').searchParams.getAll('tickers'),
    [current.GOLD.ticker,current.BRENT.ticker]);
  assert.deepEqual(seen,['GOLD','BRENT','USDCAD']);
  assert.deepEqual(watched,['BRENT']);
});

test('live entry scan skips pre-quote executor reads and preserves simulation', async () => {
  const f = fixture({liveWick:true,entryScan:trialEntryScan,allowOrder:trialAllowsOrder});
  let reads = 0;
  const ctx = f.ctx('GOLD');
  const refresh = ctx.refreshQuote;
  ctx.refreshQuote = async () => { reads++; await refresh(); };
  await f.executor.tick(ctx);
  assert.equal(reads,0);
  assert.equal(f.requests.length,0);
  f.shared.simMode = true;
  await f.executor.tick(ctx);
  assert.ok(reads > 0);
});


test('live USD/CAD wick requires 2.0 pips on either side and rechecks before submission', async t => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const [side, initial, final, allowed] of [
    ['yes', .00019, .00019, false],
    ['yes', .00020, .00020, true],
    ['no', .00020, .00020, true],
    ['no', .00020, .00019, false],
  ]) {
    const f = fixture({liveWick:true, entryScan:trialEntryScan, allowOrder:trialAllowsOrder,
      selectLateStage:()=>null});
    const ctx = f.ctx('USDCAD');
    ctx.s.marketCloseTs = now + 90_000;
    ctx.s.yesAsk = side === 'yes' ? .94 : .07;
    ctx.s.yesBid = side === 'yes' ? .93 : .06;
    const setCushion = cushion => {
      const price = 2000 + (side === 'yes' ? cushion : -cushion);
      f.proxy.history.USDCAD = Array.from({length: 1551}, (_, i) => ({
        sourceAt:now - (1550 - i) * 200, price,
      }));
      f.proxy.snapshot = () => ({status:'FRESH_PROXY', sourceAt:now, price});
    };
    setCushion(initial);
    const refresh = ctx.refreshQuote;
    ctx.refreshQuote = phase => {
      if (phase === 'FINAL') setCushion(final);
      return refresh();
    };
    await f.executor.tick(ctx);
    assert.equal(f.requests.length, Number(allowed), JSON.stringify(f.logs));
    if (!allowed) assert.ok(f.logs.some(event => event.reason === 'PILOT_WICK_CUSHION_TOO_SMALL'));
  }
});


test('November loss guards restore the longer BTC wick hold only outside two minutes', async t => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const [remaining, held, allowed] of [[121, 10, false], [121, 15, true], [120, 10, true]]) {
    const f = fixture({
      liveWick:true, entryScan:trialEntryScan, allowOrder:trialAllowsOrder, selectLateStage:()=>null,
      getReferenceQuote:()=>({source:'CF_BENCHMARKS',price:2055,sourceTs:now,receivedAt:now}),
      getReferenceHistory:()=>Array.from({length:401}, (_, i) => {
        const age = (400-i)*200;
        return {sourceTs:now-age,price:age<=held*1000?2055:2020};
      }),
    });
    const ctx = f.ctx('BTC');
    ctx.s.marketCloseTs = now + remaining*1000;
    f.api.getMarket = async ticker=>({ticker,strike_type:'greater_or_equal',floor_strike:2000});
    f.api.getMarketOrderbook = async()=>({orderbook_fp:{no_dollars:[['.095','10']],yes_dollars:[]}});
    await f.executor.tick(ctx);
    assert.equal(f.requests.length, Number(allowed), JSON.stringify(f.logs));
    if (!allowed) assert.ok(f.logs.some(e=>e.reason==='WICK_HOLD_UNCONFIRMED'));
  }
});

test('November loss guards require half a cent for the live Copper 90-cent entry', async t => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const [cushion, allowOrder, expected] of [
    [.003,trialAllowsOrder,0], [.005,trialAllowsOrder,1], [.006,trialAllowsOrder,1],
  ]) {
    const f=fixture({allowOrder,entryScan:allowOrder ? trialEntryScan : undefined});
    const ctx=f.ctx('COPPER');
    ctx.s.marketCloseTs=now+100000;
    const signal={ticker:ctx.s.ticker,at:now,side:'yes',target:2000,direction:'rising'};
    ctx.getFallingNinetySignal=()=>signal;
    f.proxy.snapshot=()=>({status:'FRESH_PROXY',estimatedCushion:cushion,
      movement:{15:{cushionChange:0},60:{cushionChange:0}}});
    await f.executor.tick(ctx);
    assert.equal(f.requests.length,expected,JSON.stringify(f.logs));
  }
});

test('AUD wick applies either approach trigger and sizes the qualified order with fees', async t => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const [cushion, widening, near, quote, expected] of [
    [.00014, .00002, false, .51, 1], [.000139, .00002, false, .51, 0],
    [.00020, .00001, false, .51, 0], [.00025, .00002, true, .51, 0],
    [.00025, .00002, false, .49, 0], [.00032, .00002, true, .40, 1],
  ]) {
    const f = fixture({liveWick:true, entryScan:trialEntryScan, allowOrder:trialAllowsOrder,
      selectLateStage:()=>null});
    const ctx = f.ctx('AUDUSD');
    ctx.s.marketCloseTs = now + 119000;
    ctx.s.yesAsk = .925;
    ctx.s.yesBid = .915;
    const market = {ticker:ctx.s.ticker, close_time:new Date(ctx.s.marketCloseTs).toISOString()};
    const runner = new LateMarketRunner({}, {shared:f.shared});
    const start = ctx.s.marketCloseTs - 300000;
    for (let at = start; at <= now; at += 5000)
      runner.observeAudBook('AUDUSD', market, {yes:{price:at === start ? quote : .925}, no:{price:.08}}, at);
    f.proxy.snapshot = asset => {
      const rows = Array.from({length:1551}, (_, i) => {
        const age = (1550 - i) * 200;
        const distance = near && age === 150000 ? .00009 : cushion - widening * Math.min(age / 60000, 1);
        return {sourceAt:now-age, price:2000+distance};
      });
      f.proxy.history[asset] = rows;
      return {status:'FRESH_PROXY', sourceAt:now, price:rows.at(-1).price};
    };
    await f.executor.tick(ctx);
    assert.equal(f.requests.length, expected, JSON.stringify(f.logs));
    if (expected) {
      const count = Number(f.requests[0].count);
      assert.ok(count > 0 && count * .925 + lateFee(count, .925) <= 50);
    }
  }
});

test('pilot ladder enters at 95 without a starter, adds at 98, and stops on cumulative cost', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const previous = process.env.PILOT_LADDER_LIVE_ENABLED;
  process.env.PILOT_LADDER_LIVE_ENABLED = 'true';
  t.after(() => {
    if (previous === undefined) delete process.env.PILOT_LADDER_LIVE_ENABLED;
    else process.env.PILOT_LADDER_LIVE_ENABLED = previous;
  });
  const f = fixture({allowOrder:trialAllowsOrder});
  const place = f.api.placeOrder;
  f.api.placeOrder = async body => {
    const response = await place(body);
    const count = Number(body.count);
    return {...response, average_fee_paid:String(lateFee(count, Number(body.price))/count)};
  };
  const ctx = f.ctx('WTI');
  const s = ctx.s;
  s.marketCloseTs = now + 110000;
  s.yesAsk = .95;
  s.yesBid = .94;
  f.proxy.snapshot = asset => {
    const rows = Array.from({length:1551},(_,i)=>({sourceAt:now-310000+i*200,price:2010}));
    f.proxy.history[asset] = rows;
    return {status:'FRESH_PROXY',sourceAt:now,price:2010,estimatedCushion:10,
      movement:{15:{cushionChange:0},60:{cushionChange:0}}};
  };
  const refresh = ctx.refreshQuote;
  ctx.refreshQuote = async () => {
    await refresh();
    s.lateBook.yesBid = s.yesBid;
    s.lateBook.noBid = 1-s.yesAsk;
  };
  await f.executor.tick(ctx);
  assert.equal(f.requests.length, 1, JSON.stringify(f.logs));
  const starterCost = s.activeTrade.originalCost;
  assert.ok(starterCost > 199 && starterCost <= 200);
  assert.equal(f.logs.find(row=>row.event==='ENTRY_CONFIRMED').stage, 'pilot_ladder_95');

  now += 55000;
  s.yesAsk = .98;
  s.yesBid = .97;
  await f.executor.tick(ctx);
  assert.equal(f.requests.length, 2, JSON.stringify(f.logs));
  assert.ok(s.activeTrade.originalCost > starterCost+49 && s.activeTrade.originalCost <= starterCost+50);
  const holding = s.activeTrade.count;
  s.yesBid = .47;
  await f.executor.tick(ctx);
  assert.equal(f.requests.length, 3, JSON.stringify(f.logs));
  assert.equal(f.requests[2].reduce_only, true);
  assert.equal(Number(f.requests[2].count), holding);
  assert.equal(s.activeTrade, null);
  assert.equal(f.saved().lateStages[s.ticker].closed, true);
  await f.executor.tick(ctx);
  assert.equal(f.requests.length, 3);
});

test('FX Rising-90 allows only the starter inside three minutes', t => {
  const previous = process.env.PILOT_LADDER_LIVE_ENABLED;
  process.env.PILOT_LADDER_LIVE_ENABLED = 'true';
  t.after(() => {
    if (previous === undefined) delete process.env.PILOT_LADDER_LIVE_ENABLED;
    else process.env.PILOT_LADDER_LIVE_ENABLED = previous;
  });
  for (const asset of ['EURUSD','USDJPY','AUDUSD']) {
    const order = {asset,kind:'entry',mode:'LATE_SETTLEMENT',sim:false,side:'yes',
      stageId:'pilot_ladder_90',entrySecondsRemaining:180,body:{price:.90}};
    assert.equal(trialEntryScan(asset, 180).falling, true);
    assert.equal(trialAllowsOrder(order), true);
    assert.equal(trialAllowsOrder({...order,entrySecondsRemaining:181}), false);
    for (const stageId of ['pilot_ladder_95','pilot_ladder_98'])
      assert.equal(trialAllowsOrder({...order,stageId,entrySecondsRemaining:50,body:{price:.99}}),false);
  }
});

test('live starters accept an ask already above 90 cents at their entry cutoffs', async () => {
  const {LiveLateMarketData} = await import('../../src/engine/liveLateMarketData.js');
  let now = Date.now();
  const data = new LiveLateMarketData({now:()=>now, proxy:{snapshot:()=>({status:'FRESH_PROXY'})}});
  for (const [asset, seconds] of Object.entries({EURUSD:180,USDJPY:180,AUDUSD:180,WTI:180,COPPER:135,USDCAD:120})) {
    const market = {ticker:LIVE_LATE_MARKETS[asset].series+'-TEST', floor_strike:1,
      close_time:new Date(now+(seconds+1)*1000).toISOString()};
    data.current[asset] = market;
    data.series[asset] = {fee_type:'quadratic',fee_multiplier:1};
    const book = {yes:{price:.94,size:100},no:{price:.07,size:100}};
    data.sampleFallingBook(asset,market,book,now);
    assert.equal(data.getFallingNinetySignal(asset),null);
    now += 1000;
    data.sampleFallingBook(asset,market,book,now);
    assert.equal(data.getFallingNinetySignal(asset)?.side,'yes');
    now += 5000;
    data.sampleFallingBook(asset,market,book,now);
    assert.equal(data.getFallingNinetySignal(asset)?.at,now);
  }
});

test('pilot ladder sizes the starter within its $100 budget near the payout ceiling', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const previous = process.env.PILOT_LADDER_LIVE_ENABLED;
  process.env.PILOT_LADDER_LIVE_ENABLED = 'true';
  t.after(() => {
    if (previous === undefined) delete process.env.PILOT_LADDER_LIVE_ENABLED;
    else process.env.PILOT_LADDER_LIVE_ENABLED = previous;
  });
  const f = fixture({allowOrder:trialAllowsOrder});
  const place = f.api.placeOrder;
  f.api.placeOrder = async body => ({...await place(body), average_fee_paid:'0'});
  const ctx = f.ctx('WTI');
  const s = ctx.s;
  s.marketCloseTs = now + 110000;
  s.yesAsk = .95;
  s.yesBid = .94;
  f.proxy.snapshot = asset => {
    const rows = Array.from({length:1551},(_,i)=>({sourceAt:now-310000+i*200,price:2010}));
    f.proxy.history[asset] = rows;
    return {status:'FRESH_PROXY',sourceAt:now,price:2010,estimatedCushion:10,
      movement:{15:{cushionChange:0},60:{cushionChange:0}}};
  };
  const refresh = ctx.refreshQuote;
  ctx.refreshQuote = async () => {
    await refresh();
    s.lateBook.yesBid = s.yesBid;
    s.lateBook.noBid = 1-s.yesAsk;
  };
  s.marketCloseTs = now + 55000;
  s.yesAsk = .999;
  s.yesBid = .998;
  const signal = {ticker:s.ticker, side:'yes', target:2000, direction:'rising', at:now};
  ctx.getFallingNinetySignal = () => signal;
  await f.executor.tick(ctx);
  assert.equal(f.requests.length, 1, JSON.stringify(f.logs));
  assert.equal(f.logs.find(row=>row.event==='ENTRY_CONFIRMED').stage, 'pilot_ladder_90');
  assert.ok(s.activeTrade.originalCost > 99 && s.activeTrade.originalCost <= 100);
});
