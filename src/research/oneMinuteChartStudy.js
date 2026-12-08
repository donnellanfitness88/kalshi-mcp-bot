const MINUTE = 60_000;
const MAX_GAP = 2500;
const WINDOW = 180_000;
const directions = [
  { side: 'yes', sign: 1, wick: 'lowerWick', level: 'low', oppositeLevel: 'high' },
  { side: 'no', sign: -1, wick: 'upperWick', level: 'high', oppositeLevel: 'low' },
];

export class CompletedMinuteCandles {
  lastAt = -Infinity;
  closed = [];
  current = null;

  ingest(history, now) {
    for (const point of history ?? []) {
      const at = point.sourceAt ?? point.sourceTs;
      const price = point.price;
      if (!Number.isFinite(at) || at > now || at <= this.lastAt || !Number.isFinite(price) || price <= 0) continue;
      const start = Math.floor(at / MINUTE) * MINUTE;
      if (this.current?.start !== start) {
        if (this.current) {
          const candle = this.current;
          if (candle.contiguous && candle.start + MINUTE - this.lastAt <= MAX_GAP) {
            this.closed.push(candle);
            this.closed = this.closed.slice(-12);
          }
        }
        this.current = {start, open: price, high: price, low: price, close: price,
          contiguous: at - start <= MAX_GAP};
      } else {
        this.current.high = Math.max(this.current.high, price);
        this.current.low = Math.min(this.current.low, price);
        this.current.close = price;
        this.current.contiguous &&= at - this.lastAt <= MAX_GAP;
      }
      this.lastAt = at;
    }
  }
}

export function readOneMinuteChart(closed, strike) {
  if (closed.length < 3 || !Number.isFinite(strike) || strike <= 0) return [];
  const bars = closed.slice(-6).map(bar => ({
    ...bar, range: bar.high - bar.low,
    lowerWick: Math.min(bar.open, bar.close) - bar.low,
    upperWick: bar.high - Math.max(bar.open, bar.close),
  }));
  const last = bars.at(-1);
  const prior = bars.at(-2);
  const first = bars.at(-3);
  const isAdjacent = (bar, i, all) => !i || bar.start === all[i - 1].start + MINUTE;
  if (!bars.slice(-3).every(isAdjacent)) return [];
  const ranges = bars.slice(-3).map(bar => bar.range).sort((a,b) => a-b);
  const typicalRange = ranges[1];
  if (!(typicalRange > 0)) return [];

  const evidence = [];
  for (const {side, sign, wick, level, oppositeLevel} of directions) {
    const directional = change => sign * change > 0;
    const meaningfulWick = bar => bar[wick] >= Math.max(.30 * bar.range, .20 * typicalRange);
    const add = (pattern, invalidateAt, details = {}) => evidence.push({
      pattern, side, invalidateAt, confirmedAt: last.start + MINUTE, ...details,
    });

    if (meaningfulWick(first) && meaningfulWick(prior) &&
        Math.abs(first[level] - prior[level]) <= .50 * typicalRange &&
        directional(last.close - prior.close) && directional(last.close - last.open)) {
      add('wick_cluster_with_follow_through', prior[level], {wickCount: 2});
    }
    if (directional(first.close - first.open) && directional(prior.open - prior.close) &&
        meaningfulWick(prior) && directional(last.close - last.open) &&
        directional(last.close - first.close) && directional(prior[level] - first[level])) {
      add('three_candle_wick_retest', prior[level]);
    }
    const stairs = bars.slice(0, -1);
    if (stairs.length >= 4 && bars.every(isAdjacent) &&
        stairs.every((bar, i) => !i || !directional(bar.high - stairs[i - 1].high) &&
          !directional(bar.low - stairs[i - 1].low)) &&
        directional(stairs[0].close - prior.close) &&
        directional(last.close - prior[oppositeLevel]) && directional(last.close - last.open)) {
      add('staircase_break', prior[oppositeLevel]);
    }
    if (!directional(prior.close - strike) && directional(last.close - strike) &&
        directional(last.close - last.open)) {
      add(side === 'yes' ? 'strike_reclaim' : 'strike_loss', strike);
    }
  }
  return evidence;
}

const scalpNetPerContract = .03;
const scalpMaxHoldMs = 120_000;
const scalpCloseBufferMs = 15_000;
const scalpBudgets = ['oneDollar', 'tenDollar'];

