import WebSocket from 'ws';

// Streaming prices are research inputs. Kalshi results are read separately.
export const PROXY_FEEDS = {GOLD:{id:346,symbol:'Metal.XAU/USD',quoteUnit:'USD',pipSize:null},
  SILVER:{id:345,symbol:'Metal.XAG/USD',quoteUnit:'USD',pipSize:null},
  EURUSD:{id:327,symbol:'FX.EUR/USD',quoteUnit:'USD per EUR',pipSize:.0001},
  USDJPY:{id:340,symbol:'FX.USD/JPY',quoteUnit:'JPY per USD',pipSize:.01},
  WTI:{id:3063,symbol:'Commodities.Index.PYTHOIL/USD',quoteUnit:'USD per barrel',pipSize:null},
  COPPER:{id:3266,symbol:'Commodities.Index.COPPER/USD',quoteUnit:'USD per pound',pipSize:null},
  USDCAD:{id:338,symbol:'FX.USD/CAD',quoteUnit:'CAD per USD',pipSize:.0001}};
const FX_PAPER_FEEDS = {
  GBPUSD:{id:333,symbol:'FX.GBP/USD',quoteUnit:'USD per GBP',pipSize:.0001},
  AUDUSD:{id:315,symbol:'FX.AUD/USD',quoteUnit:'USD per AUD',pipSize:.0001},
};
const FX_PAPER_SUBSCRIPTIONS = [
  {id:6,assets:['GBPUSD']},
  {id:7,assets:['AUDUSD']},
];
const EXTRA_PAPER_FEEDS = {
  BRENT:{id:3446,symbol:'Commodities.Index.BRENT/USD',quoteUnit:'USD per barrel',pipSize:null},
  USDMXN:{id:341,symbol:'FX.USD/MXN',quoteUnit:'MXN per USD',pipSize:.0001},
  PLATINUM:{id:1781,symbol:'Metal.XPT/USD',quoteUnit:'USD per troy ounce',pipSize:null},
};
const EXTRA_PAPER_SUBSCRIPTIONS = [
  {id:8,assets:['BRENT']},
  {id:9,assets:['USDMXN']},
  {id:10,assets:['PLATINUM']},
];
const SUBSCRIPTIONS = [
  {id:1,assets:['GOLD','SILVER']},
  {id:2,assets:['EURUSD','USDJPY']},
  {id:3,assets:['WTI']},
  {id:4,assets:['COPPER']},
  {id:5,assets:['USDCAD']}
];
const PAPER_FEEDS = new Set(['WTI','COPPER','USDCAD',...Object.keys(EXTRA_PAPER_FEEDS)]);
const URLS = [0,1,2].map(i=>`wss://pyth-lazer-${i}.dourolabs.app/v1/stream`);
const HISTORY_RETENTION_MS = 310000;
const MAX_HISTORY_POINTS = 4000;
const FULL_WINDOW_ASSETS = ['GOLD', 'USDCAD', 'GBPUSD', 'USDJPY', 'EURUSD', 'SILVER', 'WTI', 'COPPER'];
const FULL_WINDOW_HISTORY = {retentionMs: 920000, maxPoints: 5000};
const numeric = v => (typeof v==='number' || typeof v==='string' && v.trim()!=='') ? Number(v) : NaN;

