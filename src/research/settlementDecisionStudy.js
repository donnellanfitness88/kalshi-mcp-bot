// Paper decisions for binary settlements. Training uses only resolved market windows.
const SIDES = ['yes', 'no'];
const MIN_WINDOWS = 20;
const MIN_EDGE = .01;
const opposite = side => side === 'yes' ? 'no' : 'yes';

function referenceFeatures({ row, book, proxy, at, secondsRemaining, history }) {
  const range = proxy.movement?.[60]?.range;
  const move15 = proxy.movement?.[15]?.priceChange;
  if (!(range > 0) || !Number.isFinite(move15)) return null;
  const signedDistance = proxy.price - row.target;
  if (!signedDistance) return null;
  const referenceSide = signedDistance > 0 ? 'yes' : 'no';
  const direction = referenceSide === 'yes' ? 1 : -1;
  const normalizedDistance = Math.abs(signedDistance) / range;
  const band = range / 4;
  let crossings = 0;
  let nearStrikeMs = 0;
  let heldMs = 0;
  let lastCrossAt = null;
  let near = Math.abs(signedDistance) <= band;
  let held = true;
  let previousAt = proxy.sourceAt;
  let previousSign = direction;
  for (let i = (history?.length ?? 0) - 1; i >= 0; i--) {
    const point = history[i];
    if (point.sourceAt >= previousAt) continue;
    const gap = previousAt - point.sourceAt;
    if (proxy.sourceAt - point.sourceAt > 60_000 || gap > 2500 ||
        !Number.isFinite(point.price)) break;
    const distance = point.price - row.target;
    const sign = Math.sign(distance);
    if (sign && sign !== previousSign) {
      crossings++;
      lastCrossAt ??= previousAt;
      previousSign = sign;
    }
    held &&= sign === direction;
    near &&= Math.abs(distance) <= band;
    if (held) heldMs += gap;
    if (near) nearStrikeMs += gap;
    previousAt = point.sourceAt;
  }
  const signedMove15 = direction * move15;
  const regime = crossings ? 'recent-crossing' : signedMove15 < -range / 10 ? 'fading' : 'steady';
  const distanceBand = normalizedDistance < .25 ? 'near' : normalizedDistance < 1 ? 'within-range' : 'outside-range';
  const timeBand = secondsRemaining <= 30 ? 'last-30' : secondsRemaining <= 90 ? '31-90' : '91-180';
  const oldBook = row.decisionStudy?.books?.find(b => at - b.at <= 15_000);
  return {
    key: [row.asset, timeBand, distanceBand, regime].join('/'),
    referenceSide, secondsRemaining, normalizedDistance, signedDistance, signedMove15, range60: range,
    crossings, lastCrossAt, secondsHeldOnSide: heldMs / 1000, secondsNearStrike: nearStrikeMs / 1000,
    yesBidChange: Number.isFinite(oldBook?.yesBid) && Number.isFinite(book.yesBid)
      ? book.yesBid - oldBook.yesBid : null,
    noBidChange: Number.isFinite(oldBook?.noBid) && Number.isFinite(book.noBid)
      ? book.noBid - oldBook.noBid : null,
    yesAskSizeChange: oldBook?.yesSize > 0 && book.yes?.size > 0 ? book.yes.size - oldBook.yesSize : null,
    noAskSizeChange: oldBook?.noSize > 0 && book.no?.size > 0 ? book.no.size - oldBook.noSize : null,
    timeBand,
  };
}

// One-sided Wilson bound keeps small apparent edges from driving paper entries.
function lowerBound(wins, count) {
  if (!count) return null;
  const z = 1.282;
  const rate = wins / count;
  const adjustment = z * z / count;
  return (rate + adjustment / 2 -
    z * Math.sqrt(rate * (1 - rate) / count + adjustment / (4 * count))) / (1 + adjustment);
}

