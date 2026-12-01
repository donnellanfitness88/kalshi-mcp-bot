const minimum = { EURUSD: 0.00030, USDJPY: 0.030, GOLD: 4, SILVER: 0.10 };

function scanCrossings(history, start, target) {
  let crossings = 0;
  let previousSign = 0;
  let previousTime;
  let complete = true;
  let closest = Infinity;
  // Source updates are ordered and deduplicated at ingestion. A pre-window
  // sample establishes coverage only; both sides of a flip must be in-window.
  for (const point of history) {
    if (point.sourceAt < start) {
      previousTime = point.sourceAt;
      continue;
    }
    if (point.sourceAt > (previousTime === undefined ? start : Math.max(start, previousTime)) + 2500 ||
        (previousTime === undefined && point.sourceAt !== start))
      complete = false;
    previousTime = point.sourceAt;
    const distance = point.price - target;
    closest = Math.min(closest, Math.abs(distance));
    const sign = Math.sign(distance);
    if (sign === 0) continue;
    if (previousSign && previousSign !== sign) crossings++;
    previousSign = sign;
  }
  return {crossings, complete, closest};
}

export function repeatedCrossingGuard(check, asset, side, target, close, now, history,
  repeatedMinimum = minimum[asset], lookbackMs = 180000) {
  if (!check?.allowed || repeatedMinimum === undefined) return check;
  const start = close - lookbackMs;
  const latest = history?.at(-1);
  if (!Number.isFinite(close) || now < start || now >= close || !Number.isFinite(target) ||
      target <= 0 || !['yes', 'no'].includes(side) || !Number.isFinite(latest?.sourceAt) ||
      latest.sourceAt > now || now - latest.sourceAt > 2000 || !Number.isFinite(latest.price)) {
    return { ...check, allowed: false, reason: 'CROSSING_DATA_UNAVAILABLE' };
  }

  const {crossings, complete} = scanCrossings(history, start, target);
  const cushion = (side === 'yes' ? 1 : -1) * (latest.price - target);
  const repeatedBufferRequired = crossings >= 2 || !complete;
  const firstCrossingBufferRequired = asset === 'USDJPY' && crossings === 1 && complete;
  const required = repeatedBufferRequired || firstCrossingBufferRequired;
  const buffer = firstCrossingBufferRequired ? 0.015 : repeatedMinimum;
  const tolerance = 4 * Number.EPSILON * Math.max(target, latest.price);
  const allowed = !required || cushion + tolerance >= buffer;
  const blockedReason = firstCrossingBufferRequired ? 'FIRST_CROSSING_BUFFER' : 'REPEATED_CROSSING_BUFFER';
  return { ...check, allowed, reason: allowed ? check.reason : blockedReason,
    targetCrossings: crossings, crossingLookbackMs: lookbackMs, crossingHistoryComplete: complete, crossingBufferRequired: required,
    crossingMinimum: buffer, crossingSignedCushion: cushion,
    crossingWickMinimum: repeatedBufferRequired ? repeatedMinimum : undefined };
}


export function fxWickVolatilityGuard(check, asset, target, close, history, range60) {
  if (!check?.allowed) return check;
  const {crossings, complete, closest} = scanCrossings(history, close - 900000, target);
  const nearStrike = closest <= 0.0001 + 1e-9; // One pip for USD/CAD and GBP/USD.
  const required = crossings > 0 || nearStrike || !complete;
  const rangeAvailable = Number.isFinite(range60) && range60 >= 0;
  const allowed = !required || (rangeAvailable && check.currentCushion + 1e-9 >= range60);
  const reason = allowed ? check.reason : rangeAvailable
    ? `${asset}_WICK_RANGE_EXCEEDS_CUSHION` : `${asset}_WICK_RANGE_UNAVAILABLE`;
  const diagnostics = asset === 'USDCAD' ? 'usdCadVolatility' : 'gbpUsdVolatility';
  return {...check, allowed, reason, [diagnostics]:{
    crossings, nearStrike, historyComplete:complete, required,
    closestDistance:Number.isFinite(closest) ? closest : null,
    range60:rangeAvailable ? range60 : null,
  }};
}

export function fallingNinetyVolatilityGuard(history, target, close, cushion, range60, nearStrikeDistance) {
  const {crossings, complete, closest} = scanCrossings(history ?? [], close - 900000, target);
  const historyComplete = complete && Number.isFinite(closest);
  const nearStrike = closest <= nearStrikeDistance + 1e-9;
  const rangeRequired = crossings > 0 || nearStrike;
  const rangeAvailable = Number.isFinite(range60) && range60 >= 0;
  const reason = !historyComplete ? 'FALLING_90_CROSSING_HISTORY_INCOMPLETE'
    : rangeRequired && !rangeAvailable ? 'FALLING_90_RANGE_UNAVAILABLE'
    : rangeRequired && cushion + 1e-9 < range60 ? 'FALLING_90_RANGE_EXCEEDS_CUSHION'
    : null;
  return {allowed: reason === null, reason, crossings, nearStrike, historyComplete,
    range60: rangeAvailable ? range60 : null, cushion};
}

export function usdJpyVolatilityGuard(check, movement, minimumCushion, requireHold) {
  if (!check?.allowed) return check;
  const adverseMove15 = movement?.[15]?.adverseMove;
  const adverseMove60 = movement?.[60]?.adverseMove;
  const minimumCushion15 = movement?.[15]?.minimumCushion;
  const reason = ![adverseMove15, adverseMove60].every(Number.isFinite) ? 'USDJPY_ADVERSE_MOVE_UNAVAILABLE'
    : Math.max(adverseMove15, adverseMove60) > check.currentCushion + 1e-9 ? 'USDJPY_ADVERSE_MOVE_EXCEEDS_CUSHION'
    : requireHold && (!Number.isFinite(minimumCushion15) || minimumCushion15 + 1e-9 < minimumCushion)
      ? 'USDJPY_CUSHION_HOLD_UNCONFIRMED' : null;
  return {...check, allowed: reason === null, reason: reason ?? check.reason,
    usdJpyVolatility: {adverseMove15, adverseMove60, minimumCushion15, minimumCushion, requiredHoldSeconds: requireHold ? 15 : 0}};
}