function sampleChartScalp(study, book, candles, at, close, feeMultiplier) {
  const signal = study.signal;
  if (!signal || at <= signal.at || !Number.isFinite(feeMultiplier) || feeMultiplier < 0) return;
  const bid = book[signal.side + 'Bid'];
  // The opposite ask is derived from this bid and carries its displayed depth.
  const bidSize = book[signal.side === 'yes' ? 'no' : 'yes']?.size;
  const available = Math.floor(bidSize);
  if (!(bid > 0 && bid < 1 && Number.isFinite(available) && available >= 1)) return;

  const livePrice = candles?.current?.close;
  const active = signal.read.patterns.filter(pattern => pattern.side === signal.side &&
    signal.read.activePatterns.includes(pattern.pattern));
  const freshReference = Number.isFinite(livePrice) && Number.isFinite(candles.lastAt) &&
    candles.lastAt <= at && at - candles.lastAt <= 2000;
  const invalidated = freshReference && active.length > 0 && active.every(pattern =>
    signal.side === 'yes' ? livePrice <= pattern.invalidateAt : livePrice >= pattern.invalidateAt);
  const timedExit = close - at <= scalpCloseBufferMs ? 'CLOSE_APPROACHING' :
    at - signal.at >= scalpMaxHoldMs ? 'MAX_HOLD' : null;

  study.scalps ??= {};
  for (const budget of scalpBudgets) {
    const entry = signal[budget];
    if (!entry) continue;
    const results = study.scalps[budget] ??= {samples: 0};
    results.samples++;
    const count = Math.min(entry.count, available);
    const fee = Math.ceil(7 * feeMultiplier * count * bid * (1 - bid) - 1e-9) / 100;
    const proceeds = count * bid - fee;
    const realizedOnSale = proceeds - entry.estimatedCost * count / entry.count;
    const targetHit = realizedOnSale + 1e-9 >= count * scalpNetPerContract;
    const quote = {at, bid, bidSize, count, fee, proceeds, realizedOnSale,
      holdSeconds: (at - signal.at) / 1000, secondsRemaining: (close - at) / 1000};
    if (targetHit) results.profitTarget ??= {...quote, reason:'NET_PROFIT_TARGET'};
    const reason = targetHit ? 'NET_PROFIT_TARGET' : invalidated ? 'CHART_INVALIDATED' : timedExit;
    if (reason) results.chartManaged ??= {...quote, reason};
  }
}

export function observeChartReading({row, book, candles, at, estimate}) {
  const close = Date.parse(row.closeTime);
  if (!(at < close && at >= close - WINDOW)) return;
  const study = row.chartReading ??= {samples: 0};
  study.samples++;
  if (!book || row.feeType !== 'quadratic') {
    study.lastDecision = 'BOOK_OR_FEES_UNAVAILABLE';
    return;
  }
  sampleChartScalp(study, book, candles, at, close, row.feeMultiplier);
  const plan = (side, budget) =>
    estimate({book, side, feeMultiplier: row.feeMultiplier, stage: {minPrice: .001, budget}});
  if (study.signal && !study.nextQuote && at > study.signal.at && at - study.signal.at <= 8500) {
    study.nextQuote = {at, oneDollar: plan(study.signal.side, 1), tenDollar: plan(study.signal.side, 10)};
  }
  const lastBar = candles?.closed.at(-1);
  if (!lastBar || candles.closed.length < 3 || at - candles.lastAt > 2000 ||
      at - lastBar.start - MINUTE >= MINUTE) {
    study.lastDecision = 'CANDLES_OR_REFERENCE_UNAVAILABLE';
    return;
  }
  if (!(row.target > 0)) {
    study.lastDecision = 'STRIKE_UNAVAILABLE';
    return;
  }
  const patterns = readOneMinuteChart(candles.closed, row.target);
  const price = candles.current?.close ?? lastBar.close;
  const active = patterns.filter(p => p.side === 'yes' ? price > p.invalidateAt : price < p.invalidateAt);
  const recent = candles.closed.slice(-3);
  study.lastRead = {at, price, close: lastBar.close, strike: row.target,
    signedStrikeDistance: price - row.target, recentCloses: recent.map(bar => bar.close),
    secondsRemaining: (close - at) / 1000, patterns, activePatterns: active.map(p => p.pattern)};
  const sides = [...new Set(active.map(p => p.side))];
  if (sides.length !== 1) {
    study.lastDecision = sides.length ? 'CONFLICTING_PATTERNS' : 'NO_CONFIRMED_PATTERN';
    return;
  }
  const side = sides[0];
  const oneDollar = plan(side, 1);
  if (!oneDollar) {
    study.lastDecision = 'NO_AFFORDABLE_DISPLAYED_SIZE';
    return;
  }
  study.lastDecision = side === 'yes' ? 'PAPER_YES' : 'PAPER_NO';
  study.signal ??= {at, side, oneDollar, tenDollar: plan(side, 10), read: study.lastRead};
}

export function chartReadingSettlement(row) {
  const study = row.chartReading;
  if (!study) return null;
  const outcome = plan => plan && {...plan, pnl: (plan.side === row.result ? plan.count : 0) - plan.estimatedCost};
  const score = entry => entry && {...entry, oneDollar: outcome(entry.oneDollar), tenDollar: outcome(entry.tenDollar)};
  const scalpComparison = Object.fromEntries(scalpBudgets.flatMap(budget => {
    const entry = study.signal?.[budget];
    if (!entry) return [];
    const samples = study.scalps?.[budget];
    const holdPnl = outcome(entry).pnl;
    const scenarios = Object.fromEntries(['profitTarget', 'chartManaged'].map(name => {
      const sale = samples?.[name];
      if (!sale) return [name, {sale: null, pnl: holdPnl, deltaFromHold: 0}];
      const payoutOnSold = entry.side === row.result ? sale.count : 0;
      const deltaFromHold = sale.proceeds - payoutOnSold;
      return [name, {sale, remainingAtSettlement: entry.count - sale.count,
        pnl: holdPnl + deltaFromHold, deltaFromHold}];
    }));
    return [[budget, {holdPnl, executableQuoteSamples: samples?.samples ?? 0, ...scenarios}]];
  }));
  return {event: 'PAPER_CHART_SETTLED', asset: row.asset, ticker: row.ticker, result: row.result,
    samples: study.samples, lastDecision: study.lastDecision, lastRead: study.lastRead,
    signal: score(study.signal), nextQuote: score(study.nextQuote), scalpComparison};
}
