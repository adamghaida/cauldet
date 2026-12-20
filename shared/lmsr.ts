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
  return {buyCredits: tradeCost(b, current, buyShares), sellShares};
}

export const tradeCost = (b: number, price: number, shares: number): number =>
  b * Math.log1p(price * Math.expm1(shares / b));

export const sharesForCredits = (b: number, price: number, credits: number): number =>
  b * Math.log1p(Math.expm1(credits / b) / price);