export function observeSettlementDecision({ row, book, proxy, history, at, training, estimate, unavailableReason }) {
  const secondsRemaining = (Date.parse(row.closeTime) - at) / 1000;
  if (!(secondsRemaining > 0 && secondsRemaining <= 180)) return;

  const study = row.decisionStudy ??= {
    samples: 0, reasons: {}, trainingSamples: {}, forecasts: {}, books: [],
  };
  const record = reason => {
    study.reasons[reason] = (study.reasons[reason] ?? 0) + 1;
    study.lastReason = reason;
  };
  study.samples++;
  if (unavailableReason) return record(unavailableReason);
  if (!book) return record('BOOK_UNAVAILABLE');

  const estimateSide = (side, budget) =>
    estimate({book, side, feeMultiplier: row.feeMultiplier, stage: {minPrice: .001, budget}});
  const twoSided = Number.isFinite(book.yesBid) && Number.isFinite(book.noBid);
  if (study.signal && !study.delayed && at > study.signal.at && at - study.signal.at <= 8500) {
    study.delayed = {
      at, paper: estimateSide(study.signal.side, 1), largerPaper: estimateSide(study.signal.side, 10),
    };
  }
  if (row.feeType === 'quadratic' && !study.favoriteBenchmark) {
    for (const side of SIDES) {
      const ask = book[side]?.price;
      if (!(ask >= .89 - 1e-9 && ask <= .91 + 1e-9)) continue;
      const plan = estimateSide(side, 300);
      if (plan?.estimatedCost >= 275) {
        study.favoriteBenchmark = { at, secondsRemaining, ...plan };
        break;
      }
    }
  }
  const previousBooks = study.books.filter(b => at - b.at <= 15_000);
  study.books = previousBooks;
  const fresh = proxy?.status === 'FRESH_PROXY' && Number.isFinite(proxy.price) &&
    at >= proxy.sourceAt && at - proxy.sourceAt <= 2000 && row.target > 0;
  const features = fresh && referenceFeatures({row, book, proxy, history, at, secondsRemaining});
  study.books.push({at, yesBid: book.yesBid, noBid: book.noBid, yesSize: book.yes?.size, noSize: book.no?.size});
  if (!twoSided) return record('TWO_SIDED_BOOK_UNAVAILABLE');
  if (!fresh) return record('REFERENCE_UNAVAILABLE_OR_STALE');
  if (!features) return record('REFERENCE_FEATURES_UNAVAILABLE');

  // One observation of each comparable regime per market window, including passes.
  study.trainingSamples[features.key] ??= features.referenceSide;
  const bucket = training?.[features.key] ?? {wins: 0, count: 0};
  const pReference = (bucket.wins + 1) / (bucket.count + 2);
  const yesProbability = features.referenceSide === 'yes' ? pReference : 1 - pReference;
  const marketYesMid = (book.yesBid + 1 - book.noBid) / 2;
  study.forecasts[features.timeBand] ??= {
    at, marketYesMid, yesProbability: bucket.count >= MIN_WINDOWS ? yesProbability : null,
    comparableWindows: bucket.count, features,
  };

  if (row.feeType !== 'quadratic') return record('FEE_MODEL_UNSUPPORTED');
  if (bucket.count < MIN_WINDOWS) return record('TOO_FEW_COMPARABLE_WINDOWS');
  if (study.signal) return record('PAPER_SIGNAL_ALREADY_RECORDED');

  const candidates = SIDES.flatMap(side => {
    const paper = estimateSide(side, 1);
    if (!paper) return [];
    const wins = side === features.referenceSide ? bucket.wins : bucket.count - bucket.wins;
    const probability = side === 'yes' ? yesProbability : 1 - yesProbability;
    const lowerProbability = lowerBound(wins, bucket.count);
    const breakEven = paper.estimatedCost / paper.count;
    return [{side, probability, lowerProbability, breakEven,
      edge: probability - breakEven, conservativeEdge: lowerProbability - breakEven, paper}];
  }).sort((a,b) => b.conservativeEdge - a.conservativeEdge);
  const best = candidates[0];
  study.lastComparison = {at, features, comparableWindows: bucket.count, candidates};
  if (!best) return record('INSUFFICIENT_DISPLAYED_SIZE');
  if (best.conservativeEdge < MIN_EDGE) return record('INSUFFICIENT_EDGE');
  study.signal = {at, ...best, features, comparableWindows: bucket.count, largerPaper: estimateSide(best.side, 10)};
  record(best.side === 'yes' ? 'PAPER_YES' : 'PAPER_NO');
}

export function settleSettlementDecision(next, row) {
  const study = row.decisionStudy;
  if (!study || !SIDES.includes(row.result)) return null;
  const training = next.settlementDecisionTraining ??= {};
  for (const [key, side] of Object.entries(study.trainingSamples)) {
    const bucket = training[key] ??= {wins: 0, count: 0};
    bucket.count++;
    bucket.wins += Number(side === row.result);
  }
  const yesWon = Number(row.result === 'yes');
  const forecasts = Object.fromEntries(Object.entries(study.forecasts).map(([timeBand, forecast]) => [
    timeBand, {...forecast, marketBrier: (forecast.marketYesMid - yesWon) ** 2,
      modelBrier: forecast.yesProbability === null ? null : (forecast.yesProbability - yesWon) ** 2},
  ]));
  const outcome = plan => plan ? {...plan, pnl: (plan.side === row.result ? plan.count : 0) - plan.estimatedCost} : null;
  return {
    event: 'PAPER_DECISION_SETTLED', asset: row.asset, ticker: row.ticker, result: row.result,
    samples: study.samples, reasons: study.reasons, lastReason: study.lastReason,
    lastComparison: study.lastComparison, forecasts,
    signal: study.signal ? {...study.signal, paper: outcome(study.signal.paper),
      largerPaper: outcome(study.signal.largerPaper)} : null,
    delayed: study.delayed ? {...study.delayed, paper: outcome(study.delayed.paper),
      largerPaper: outcome(study.delayed.largerPaper)} : null,
    favoriteBenchmark: outcome(study.favoriteBenchmark),
  };
}
