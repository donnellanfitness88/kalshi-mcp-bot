import { state } from './state.js';
import { scalpExecutor } from './scalpExecution.js';
import { LIVE_LATE_MARKETS, fourMarketsEnabled, isPilotWick, pilotWickEnabled,
  FALLING_NINETY_BUDGET, LIVE_LADDER_STARTER_BUDGET, risingNinetyWindow, NINETY_LOOKBACK_MS, fallingNinetyEnabled, PILOT_WICK_BUDGET, PILOT_WICK_CUTOFF_SECONDS } from './lateMarkets.js';
import { metalBook } from '../research/metalsObserver.js';
import { startLiveLateMarketData } from './liveLateMarketData.js';

const MAX_EXECUTABLE_BOOK_AGE_MS = 2000;
const BATCH_RETRY_DELAY_MS = 60000;
const batchBooksEnabled = () => process.env.LATE_MARKETS_BATCH_BOOKS_ENABLED !== 'false';

// Only the shared journaled executor can send orders.
export class LateMarketRunner {
  constructor(marketData,{shared=state,executor=scalpExecutor,now=Date.now,
    log=event=>console.log('[LATE_MARKETS] '+JSON.stringify(event))}={}) {
    Object.assign(this,{marketData,shared,executor,now,log});this.busy=false;
    this.nextBatchAttemptAt=0;
  }
  applyBook(s, book, started) {
    // Keep the original request timestamp and preserve absent sides.
    s.lateBook=book;
    s.yesAsk=book.yes?.price??null;s.yesBid=book.yesBid;
    s.yesAskSize=book.yes?.size??0;s.noAskSize=book.no?.size??0;
    s.lastQuoteMessageTs=started;
  }
  observeAudBook(asset, market, book, at) {
    if (asset !== 'AUDUSD' || !book) return;
    const start = Date.parse(market.close_time) - 300000;
    if (at < start || at >= start + 300000) return;
    const state = this.shared[asset];
    if (state.audQuoteWatch?.ticker !== market.ticker)
      state.audQuoteWatch = {ticker: market.ticker, last: start, strict: false};
    const watch = state.audQuoteWatch;
    if (at < watch.last) return;
    const asks = [book.yes?.price, book.no?.price];
    watch.strict ||= at - watch.last > 10000 || asks.some(price =>
      !Number.isFinite(price) || (price >= 0.40 - 1e-9 && price < 0.50 - 1e-9));
    watch.last = at;
  }
  observeExitQuote(asset, market, book, quoteAt) {
    const s = this.shared[asset];
    if (!s?.activeTrade || s.activeTrade.ticker !== market?.ticker || !book) return;
    try {
      this.executor.observeExitQuote?.({asset,s,market,book,quoteAt,proxy:this.marketData.proxy});
    } catch (error) {
      this.log({event:'PAPER_EXIT_OBSERVATION_ERROR',asset,ticker:market.ticker,message:error.message});
    }
  }
  entryScan(asset, market, at) {
    const remaining = Date.parse(market?.close_time) - at;
    if (process.env.SCALP_ENABLED !== 'true' || !fourMarketsEnabled() || !this.shared[asset]?.farmArmed ||
        this.shared.disabledAssets?.includes(asset) || !['open', 'active'].includes(market?.status) ||
        !(remaining > 0)) return { entry: false, falling: false, execute: false };
    const eligible = this.executor.entryScanFor?.(asset, market.ticker, remaining / 1000);
    const ninetyWindowMs = risingNinetyWindow(asset) * 1000;
    const falling = remaining <= ninetyWindowMs + NINETY_LOOKBACK_MS &&
      eligible?.falling !== false && Boolean(this.marketData.canSampleFalling?.(asset));
    const wickOrLadder = eligible ? eligible.wick || eligible.ladder :
      remaining < 180000 && (!isPilotWick(asset) || pilotWickEnabled());
    const watchAud = asset === 'AUDUSD' && remaining <= 300000;
    return { entry: wickOrLadder || falling || watchAud, falling, watchAud,
      execute: wickOrLadder || (falling && remaining <= ninetyWindowMs) };
  }
  async prefetchBooks(scanAt) {
    if(!batchBooksEnabled() || !fourMarketsEnabled() || process.env.SCALP_ENABLED!=='true' ||
        scanAt<this.nextBatchAttemptAt) return null;
    const tickers=Object.keys(LIVE_LATE_MARKETS).flatMap(asset=>{
      const market = this.marketData.current[asset];
      const holding = this.shared[asset]?.activeTrade;
      const watchExit = holding && market?.ticker === holding.ticker &&
        ['open', 'active'].includes(market.status) && Date.parse(market.close_time) > scanAt;
      return watchExit || this.entryScan(asset, market, scanAt).entry ? [market.ticker] : [];
    });
    if(tickers.length<2) return null;
    const path='/markets/orderbooks?'+new URLSearchParams(tickers.map(ticker=>['tickers',ticker]));
    const started=this.now(), signal=AbortSignal.timeout(MAX_EXECUTABLE_BOOK_AGE_MS), books=new Map();
    let outcome='ACCEPTED';
    try {
      const data=await this.marketData.read(path,{signal});
      if(!Array.isArray(data?.orderbooks)) throw new Error('Invalid batch order-book response');
      const expected=new Set(tickers);
      for(const row of data.orderbooks) {
        if(!expected.delete(row?.ticker)) throw new Error('Unexpected or duplicate batch ticker');
        const book=metalBook(row);
        if(book?.yes || book?.no) books.set(row.ticker,book);
      }
      const age=this.now()-started;
      if(age<0 || age>MAX_EXECUTABLE_BOOK_AGE_MS) throw new Error('Stale batch order-book response');
      if(!books.size) throw new Error('No usable batch order books');
      return {started,books};
    } catch(error) {
      outcome=signal.aborted?'DEADLINE_ABORTED':error.message;
      this.nextBatchAttemptAt=this.now()+BATCH_RETRY_DELAY_MS;
      books.clear();
      return null;
    } finally {
      this.log({event:'BATCH_BOOK_TIMING',outcome,requested:tickers.length,usable:books.size,
        requestMs:this.now()-started,limitMs:MAX_EXECUTABLE_BOOK_AGE_MS});
    }
  }
  async refreshInitialQuote(asset, batch) {
    const s=this.shared[asset], market=this.marketData.current[asset];
    const book=batch?.books.get(s.ticker), now=this.now(), age=now-batch?.started;
    if(book && age>=0 && age<=MAX_EXECUTABLE_BOOK_AGE_MS && market?.ticker===s.ticker &&
        ['open','active'].includes(market.status) && Date.parse(market.close_time)>now) {
      this.applyBook(s,book,batch.started);
      this.observeExitQuote(asset,market,book,batch.started);
      this.log({event:batch.single?'SCAN_BOOK_REUSED':'BATCH_BOOK_USED',asset,ticker:s.ticker,bookAgeMs:age});
      return;
    }
    await this.refreshQuote(asset,'INITIAL');
  }
  async refreshQuote(asset, phase) {
    const s=this.shared[asset], market=this.marketData.current[asset];
    s.lastQuoteMessageTs=0;
    if (!market || market.ticker!==s.ticker || !['open','active'].includes(market.status))
      throw new Error('Live market no longer current');
    const ticker=s.ticker, closeTime=Date.parse(market.close_time), started=this.now();
    let receivedAt=null, checkedAt=null, outcome='READ_ERROR', deadlineAborted=false;
    const signal=AbortSignal.timeout(MAX_EXECUTABLE_BOOK_AGE_MS);
    try {
      const data=await this.marketData.read('/markets/'+encodeURIComponent(ticker)+'/orderbook?depth=1',{signal});
      receivedAt=this.now();
      const book=metalBook(data);
      checkedAt=this.now();
      const elapsed=checkedAt-started;
      if(elapsed<0 || elapsed>MAX_EXECUTABLE_BOOK_AGE_MS) outcome='EXECUTABLE_BOOK_STALE_RESPONSE';
      else if(!book) outcome='EXECUTABLE_BOOK_INVALID_OR_CROSSED';
      else if(!book.yes && !book.no) outcome='EXECUTABLE_BOOK_EMPTY';
      else outcome='ACCEPTED';
      if(outcome!=='ACCEPTED') throw new Error(outcome);

      this.observeAudBook(asset,market,book,started);
      this.applyBook(s,book,started);
      this.observeExitQuote(asset,market,book,started);
      return {started,book};
    } catch(error) {
      if(!signal.aborted || outcome!=='READ_ERROR') throw error;
      deadlineAborted=true;
      outcome='EXECUTABLE_BOOK_STALE_RESPONSE';
      throw new Error(outcome,{cause:error});
    } finally {
      const completedAt=receivedAt??this.now();
      this.log({event:'EXECUTABLE_BOOK_TIMING',asset,ticker,outcome,phase,
        requestMs:completedAt-started,bookAgeMs:checkedAt===null?null:checkedAt-started,
        limitMs:MAX_EXECUTABLE_BOOK_AGE_MS,deadlineAborted,
        secondsRemainingAtStart:(closeTime-started)/1000,
        secondsRemainingAtCompletion:(closeTime-completedAt)/1000});
    }
  }
  async tick() {
    if(this.busy)return;this.busy=true;
    const scanAt=this.now();
    try {
      void this.marketData.refreshMarkets?.();
      const batch=await this.prefetchBooks(scanAt);
      for(const asset of Object.keys(LIVE_LATE_MARKETS)) {
        const market=this.marketData.current[asset], book=batch?.books.get(market?.ticker);
        if(book) this.observeAudBook(asset,market,book,batch.started);
        if(book && this.entryScan(asset,market,batch.started).falling)
          this.marketData.sampleFallingBook?.(asset,market,book,batch.started);
      }
      for(const asset of Object.keys(LIVE_LATE_MARKETS)) {
        const s=this.shared[asset];if(!s)continue;
        const market=this.marketData.current[asset];
        if(market) {
          s.ticker=market.ticker;s.marketCloseTs=Date.parse(market.close_time);
          const series=this.marketData.series[asset];
          s.lateFeeType=series?.fee_type;
          s.lateFeeMultiplier=series?.fee_multiplier==null?NaN:Number(series.fee_multiplier);
        } else s.lastQuoteMessageTs=0;
        try {
          const scan = this.entryScan(asset, market, this.now());
          // A restored position or unresolved order still needs the executor after entry closes.
          const needsExecution = scan.execute || s.activeTrade || this.executor.hasPendingOrder?.(asset);
          if (!needsExecution && !scan.entry) continue;
          if(market && s.marketCloseTs>this.now() && s.marketCloseTs-this.now()<180000)
            this.log({event:'MARKET_SCAN_TIMING',asset,ticker:s.ticker,queueWaitMs:this.now()-scanAt});
          let initial=batch;
          if (market && batch) this.observeExitQuote(asset,market,batch.books.get(market.ticker),batch.started);
          if ((scan.falling || scan.watchAud) && !batch?.books.has(market.ticker)) {
            try {
              const {started,book}=await this.refreshQuote(asset,'SCAN');
              if (scan.falling) this.marketData.sampleFallingBook(asset,market,book,started);
              initial={started,books:new Map([[market.ticker,book]]),single:true};
            } catch(error) { this.log({event:'SCAN_ERROR',asset,message:error.message}); }
          }
          if (!needsExecution) continue;
          await this.executor.tick({asset,s,balance:this.shared.balance,
            proxy:this.marketData.proxy,refreshQuote:phase=>this.refreshQuote(asset,phase),
            refreshInitialQuote:()=>this.refreshInitialQuote(asset,initial),
            getFallingNinetySignal:()=>this.marketData.getFallingNinetySignal?.(asset)});
        } catch(error) {this.log({event:'ERROR',asset,message:error.message});}
      }
    } finally {this.busy=false;}
  }
  start() {
    this.log({event:'STARTED',enabled:fourMarketsEnabled(),markets:LIVE_LATE_MARKETS,batchBooksEnabled:batchBooksEnabled(),
      capPerMarket:1082,totalCapIncludingBTC:5410,largeBTC:'OBSERVATION_ONLY',
      pilotWick:{enabled:fourMarketsEnabled() && pilotWickEnabled(),budgetPerMarket:PILOT_WICK_BUDGET,
        cutoffSeconds:PILOT_WICK_CUTOFF_SECONDS},
      fallingNinety:{trigger:'rising',enabled:fourMarketsEnabled() && fallingNinetyEnabled(),budgetPerMarket:process.env.PILOT_LADDER_LIVE_ENABLED !== 'false' ? LIVE_LADDER_STARTER_BUDGET : FALLING_NINETY_BUDGET},
      reference:'PYTH_SPOT_PROXY_NOT_SETTLEMENT',fixedMinimum:null,
      rapidDropFraction:.30,recoverySeconds:2});
    void this.tick();this.timer=setInterval(()=>void this.tick(),5000);this.timer.unref?.();return this;
  }
  stop(){clearInterval(this.timer);this.marketData.proxy?.stop?.();}
}
export const startLateMarketRunner=()=>new LateMarketRunner(startLiveLateMarketData()).start();
