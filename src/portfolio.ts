export interface Execution {id: number; market_id: number; side: string; shares: number; credits: number;}
export interface Basis {
  lastTrade: number;
  realizedSales: number;
  positions: Record<string, {shares: number; cost: number}>;
}

export const positionKey = (market: number, outcome: string) => market + "/" + outcome;

export function applyExecutions(basis: Basis, executions: Execution[]): Basis {
  for (const trade of executions) {
    const key = positionKey(trade.market_id, trade.side);
    const held = basis.positions[key] ?? {shares: 0, cost: 0};
    if (trade.shares > 0) {
      held.shares += trade.shares;
      held.cost += trade.credits;
      basis.positions[key] = held;
    } else if (held.shares > 0) {
      const sold = Math.min(held.shares, -trade.shares);
      const removed = held.cost * sold / held.shares;
      basis.realizedSales += -trade.credits - removed;
      held.shares -= sold;
      held.cost -= removed;
      if (held.shares <= 1e-9) delete basis.positions[key];
    }
    basis.lastTrade = trade.id;
  }
  return basis;
}
