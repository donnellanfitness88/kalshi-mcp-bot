// Pipe chronological Railway text logs into this read-only settlement report.
import readline from 'node:readline';
const candidates = new Map();
for await (const line of readline.createInterface({input:process.stdin})) {
  const marker = '[SCALP] ';
  const at = line.indexOf(marker);
  if (at < 0 || !line.includes('EURUSD_RECOVERY_OBSERVED')) continue;
  const row = JSON.parse(line.slice(at + marker.length));
  if (row.event !== 'EURUSD_RECOVERY_OBSERVED' || !row.observationOnly ||
      !row.ticker?.startsWith('KXEURUSD15M-')) continue;
  const previous = candidates.get(row.ticker);
  if (!previous || row.observedAt < previous.observedAt) candidates.set(row.ticker,row);
}
let wins = 0, losses = 0, pending = 0, net = 0, worstLoss = 0;
for (const row of candidates.values()) {
  const url = 'https://api.elections.kalshi.com/trade-api/v2/markets/' + encodeURIComponent(row.ticker);
  const response = await fetch(url,{signal:AbortSignal.timeout(15000)});
  if (!response.ok) throw new Error(row.ticker + ' settlement lookup returned HTTP ' + response.status);
  const {market} = await response.json();
  if (market?.ticker !== row.ticker || !['settled','finalized'].includes(market.status) ||
      !['yes','no'].includes(market.result)) { pending++; continue; }
  const won = market.result === row.side;
  const pnl = (won ? row.modelCount : 0) - row.estimatedCost;
  if (won) wins++; else losses++;
  net += pnl;
  worstLoss = Math.min(worstLoss,pnl);
  console.log(JSON.stringify({ticker:row.ticker,side:row.side,result:market.result,modeledNet:pnl}));
}
console.log(JSON.stringify({candidates:candidates.size,wins,losses,pending,modeledNet:net,worstLoss}));
