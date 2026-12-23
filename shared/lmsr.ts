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

type Fill = {moved: number; flat: number; credits: number; shares: number};

export function buyFill(b: number, values: number[], index: number, credits: number): Fill {
  const p = values[index]!;
  if (p < PRICE_FLOOR - 1e-12) {
    // An old market may already sit under 1%. Shares there cost the floor price of 0.01, not the
    // market maker's lower one, until the price is back at 1%: otherwise they could be bought for
    // less than the 0.01 a flat sale pays. These shares still move the price.
    const logOdds = (x: number) => Math.log(x / (1 - x));
    const toFloor = b * (logOdds(PRICE_FLOOR) - logOdds(Math.max(p, 1e-300)));
    if (credits <= toFloor * PRICE_FLOOR) return {moved: credits / PRICE_FLOOR, flat: 0, credits, shares: credits / PRICE_FLOOR};
    const scale = (1 - PRICE_FLOOR) / (1 - p); // buying an outcome scales every other one down alike
    const rest = buyFill(b, values.map((v, i) => i === index ? PRICE_FLOOR : v * scale), index, credits - toFloor * PRICE_FLOOR);
    return {moved: toFloor + rest.moved, flat: rest.flat, credits: toFloor * PRICE_FLOOR + rest.credits, shares: toFloor + rest.shares};
  }
  const limits = tradeLimits(b, values, index);
  const onCurve = Math.min(credits, Math.max(0, limits.buyCredits));
  const moved = onCurve > 0 ? sharesForCredits(b, values[index]!, onCurve) : 0;
  const flat = limits.flatBuy ? credits - onCurve : 0;
  // 0.99 a share, or the market's own price if an old market already sits above 99%.
  const flatPrice = Math.max(1 - PRICE_FLOOR, Math.min(values[index]!, 1 - 1e-9));
  return {moved, flat, credits: onCurve + flat, shares: moved + flat / flatPrice};
}

export function sellFill(b: number, values: number[], index: number, shares: number) {
  // An old market may already sit under 1%. Paying the flat 0.01 there would beat the market's own
  // price, so those sales go through the market maker in full.
  const under = values[index]! < PRICE_FLOOR - 1e-12;
  const moved = under ? shares : Math.min(shares, Math.max(0, tradeLimits(b, values, index).sellShares));
  const flat = shares - moved;
  return {moved, flat, shares, credits: (moved > 0 ? -tradeCost(b, values[index]!, -moved) : 0) + flat * PRICE_FLOOR};
}

export const tradeCost = (b: number, price: number, shares: number): number =>
  b * Math.log1p(price * Math.expm1(shares / b));

export const sharesForCredits = (b: number, price: number, credits: number): number =>
  b * Math.log1p(Math.expm1(credits / b) / price);
