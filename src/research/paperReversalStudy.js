// A fixed baseline for collecting labeled examples. No order execution.
const oppositeBudget = 5;
const maximumOppositeAsk = 0.10;

function finite(value) {
  return Number.isFinite(value) ? value : null;
}

export function reversalCandidate({side, price, book, reference, guard, secondsRemaining, feeMultiplier}, fee) {
  if (!['yes','no'].includes(side) || !(price >= .90 && price <= .95) ||
      !(secondsRemaining > 0) || !(feeMultiplier >= 0 && Number.isFinite(feeMultiplier))) return null;
  const oppositeSide = side === 'yes' ? 'no' : 'yes';
  const oppositeQuote = book?.[oppositeSide];
  const cushion = finite(reference?.estimatedCushion ?? guard?.currentCushion);
  const range60 = finite(reference?.movement?.[60]?.range);
  const change15 = finite(reference?.movement?.[15]?.cushionChange ?? guard?.longRecovery?.cushionChange15);
  const change60 = finite(reference?.movement?.[60]?.cushionChange ?? guard?.longRecovery?.cushionChange60);
  const crossings = finite(guard?.targetCrossings);
  const oppositeAsk = finite(oppositeQuote?.price);
  const oppositeAskSize = finite(oppositeQuote?.size);
  const flags = [];
  if (cushion !== null && range60 > 0 && cushion <= range60) flags.push('CUSHION_WITHIN_60S_RANGE');
  if (change15 !== null && change15 < -1e-9) flags.push('CUSHION_FADING_OVER_15S');
  if (range60 > 0 && change60 !== null && Math.abs(change60) <= range60 / 2)
    flags.push('LOW_NET_MOVE_VS_60S_RANGE');
  if (crossings > 0) flags.push('RECENT_STRIKE_CROSSING');
  const flagged = flags.length >= 2;
  let opposite = null;
  if (flagged && oppositeAsk >= .0001 && oppositeAsk <= maximumOppositeAsk && oppositeAskSize >= 1) {
    const estimateFee = count => feeMultiplier === 0 ? 0 : fee(count,oppositeAsk,feeMultiplier);
    let count = Math.min(Math.floor(oppositeAskSize),Math.floor(oppositeBudget / oppositeAsk));
    while (count > 0 && count * oppositeAsk + estimateFee(count) > oppositeBudget + 1e-9) count--;
    if (count > 0) opposite = {side:oppositeSide,price:oppositeAsk,count,fees:estimateFee(count)};
  }
  return {ruleVersion:1,side,price,secondsRemaining,cushion,range60,change15,change60,
    crossings, crossingHistoryComplete:guard?.crossingHistoryComplete ?? null,
    normalBid:finite(book?.[side+'Bid']), normalAskSize:finite(book?.[side]?.size), oppositeAsk,oppositeAskSize,flags,flagged,opposite};
}

export function reversalOutcome(candidate, result) {
  const {side, fill, flagged, opposite} = candidate;
  const normalPnl = (side === result ? fill.count : 0) - fill.count * fill.price - fill.fees;
  const oppositePnl = opposite
    ? (opposite.side === result ? opposite.count : 0) - opposite.count * opposite.price - opposite.fees
    : 0;
  return {normalPnl, skipFlaggedPnl:flagged ? 0 : normalPnl,
    reverseFlaggedPnl:flagged ? oppositePnl : normalPnl};
}
