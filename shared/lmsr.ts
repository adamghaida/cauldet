export interface Outcome { id: string; name: string; quantity: number; }
export const MAX_OUTCOMES = 12;
export const binaryOutcomes = (yes: number, no: number): Outcome[] => [
  {id: "yes", name: "Yes", quantity: yes}, {id: "no", name: "No", quantity: no},
];

export function prices(b: number, outcomes: Outcome[]): number[] {
  const largest = Math.max(...outcomes.map(o => o.quantity));
  const weights = outcomes.map(o => Math.exp((o.quantity - largest) / b));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  return weights.map(weight => weight / total);
}

export function tradeLimits(b: number, values: number[], index: number) {
  const current = values[index]!;
  const others = values.filter((_, i) => i !== index);
  // Buying scales every other probability down by the same factor.
  const ceiling = Math.min(.99, 1 - .01 * (1 - current) / Math.min(...others));
  const logOdds = (p: number) => Math.log(p / (1 - p));
  const buyShares = b * Math.max(0, logOdds(ceiling) - logOdds(current));
  const sellShares = b * Math.max(0, logOdds(current) - logOdds(.01));
  // flatBuy: the ceiling is the 99% cap itself, which is always so in a yes/no market. With three or
  // more outcomes a buy stops earlier, when it would push the least likely other outcome under 1%.
  return {buyCredits: tradeCost(b, current, buyShares), sellShares, flatBuy: ceiling >= .99 - 1e-12};
}

// No trade moves a price past 1% or 99%, but nobody is locked out at the limit either. A trade moves
// the price as far as the limit; what is left of it then fills at the limit's own price (0.99 a share
// to buy, 0.01 to sell) without moving the market. `moved` is the part that goes through the market
// maker; `flat` is the part filled at the flat price (credits for a buy, shares for a sale).
export const PRICE_FLOOR = .01;

export function buyFill(b: number, values: number[], index: number, credits: number) {
  const limits = tradeLimits(b, values, index);
  const onCurve = Math.min(credits, Math.max(0, limits.buyCredits));
  const moved = onCurve > 0 ? sharesForCredits(b, values[index]!, onCurve) : 0;
  const flat = limits.flatBuy ? credits - onCurve : 0;
  return {moved, flat, credits: onCurve + flat, shares: moved + flat / (1 - PRICE_FLOOR)};
}

export function sellFill(b: number, values: number[], index: number, shares: number) {
  const moved = Math.min(shares, Math.max(0, tradeLimits(b, values, index).sellShares));
  const flat = shares - moved;
  return {moved, flat, shares, credits: (moved > 0 ? -tradeCost(b, values[index]!, -moved) : 0) + flat * PRICE_FLOOR};
}

export const tradeCost = (b: number, price: number, shares: number): number =>
  b * Math.log1p(price * Math.expm1(shares / b));

export const sharesForCredits = (b: number, price: number, credits: number): number =>
  b * Math.log1p(Math.expm1(credits / b) / price);
