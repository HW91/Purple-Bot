import type { BotConfig } from "./types";

const usd = (x: number) => "$" + (Number.isInteger(x) ? String(x) : x.toFixed(2));
const pc = (x: number) => `${Math.round(x * 1000) / 10}%`;

/** A bot's current settings written as plain sentences, so the AI can check a trade against them. */
export function describeBotRules(c: BotConfig): string[] {
  const r: string[] = [];
  r.push(c.demo ? "Demo bot: pretend trades only, no real money." : "Real-money bot.");
  r.push(`Trades ${c.tradeAsset} in ${c.durationMin}-minute contracts, buying the ${c.betSide === "either" ? "side with the edge (YES or NO)" : c.betSide === "favorite" ? "favorite side (the more likely one)" : "underdog side (the less likely one)"}.`);
  r.push(`Only enters when the side it buys is priced between ${pc(c.probThreshold)} and ${c.probMax >= 1 ? "100% (no upper limit)" : pc(c.probMax)}.`);
  if (c.agreeCount > 0) r.push(`Needs at least ${c.agreeCount} of these assets to lean the same way: ${c.assets.join(", ")}.`);
  r.push(`Waits ${c.timeDelaySec} seconds after a contract opens, and does not enter with fewer than ${c.minRemainingSec} seconds left.`);
  r.push(`Does not enter when the gap between buy and sell price is more than ${usd(c.maxSpread)}.`);
  if (c.minEdge > 0) r.push(`Only enters when the recorded history says the price is cheap by at least ${usd(c.minEdge)} per contract after fees (needs at least ${c.edgeMinSamples} past contracts).`);
  if (c.modelEdgePts > 0) r.push(`Only enters when its own live-price estimate of winning beats the price by at least ${c.modelEdgePts} percentage points (crypto only).`);
  if (c.pivotBandPct > 0) r.push(`Skips a contract whose target price is within ${c.pivotBandPct}% of a daily pivot level.`);
  if (c.flowOn) r.push(`Only enters when the money on its side is at least ${c.flowRatio} times the money on the other side over the last ${c.flowWindowMin === 0 ? "whole contract" : c.flowWindowMin + " minutes"}.`);
  if (c.noTradeWindows.length) r.push(`No new trades during these US Eastern times: ${c.noTradeWindows.map((w) => `${w.start} to ${w.end}`).join(", ")}.`);
  r.push(`Trade size ${usd(c.tradeAmount)}. At most ${c.maxPositions} open at once, ${c.entriesPerContract} entr${c.entriesPerContract === 1 ? "y" : "ies"} per contract${c.entriesPerContract > 1 ? ` (${c.entryCooldownSec} seconds apart)` : ""}, ${c.maxTradesPerHour} trades per hour.`);
  r.push(`Daily limits: stops for the day after losing ${usd(c.dailyLossLimit)} and after putting in ${usd(c.dailyInvestLimit)}.`);
  r.push(c.stopLossOn ? `Stop loss ON: sells when a trade is down ${usd(c.stopLoss)}${c.stopLossHoldSec > 0 ? `, but only after the loss has lasted ${c.stopLossHoldSec} seconds` : ""}${c.stopLossNotLastSec > 0 ? `, and never in the last ${c.stopLossNotLastSec} seconds of the contract` : ""}${c.stopLossMoneyFilter ? `, and only while the money is reversing (the other side's money in the latest minute is at least ${c.stopLossMoneyPct}% of the average total per minute over the ${c.stopLossMoneyMinutes} minutes before)` : ""}.` : "Stop loss OFF.");
  r.push(c.takeProfitOn ? `Take profit ON: sells when a trade is up ${usd(c.takeProfit)}.` : "Take profit OFF.");
  if (c.exitOnEdgeGone) r.push("Sells a trade when its own estimate no longer beats the price it could sell at (only when the estimate rule above is on).");
  if (c.comboOn) r.push(`Combo bot: buys one Kalshi combo of ${c.comboAssets.join(", ")} when every asset was inside the probability range within the last ${c.comboWindowMin} minutes, at no more than ${usd(c.comboMaxCost)} per $1 of payout.`);
  return r;
}
