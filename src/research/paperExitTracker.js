// Observation only. Each rule models one sale at the first qualifying sample.
const lossThresholds = [4, 10, 25];

export function createPaperExitTracker(log, fee) {
  const observations = new Map();

  function sample({asset, trade, book, quoteAt, closeAt, now, feeMultiplier, cushion}) {
    if (trade?.sim !== false || trade.mode !== 'LATE_SETTLEMENT' ||
        ![quoteAt, closeAt, trade.startedAt, trade.count, trade.amount, trade.entryFees, feeMultiplier]
          .every(Number.isFinite) ||
        quoteAt < trade.startedAt || now < quoteAt || now - quoteAt > 2000 ||
        now >= closeAt || trade.count <= 0 || feeMultiplier < 0) return;
    const bid = book?.[trade.side + 'Bid'];
    // The opposite ask is implied by the held side's bid and has the same depth.
    const bidSize = book?.[trade.side === 'yes' ? 'no' : 'yes']?.size;
    const count = Math.min(trade.count, Math.floor(bidSize * 100 + 1e-9) / 100);
    if (!(bid > 0 && bid < 1 && Number.isFinite(bidSize) && count > 0)) return;
    const key = asset;
    let row = observations.get(key);
    if (row?.ticker !== trade.ticker || row?.startedAt !== trade.startedAt) {
      row = {ticker:trade.ticker, startedAt:trade.startedAt, scenarios:new Map(), samples:0};
      observations.set(key,row);
    }
    if (quoteAt <= (row.lastQuoteAt ?? -Infinity)) return;
    row.lastQuoteAt = quoteAt;
    row.samples++;

    const cost = trade.amount + trade.entryFees;
    const estimateFee = quantity => feeMultiplier === 0 ? 0 : fee(quantity,bid,feeMultiplier);
    const fullPositionMark = trade.count * bid - estimateFee(trade.count) - cost;
    const exitFee = estimateFee(count);
    const saleProceeds = count * bid - exitFee;
    const event = {asset,ticker:trade.ticker,side:trade.side,quoteAt,
      secondsRemaining:(closeAt - quoteAt) / 1000, cushion, bid,bidSize,
      positionCount:trade.count, modeledSaleCount:count, fullPositionMark,
      exitFee,saleProceeds, modeledSalePnl:saleProceeds - cost * (count / trade.count)};
    log({event:'PAPER_EXIT_SAMPLE',...event});
    for (const threshold of lossThresholds) {
      if (fullPositionMark <= -threshold + 1e-9 && !row.scenarios.has(threshold))
        row.scenarios.set(threshold,{threshold,...event});
    }
  }

  function finish(asset, trade, result, actualPnl) {
    const row = observations.get(asset);
    if (row?.ticker !== trade.ticker || row.startedAt !== trade.startedAt) return;
    observations.delete(asset);
    if (!Number.isFinite(actualPnl)) return;
    const manualExit = Boolean(trade.manualExitFillIds?.length);
    const scenarios = manualExit ? [] : [...row.scenarios.values()].flatMap(s => {
      if (s.modeledSaleCount > trade.count) return [];
      // Replace the sold contracts' settlement payout with net sale proceeds.
      // Any later buys and all remaining contracts keep their actual outcomes.
      const delta = s.saleProceeds - (result === trade.side ? s.modeledSaleCount : 0);
      return [{...s,delta,hypotheticalPnl:actualPnl+delta}];
    });
    log({event:'PAPER_EXIT_COMPARISON',asset,ticker:trade.ticker,result,actualPnl,
      samples:row.samples,manualExit,scenarios});
  }

  return {sample,finish};
}