export class MetalsProxy {
  constructor({now=Date.now,log=()=>{},Socket=WebSocket,fxPaper=false,extraPaper=false}={}) {
    this.feeds={...PROXY_FEEDS,...(fxPaper?FX_PAPER_FEEDS:{}),...(extraPaper?EXTRA_PAPER_FEEDS:{})};
    this.subscriptions=[...SUBSCRIPTIONS,...(fxPaper?FX_PAPER_SUBSCRIPTIONS:[]),
      ...(extraPaper?EXTRA_PAPER_SUBSCRIPTIONS:[])];
    Object.assign(this,{now,log,Socket}); this.history=Object.fromEntries(Object.keys(this.feeds).map(a=>[a,[]])); this.sockets=[];this.timers=new Set();
    this.feedDiagnostics=new Map();
  }
  ingest(message) {
    if(message?.type!=='streamUpdated' || !Array.isArray(message.parsed?.priceFeeds))return;
    const subscription=this.subscriptions.find(s=>s.id===message.subscriptionId);
    if(!subscription)return;
    for(const row of message.parsed.priceFeeds) {
      const asset=subscription.assets.find(a=>this.feeds[a].id===row.priceFeedId);
      if(!asset)continue;
      const exponent=numeric(row.exponent), mantissa=numeric(row.price), sourceAt=numeric(row.feedUpdateTimestamp)/1000;
      const price=mantissa/10**(-exponent), at=this.now(), age=at-sourceAt;
      const history=this.history[asset], last=history.at(-1);
      const invalid=!Number.isInteger(exponent)||exponent < -18||exponent>0||!Number.isSafeInteger(mantissa)||
        !Number.isFinite(price)||price<=0||!Number.isFinite(sourceAt);
      const rejection=invalid?'invalid':age<0?'future':age>2000?'stale':
        row.marketSession!=='regular'?'non_regular_session':
        last && sourceAt<=last.sourceAt?'duplicate_or_out_of_order':null;
      if(PAPER_FEEDS.has(asset)) {
        const streamAt=numeric(message.parsed.timestampUs)/1000;
        let diagnostics=this.feedDiagnostics.get(asset);
        if(!diagnostics) {
          diagnostics={rejected:{}};
          this.feedDiagnostics.set(asset,diagnostics);
        }
        const timing={
          streamAt:Number.isFinite(streamAt)?streamAt:null,
          feedAt:Number.isFinite(sourceAt)?sourceAt:null,receivedAt:at,
          streamAgeMs:Number.isFinite(streamAt)?at-streamAt:null,
          feedAgeAtReceiptMs:Number.isFinite(age)?age:null,
          streamMinusFeedMs:Number.isFinite(streamAt)&&Number.isFinite(sourceAt)?streamAt-sourceAt:null
        };
        diagnostics.lastFrame={...timing,rejection};
        if(rejection) {
          diagnostics.rejected[rejection]=(diagnostics.rejected[rejection]??0)+1;
          if(rejection!=='duplicate_or_out_of_order') diagnostics.lastRejected=diagnostics.lastFrame;
        } else diagnostics.lastAccepted=timing;
      }
      const fx = asset === 'EURUSD' || asset === 'USDJPY';
      // Redundant streams can deliver a genuine intermediate tick after a newer quote.
      // Only repair bracketed history. The newest quote must still pass live freshness.
      let insertAfter = -1;
      if (fx && !invalid && row.marketSession === 'regular' && age >= 0 && age <= 30000 &&
          last && sourceAt < last.sourceAt && sourceAt > history[0].sourceAt) {
        insertAfter = history.findLastIndex(p => p.sourceAt <= sourceAt);
        if (history[insertAfter].sourceAt === sourceAt) continue;
      }
      if(rejection && insertAfter < 0)continue;
      const confidence=numeric(row.confidence)/10**(-exponent);
      const point={sourceAt,receivedAt:at,price,confidence:Number.isFinite(confidence)&&confidence>=0?confidence:null};
      if (!last && (Object.hasOwn(FX_PAPER_FEEDS,asset) || Object.hasOwn(EXTRA_PAPER_FEEDS,asset)))
        this.log({event:'FX_PAPER_FEED_READY',asset,sourceAt,ageMs:age});
      // Preserve every distinct source update. One-second bucketing discarded
      // points required by the shrinking guard's 500ms checkpoint tolerance.
      if (insertAfter >= 0) {
        const gapMs = history[insertAfter+1].sourceAt - history[insertAfter].sourceAt;
        history.splice(insertAfter+1, 0, point);
        if (history.length > FULL_WINDOW_HISTORY.maxPoints) history.shift();
        if (gapMs > 2500) this.log({event:'FX_FEED_GAP_BACKFILL',asset,sourceAt,gapMs});
        continue;
      }
      if (fx && last && sourceAt-last.sourceAt > 2500)
        this.log({event:'FX_FEED_GAP',asset,sourceAt,gapMs:sourceAt-last.sourceAt});
      history.push(point);
      const fullWindow = FULL_WINDOW_ASSETS.includes(asset);
      const retentionMs = fullWindow ? FULL_WINDOW_HISTORY.retentionMs : HISTORY_RETENTION_MS;
      const maxPoints = fullWindow ? FULL_WINDOW_HISTORY.maxPoints : MAX_HISTORY_POINTS;
      this.history[asset]=history.filter(p=>sourceAt-p.sourceAt<=retentionMs).slice(-maxPoints);
    }
  }
  getDiagnostics(asset) {
    const rows=this.history[asset]??[], diagnostics=this.feedDiagnostics.get(asset);
    return {historyPoints:rows.length,firstHistorySourceTs:rows[0]?.sourceAt??null,
      lastHistorySourceTs:rows.at(-1)?.sourceAt??null,
      lastFrame:diagnostics?.lastFrame??null,lastAccepted:diagnostics?.lastAccepted??null,
      lastRejected:diagnostics?.lastRejected??null,rejected:{...diagnostics?.rejected}};
  }
  snapshot(asset,target,side) {
    const history=this.history[asset]??[],last=history.at(-1), at=this.now();
    const meta={source:this.feeds[asset]?.symbol??null,referenceType:PAPER_FEEDS.has(asset)?'PYTH_REFERENCE_FEED':'SPOT_PROXY_NOT_SETTLEMENT',
      quoteUnit:this.feeds[asset]?.quoteUnit??null,pipSize:this.feeds[asset]?.pipSize??null,
      officialReferencePrice:null,proxyIndexDifference:null};
    if(!last || at-last.sourceAt<0 || at-last.sourceAt>2000)return {...meta,status:'UNAVAILABLE_OR_STALE',price:null,estimatedCushion:null};
    const t=numeric(target),direction=side==='yes'?1:side==='no'?-1:null;
    const movement={};
    for(const seconds of [15,30,60]) {
      const cutoff=last.sourceAt-seconds*1000;
      const first=history.findLast(p=>p.sourceAt<=cutoff);
      const points=first?history.filter(p=>p.sourceAt>=first.sourceAt):[];
      const continuous=first && cutoff-first.sourceAt<=1500 && points.every((p,i)=>!i||p.sourceAt-points[i-1].sourceAt<=2500);
      let peakCushion = -Infinity, minimumCushion = Infinity, adverseMove = 0;
      if (continuous && (asset === 'USDJPY' || asset === 'EURUSD') && direction !== null && seconds !== 30) {
        for (const point of points) {
          const cushion = direction * (point.price - t);
          peakCushion = Math.max(peakCushion, cushion);
          minimumCushion = Math.min(minimumCushion, cushion);
          adverseMove = Math.max(adverseMove, peakCushion - cushion);
        }
      }
      movement[seconds]=continuous?{elapsedSeconds:(last.sourceAt-first.sourceAt)/1000,
        priceChange:last.price-first.price,range:Math.max(...points.map(p=>p.price))-Math.min(...points.map(p=>p.price)),
        cushionChange:direction===null?null:direction*(last.price-first.price),
        ...(Number.isFinite(minimumCushion) ? {minimumCushion, adverseMove} : {})}:null;
    }
    const estimatedCushion=direction!==null && Number.isFinite(t)&&t>0?direction*(last.price-t):null;
    return {...meta,status:'FRESH_PROXY',price:last.price,sourceAt:last.sourceAt,ageMs:at-last.sourceAt,
      confidence:last.confidence,estimatedCushion,
      estimatedCushionPips:estimatedCushion!==null&&meta.pipSize?estimatedCushion/meta.pipSize:null,movement};
  }
  start(key) {
    if(!key){this.log({event:'PROXY_DISABLED',reason:'PYTH_PRO_API_KEY_NOT_SET'});return this;}
    this.stopped=false;
    this.log({event:'PROXY_STARTED',feeds:this.feeds,referenceType:'SPOT_PROXY_NOT_SETTLEMENT',
      historyPolicy:'ALL_DISTINCT_SOURCE_UPDATES',historyRetentionMs:HISTORY_RETENTION_MS,maxHistoryPoints:MAX_HISTORY_POINTS,fullWindowHistory:FULL_WINDOW_HISTORY,fullWindowAssets:FULL_WINDOW_ASSETS});
    URLS.forEach((url,index)=>this.connect(url,index,key));return this;
  }
  connect(url,index,key) {
    if(this.stopped)return;
    let ws;
    try { ws=new this.Socket(url,{headers:{Authorization:`Bearer ${key}`},handshakeTimeout:10000,maxPayload:1048576}); }
    catch {this.log({event:'PROXY_CONNECTION_ERROR',endpoint:index});return;}
    this.sockets[index]=ws;
    let alive=true, denied=false;
    const heartbeat=setInterval(()=>{if(!alive){ws.terminate();return;}alive=false;if(ws.readyState===1)ws.ping();},15000);
    heartbeat.unref?.();
    ws.on('pong',()=>{alive=true;});
    ws.on('open',()=>{
      if(this.stopped){ws.close();return;}
      // Isolate each new feed so an entitlement error leaves other subscriptions running.
      for(const {id,assets} of this.subscriptions) {
        ws.send(JSON.stringify({type:'subscribe',subscriptionId:id,priceFeedIds:assets.map(a=>this.feeds[a].id),
          properties:['price','exponent','confidence','feedUpdateTimestamp','marketSession'],
          formats:[],channel:'fixed_rate@200ms',ignoreInvalidFeeds:true}));
      }
    });
    ws.on('message',data=>{
      try {const message=JSON.parse(data.toString());
        if (message.type === 'subscriptionError' || message.type === 'error') {
          const reason = typeof message.message === 'string'
            ? message.message.replaceAll(key, '[redacted]').slice(0, 300)
            : undefined;
          if (message.type === 'error') {
            this.log({event:'PROXY_PROVIDER_ERROR',endpoint:index,reason});
            return;
          }
          const subscription=this.subscriptions.find(s=>s.id===message.subscriptionId);
          this.log({event:'PROXY_SUBSCRIPTION_ERROR',endpoint:index,
            subscriptionId:subscription?.id,assets:subscription?.assets,reason});
          if (subscription && subscription.id !== 1) return;
          denied=true;ws.close();
        } else this.ingest(message);
      } catch {} // Do not print payloads or credentials.
    });
    ws.on('unexpected-response',(_req,res)=>{
      denied=[401,403].includes(res.statusCode);
      this.log({event:'PROXY_HANDSHAKE_ERROR',endpoint:index,httpStatus:res.statusCode});
      res.resume();ws.terminate();
    });
    ws.on('error',()=>{});
    ws.on('close',()=>{
      clearInterval(heartbeat);
      if(!this.stopped&&!denied){const timer=setTimeout(()=>{this.timers.delete(timer);this.connect(url,index,key);},10000);
        timer.unref?.();this.timers.add(timer);}
    });
  }
  stop(){this.stopped=true;for(const timer of this.timers)clearTimeout(timer);this.timers.clear();for(const ws of this.sockets)ws?.terminate();}
}
