// The page's script: routing, views and the trade panel. Built into public/app.js (see `npm run build`).

// ---- what the API sends back (see src/worker.ts) ----
import {MAX_OUTCOMES, sharesForCredits, tradeCost, tradeLimits, type Outcome} from "../shared/lmsr";
type ListedOutcome = Outcome & {price: number};
interface User { id: number; name: string; email: string; balance: number; is_admin: boolean; notify: boolean; anonymous_mode: boolean; }
interface GroupRef { id: number; name: string; is_private: boolean; }
interface Market {
  id: number; question: string; description: string; creator: string; status: "open" | "resolved" | "void"; outcome: string | null;
  closes_at: number; created: number; resolved_at: number | null; void_reason: string | null; b: number; outcomes: ListedOutcome[]; type: "binary" | "multi"; volume: number; traders: number;
  group: GroupRef | null;
}
interface PricePoint { ts: number; prices: number[]; }
interface Trade { name: string | null; side: string; shares: number; credits: number; ts: number; }
type Position = Record<string, number>;
interface Holding { market_id: number | null; question: string; status: "open" | "resolved" | "void"; outcome_id: string;
  outcome_name: string; shares: number; price: number; value: number; cost: number; pnl: number; }
interface Ranked { id: number; name: string; balance: number; net_worth: number; }
type GroupMode = "public" | "private" | "invite" | "passcode";
const GROUP_MODES: Record<GroupMode, string> = {
  public: "Public", private: "Private · approval required", invite: "Invite only", passcode: "Passphrase protected",
};
interface Group {
  id: number; name: string; description: string; is_private: boolean; owner: string; members: number; markets: number;
  mode: GroupMode; is_member: boolean; is_owner?: boolean; invite_code?: string;
}
interface Person {
  id: number; name: string; email: string; is_admin: boolean; notify: boolean; created: number;
  trades: number; last_trade: number | null; groups: number; balance: number; net_worth: number;
}

let user: User | null = null, myEmail: string | null = "";

// ---- tiny DOM helper: h("div", {class: "x", onclick: fn}, child, "text") ----
// Children may be nodes, text, numbers, nothing (null/false, so `cond && h(...)` works), or lists of those.
type Kid = Node | string | number | null | undefined | false | Kid[];
type Handler = (event: Event) => unknown;
type Attrs = Record<string, string | number | boolean | null | undefined | Handler>;

function flatten(kids: Kid[], out: (Node | string)[] = []): (Node | string)[] {
  for (const kid of kids) {
    if (Array.isArray(kid)) flatten(kid, out);
    else if (kid != null && kid !== false) out.push(typeof kid === "number" ? String(kid) : kid);
  }
  return out;
}

function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs?: Attrs | null, ...kids: Kid[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (typeof v === "function") el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = String(v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  el.append(...flatten(kids));
  return el;
}
const svgEl = (tag: string, attrs: Record<string, string | number>, ...kids: (Node | string)[]): SVGElement => {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, String(v));
  el.append(...kids);
  return el;
};
const byId = (id: string): HTMLElement => {
  const el = document.getElementById(id);
  if (!el) throw new Error("Missing #" + id);
  return el;
};
const messageOf = (e: unknown): string => e instanceof Error ? e.message : String(e);

// GET, or POST when given a body. T is the shape the endpoint answers with.
async function api<T = unknown>(path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch("/api" + path, body === undefined ? {} : {
      method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)});
  } catch (e) { // an expired sign-in shows up as a blocked redirect to the sign-in page
    throw new Error("Couldn't reach Cauldet. Your sign-in may have expired: reload the page.");
  }
  const data = await res.json().catch(() => ({error: "Server error."})) as {error?: string};
  if (!res.ok) throw new Error(data.error || "Something went wrong.");
  return data as T;
}

const cr = (n: number): string => Math.round(n).toLocaleString();
const sh = (n: number): string => (Math.round(n * 100) / 100).toLocaleString(undefined, {maximumFractionDigits: 2});
const pct = (p: number): string => (p < 0.01 ? "<1" : p > 0.99 ? ">99" : Math.round(p * 100)) + "%";
const when = (ts: number): string => new Date(ts * 1000).toLocaleDateString(undefined, {month: "short", day: "numeric", year: "numeric"});
const isClosed = (m: Market): boolean => m.status === "open" && m.closes_at * 1000 <= Date.now();

const OUTCOME = (m: Market, id = m.outcome): string => m.outcomes.find(o => o.id === id)?.name ?? "";

function statusTag(m: Market): HTMLElement | null {
  if (m.status === "void") return h("span", {class: "tag closed"}, "Voided");
  if (m.status === "resolved") return h("span", {class: "tag " + m.outcome}, "Resolved " + OUTCOME(m));
  if (isClosed(m)) return h("span", {class: "tag closed"}, "Closed, awaiting resolution");
  return null;
}

// Where "Sign in" goes: CMU sign-in for a visitor, the display-name step for someone signed in.
const signInHref = (): string => myEmail ? "#/join" : "/login?next=" + encodeURIComponent(location.hash.slice(1) || "/");
const signInText = (): string => myEmail ? "Join" : "Sign in";

// ---- header ----
function renderBar(): void {
  const route = location.hash.slice(1) || "/";
  const link = (href: string, text: string) => h("a", {href: "#" + href, class: route === href ? "on" : "", "aria-current": route === href ? "page" : undefined}, text);
  byId("bar").replaceChildren(...flatten([
    h("a", {href: "#/", class: "logo"}, "cauldet"),
    h("nav", null, link("/", "Markets"), link("/groups", "Groups"), link("/leaderboard", "Leaderboard"),
      user && link("/portfolio", "Portfolio"),
      user && user.is_admin && link("/admin", "People")),
    user
      ? h("div", {class: "who"}, h("span", {class: "bal"}, cr(user.balance) + " cr"),
          h("a", {href: "#/settings", title: "Settings"}, user.name + (user.is_admin ? " (admin)" : "")),
          h("a", {href: "/logout", style: "color:var(--muted)"}, "Log out"))
      : h("div", {class: "who"}, h("a", {href: signInHref(), class: "btn primary"}, signInText()))]));
}

// ---- views ----
// One market row. `inGroup` leaves the group's name off when the page is already that group's.
// Animate the leading and trailing edges independently. CSS retargets from their current positions.
function segmented(label: string, labels: string[], change: (index: number) => void): HTMLElement {
  const indicator = h("span", {class: "indicator", "aria-hidden": "true"});
  const buttons = labels.map((text, index) => h("button", {type: "button", "aria-pressed": String(index === 0),
    onclick: () => { select(index, true); change(index); }}, text));
  const group = h("div", {class: "tabs", role: "group", "aria-label": label}, indicator, buttons);
  let selected = 0;
  function select(next: number, animate = false) {
    const button = buttons[next]!;
    buttons[selected]!.setAttribute("aria-pressed", "false");
    button.setAttribute("aria-pressed", "true");
    if (CSS.supports("clip-path", "inset(0 round 7px)") && "registerProperty" in CSS) {
      const width = group.scrollWidth;
      const left = button.offsetLeft;
      const right = width - left - button.offsetWidth;
      indicator.style.width = width + "px";
      indicator.style.transition = animate
        ? `--edge-left var(--move) var(--spring) ${next > selected ? 38 : 0}ms, --edge-right var(--move) var(--spring) ${next < selected ? 38 : 0}ms`
        : "none";
      indicator.style.setProperty("--edge-left", left + "px");
      indicator.style.setProperty("--edge-right", right + "px");
      group.dataset.indicator = "";
    }
    selected = next;
  }
  const observer = new ResizeObserver(() => {
    if (group.isConnected) select(selected);
    else observer.disconnect();
  });
  observer.observe(group);
  return group;
}

function marketCard(m: Market, inGroup = false): HTMLElement {
  return h("a", {href: "#/m/" + m.id, class: "card mkt"},
    h("div", {class: "q"}, m.question),
    h("div", {class: "row"}, statusTag(m),
      m.status === "open" && (m.type === "multi" ? [...m.outcomes].sort((a, b) => b.price - a.price) : m.outcomes).slice(0, 3).map(o =>
        h("span", {class: "tag " + o.id}, o.name + " " + pct(o.price))),
      m.status === "open" && m.outcomes.length > 3 && h("span", {class: "meta"}, "+" + (m.outcomes.length - 3) + " outcomes")),
    h("div", {class: "meta"}, (m.group && !inGroup ? m.group.name + " · " : "") +
      cr(m.volume) + " cr volume · " + m.traders + " trader" + (m.traders === 1 ? "" : "s") +
      (m.status === "open" ? " · closes " + when(m.closes_at) : "")));
}

function marketList(markets: Market[], emptyText: string, inGroup = false): Kid[] {
  const open = markets.filter(m => m.status === "open"), done = markets.filter(m => m.status !== "open");
  return [
    open.length ? h("div", {class: "grid"}, open.map(m => marketCard(m, inGroup))) : h("div", {class: "card empty"}, emptyText),
    done.length ? [h("h2", {style: "margin:36px 0 12px"}, "Resolved"), h("div", {class: "grid"}, done.map(m => marketCard(m, inGroup)))] : null];
}

function rankTable(rows: Ranked[], startBalance: number): HTMLElement {
  return h("table", null,
    h("tr", null, h("th", null, "#"), h("th", null, "Trader"), h("th", {class: "num"}, "Net worth"), h("th", {class: "num"}, "Profit")),
    rows.map((r, i) => {
      const profit = r.net_worth - startBalance;
      return h("tr", {style: user && r.id === user.id ? "font-weight:700" : ""},
        h("td", null, i + 1), h("td", null, r.name),
        h("td", {class: "num"}, cr(r.net_worth) + " cr"),
        h("td", {class: "num " + (profit > 0.5 ? "up" : profit < -0.5 ? "down" : "")}, (profit > 0.5 ? "+" : "") + cr(profit)));
    }));
}

async function marketsView(): Promise<HTMLElement> {
  const {markets} = await api<{markets: Market[]}>("/markets");
  const search = h("input", {type: "search", placeholder: "Search markets", "aria-label": "Search markets"});
  const sort = h("select", {"aria-label": "Sort markets"}, h("option", {value: "new"}, "Newest"),
    h("option", {value: "volume"}, "Most traded"), h("option", {value: "close"}, "Closing soon"));
  const groups = Array.from(new Map(markets.flatMap(m => m.group ? [[m.group.id, m.group.name] as const] : [])));
  const category = h("select", {"aria-label": "Market community"}, h("option", {value: ""}, "All communities"),
    h("option", {value: "campus"}, "Campus-wide"), groups.map(([id, name]) => h("option", {value: id}, name)));
  const list = h("div", {"aria-live": "polite"});
  let selected = 0;
  function update() {
    const query = search.value.trim().toLocaleLowerCase();
    const rows = markets.filter(m => (!selected || selected === (m.status !== "open" ? 3 : isClosed(m) ? 2 : 1))
      && (!category.value || (m.group ? String(m.group.id) : "campus") === category.value)
      && [m.question, m.description, m.group?.name, ...m.outcomes.map(o => o.name)].some(value => value?.toLocaleLowerCase().includes(query)));
    rows.sort((a, b) => sort.value === "volume" ? b.volume - a.volume
      : sort.value === "close" ? a.closes_at - b.closes_at : b.created - a.created);
    list.replaceChildren(rows.length ? h("div", {class: "grid"}, rows.map(m => marketCard(m)))
      : h("div", {class: "card empty"}, markets.length ? "No markets match your filters." : "No markets have opened yet."));
  }
  search.addEventListener("input", update);
  sort.addEventListener("change", update);
  category.addEventListener("change", update);
  update();
  return h("div", null,
    h("div", {class: "head"}, h("h1", null, "Markets"),
      user && h("a", {href: "#/new", class: "btn primary"}, "New market")),
    h("div", {class: "filters"}, search, category, sort, segmented("Market status", ["All", "Open", "Closed", "Settled"], index => { selected = index; update(); })),
    list);
}

function chart(history: PricePoint[], index: number, name: string, end: number): SVGElement {
  const W = 620, H = 200, L = 34, R = 8, T = 10, B = 22;
  const points = history.map(point => ({ts: point.ts, p: point.prices[index]!}));
  const first = points[0]!;
  const last = {ts: Math.max(end, points.at(-1)!.ts), p: points.at(-1)!.p};
  const pts = points.concat([last]);
  const t0 = first.ts, span = Math.max(1, last.ts - t0);
  const x = (ts: number) => L + (ts - t0) / span * (W - L - R), y = (p: number) => T + (1 - p) * (H - T - B);
  let d = "M" + x(first.ts) + " " + y(first.p);
  for (const pt of pts.slice(1)) d += " H" + x(pt.ts) + " V" + y(pt.p);
  const svg = svgEl("svg", {viewBox: `0 0 ${W} ${H}`, width: "100%", role: "img", "aria-label": name + " price over time"});
  for (const g of [0, 0.25, 0.5, 0.75, 1]) {
    svg.append(svgEl("line", {x1: L, x2: W - R, y1: y(g), y2: y(g), stroke: "var(--line)", "stroke-dasharray": g === 0.5 ? "" : "3 4"}));
    svg.append(svgEl("text", {x: L - 6, y: y(g) + 4, "text-anchor": "end"}, g * 100 + "%"));
  }
  svg.append(svgEl("path", {d, fill: "none", stroke: "var(--accent)", "stroke-width": 1.5, "stroke-linejoin": "round"}));
  svg.append(svgEl("circle", {cx: x(last.ts), cy: y(last.p), r: 3.5, fill: "var(--accent)"}));
  svg.append(svgEl("text", {x: L, y: H - 5}, when(t0)));
  svg.append(svgEl("text", {x: W - R, y: H - 5, "text-anchor": "end"}, when(last.ts)));
  return svg;
}

async function marketView(id: string): Promise<HTMLElement> {
  const {market: m, history, trades, position, can_resolve} = await api<{
    market: Market; history: PricePoint[]; trades: Trade[]; position: Position; can_resolve: boolean}>("/markets/" + id);
  document.title = m.question + " · Cauldet";
  const tradable = m.status === "open" && !isClosed(m);
  const state: {action: "buy" | "sell"; index: number} = {action: "buy", index: 0};
  const values = m.outcomes.map(o => o.price);
  const graph = h("div");
  function drawChart() {
    const outcome = m.outcomes[state.index]!;
    graph.replaceChildren(h("div", {class: "head"},
      h("div", {class: "pct"}, pct(outcome.price), h("small", null, outcome.name)), statusTag(m)),
      chart(history, state.index, outcome.name, m.resolved_at ?? Math.min(Date.now() / 1000, m.closes_at)));
  }
  drawChart();
  const selector = m.outcomes.length <= 3
    ? segmented("Market outcome", m.outcomes.map(o => o.name + " " + pct(o.price)), selectOutcome)
    : field("Market outcome", h("select", {onchange: e => selectOutcome((e.target as HTMLSelectElement).selectedIndex)},
      m.outcomes.map(o => h("option", null, o.name + " " + pct(o.price)))));
  function selectOutcome(index: number) {
    state.index = index;
    drawChart();
    drawPanel();
  }
  let submitting = false;
  let anonymous = user?.anonymous_mode ?? false;
  const controls = h("div");
  const actions = segmented("Trade action", ["Buy", "Sell"], index => {
    state.action = index === 0 ? "buy" : "sell";
    drawPanel();
  });
  const panel = h("div", {class: "card"}, tradable && user && actions, selector, controls);

  function drawPanel(): void {
    if (!tradable) {
      controls.replaceChildren(h("h2", null, "Trading closed"),
        h("p", {class: "meta"}, m.status === "resolved" ? "This market resolved " + OUTCOME(m) + ". Winning shares paid 1 credit each."
          : m.status === "void" ? `Voided. Each share paid ${sh(1 / m.outcomes.length)} cr. ${m.void_reason ?? ""}` : "Waiting for this market to be resolved."));
      return;
    }
    if (!user) {
      controls.replaceChildren(h("h2", null, "Trade"),
        h("p", {class: "meta"}, myEmail ? "Pick a display name to start trading." : "Anyone can watch. Trading needs a CMU email."),
        h("a", {href: signInHref(), class: "btn primary"}, signInText()));
      return;
    }
    const me = user;
    const outcome = m.outcomes[state.index]!;
    const held = position[outcome.id] ?? 0;
    const {buyCredits: fits, sellShares: room} = tradeLimits(m.b, values, state.index);
    const input = h("input", {type: "number", min: "0", step: "any", inputmode: "decimal",
      placeholder: state.action === "buy" ? "Credits to spend" : "Shares to sell"});
    const preview = h("div", {class: "preview", role: "status"}), err = h("div", {class: "err", role: "status"});
    const go = h("button", {class: "primary", style: "width:100%"}, state.action === "buy" ? "Buy " : "Sell ", outcome.name);
    const update = () => {
      const v = parseFloat(input.value);
      err.textContent = "";
      go.disabled = submitting || !Number.isFinite(v) || (state.action === "buy" ? v < 1 || v > me.balance || fits < .01
        : v < .01 || v > held + 1e-6 || room < .01);
      if (!Number.isFinite(v) || v <= 0) { preview.replaceChildren(); return; }
      if (state.action === "buy" && (v < 1 || v > me.balance)) {
        preview.textContent = v < 1 ? "Enter at least 1 credit." : "Amount exceeds your available balance.";
        return;
      }
      if (state.action === "sell" && (v < .01 || v > held + 1e-6)) {
        preview.textContent = v < .01 ? "Enter at least 0.01 shares." : "Quantity exceeds your position.";
        return;
      }
      if (state.action === "buy") {
        if (fits < 0.01) { preview.replaceChildren(outcome.name + " is at the market price limit."); return; }
        const spend = Math.min(v, fits), s = sharesForCredits(m.b, outcome.price, spend);
        preview.replaceChildren(
          ...(spend < v ? ["Only ", h("b", null, cr(spend) + " cr"), " fits before " + outcome.name + " reaches the price limit. "] : []),
          "You get ", h("b", null, sh(s) + " shares"), " at an average of " + (spend / s).toFixed(2) +
          " cr. Pays ", h("b", null, cr(s) + " cr"), " if " + outcome.name + ".");
      } else {
        if (room < .01) { preview.replaceChildren(outcome.name + " is at the market price limit."); return; }
        const s = Math.min(v, held, room);
        const got = -tradeCost(m.b, outcome.price, -s);
        preview.replaceChildren(
          ...(s < Math.min(v, held) ? ["Only ", h("b", null, sh(s) + " shares"), " can be sold before the price limit. "] : []),
          "You receive ", h("b", null, sh(got) + " cr"), " for " + sh(s) + " shares.");
      }
    };
    input.addEventListener("input", update);
    const submit = async () => {
      if (submitting || go.disabled) return;
      submitting = go.disabled = true;
      try {
        const fill = await api<{shares: number; credits: number; balance: number}>(`/markets/${id}/trade`,
          {side: outcome.id, action: state.action, amount: parseFloat(input.value), anonymous});
        if (user) user.balance = fill.balance;
        byId("feedback").textContent = `${fill.shares > 0 ? "Bought" : "Sold"} ${sh(Math.abs(fill.shares))} ${outcome.name} shares for ${sh(Math.abs(fill.credits))} cr.`;
        if (location.hash === "#/m/" + id) void render();
      } catch (e) {
        submitting = false;
        update();
        err.textContent = messageOf(e);
      }
    };
    go.addEventListener("click", submit);
    input.addEventListener("keydown", e => { if (e.key === "Enter") submit(); });
    update();
    controls.replaceChildren(
      field(state.action === "buy" ? "Credits to spend" : "Shares to sell", input),
      h("div", {class: "hint"}, state.action === "buy"
        ? ["Balance: " + cr(me.balance) + " cr. ", fits >= 1 && me.balance >= 1 && h("button", {class: "link",
            onclick: () => { input.value = String(Math.floor(Math.min(me.balance, fits) * 100) / 100); update(); }}, "Max")]
        : ["You hold " + sh(held) + " " + outcome.name + " shares. ",
           held > 0 && h("button", {class: "link", onclick: () => { input.value = String(held); update(); }}, "Sell all")]),
      preview, h("label", {class: "check"}, h("input", {type: "checkbox", checked: anonymous,
        onchange: e => { anonymous = (e.target as HTMLInputElement).checked; }}), "Trade anonymously"), go, err);
  }
  drawPanel();

  const reason = h("textarea", {rows: 2, required: true, maxlength: 500});
  const resolutionStatus = h("p", {class: "err", role: "status"});
  let resolving = false;
  const settle = async (outcome: string, voidReason?: string) => {
    if (resolving) return;
    resolving = true;
    try {
      await api(`/markets/${id}/resolve`, {outcome, reason: voidReason});
      user = (await api<{user: User | null}>("/me")).user;
      void render();
    } catch (e) { resolutionStatus.textContent = messageOf(e); }
    finally { resolving = false; }
  };
  const resolveCard = can_resolve && m.status === "open" && h("section", {class: "card"},
    h("h2", null, "Settlement"),
    h("p", {class: "meta"}, "Settlement ends trading. Winning shares pay one credit each."),
    h("div", {class: "seg"}, m.outcomes.map(o => h("button", {onclick: () => {
      if (confirm("Resolve this market " + o.name + "?")) void settle(o.id);
    }}, "Resolve " + o.name))),
    h("details", null, h("summary", null, "Void market"),
      h("form", {onsubmit: e => {
        e.preventDefault();
        if (confirm("Void this market and pay all shares equally?")) void settle("void", reason.value);
      }}, h("p", {class: "meta"}, "Use for invalid markets. Every share pays an equal fraction of one credit."),
      field("Void reason", reason), h("button", null, "Void and settle"))),
    resolutionStatus);

  const shareUrl = location.origin + "/m/" + m.id;
  const share: HTMLButtonElement = h("button", {class: "link", onclick: async () => {
    const line = m.status === "void" ? "Voided" : m.status === "resolved" ? "Resolved " + OUTCOME(m) : m.type === "binary" ? pct(m.outcomes[0]!.price) + " chance of Yes" : m.outcomes.length + " outcomes";
    try {
      if (typeof navigator.share === "function") await navigator.share({title: m.question, text: m.question + " (" + line + ")", url: shareUrl});
      else { await navigator.clipboard.writeText(shareUrl); share.textContent = "Link copied"; setTimeout(() => share.textContent = "Share", 2000); }
    } catch (e) { if (!(e instanceof Error && e.name === "AbortError")) prompt("Copy this link:", shareUrl); }
  }}, "Share");
  const menuButton = h("summary", {class: "btn", "aria-label": "Market actions"}, "⋯");
  const exportStatus = h("span", {class: "meta", role: "status"});
  const download = h("button", {onclick: async () => {
    download.disabled = true;
    try {
      const response = await fetch(`/api/markets/${id}/orderbook.csv`);
      const name = response.headers.get("Content-Disposition")?.match(/filename="([^"]+)"/)?.[1];
      if (!response.ok || !name) throw new Error("Couldn't export this order book.");
      const url = URL.createObjectURL(await response.blob());
      h("a", {href: url, download: name}).click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      menu.open = false;
      menuButton.focus();
      exportStatus.textContent = "Order book exported · no resting orders";
    } catch (e) { exportStatus.textContent = messageOf(e); }
    finally { download.disabled = false; }
  }}, "Export order book as CSV");
  const menu = h("details", {class: "actions", onfocusout: e => {
    if (!menu.contains((e as FocusEvent).relatedTarget as Node | null)) menu.open = false;
  }, onkeydown: e => {
    if ((e as KeyboardEvent).key === "Escape" && menu.open) {
      menu.open = false;
      menuButton.focus();
    }
  }}, menuButton, h("div", {class: "action-list"}, share, download));
  return h("div", null,
    h("div", {class: "head"}, h("h1", {class: "q"}, m.question), menu),
    h("p", {class: "sub"}, m.group && [h("a", {href: "#/g/" + m.group.id, style: "text-decoration:underline;text-underline-offset:3px"}, m.group.name), " · "],
      "By " + m.creator + " · " + cr(m.volume) + " cr volume · " +
      (m.status === "open" ? (isClosed(m) ? "closed " : "closes ") + when(m.closes_at) : m.status === "void" ? "voided" : "resolved"), " ", exportStatus),
    h("div", {class: "two detail"},
      h("div", {class: "stack"},
        h("div", {class: "card market-chart"}, graph),
        h("div", {class: "card"}, h("h2", null, "Order book"), h("p", {class: "meta"}, "Trades fill immediately against the automated market maker. There are no resting orders.")),
        m.description && h("div", {class: "card"}, h("h2", null, "Resolution criteria"), h("div", {class: "desc"}, m.description)),
        h("div", {class: "card"}, h("h2", null, "Recent trades"),
          trades.length ? h("table", null, trades.map(t => h("tr", null,
            h("td", null, t.name ?? "Anonymous"),
            h("td", null, t.shares > 0 ? "bought " : "sold ", h("span", {class: "tag " + t.side}, OUTCOME(m, t.side))),
            h("td", {class: "num"}, sh(Math.abs(t.shares)) + " sh"),
            h("td", {class: "num"}, cr(Math.abs(t.credits)) + " cr"))))
          : h("div", {class: "meta"}, "No trades yet.")), resolveCard),
      h("div", {class: "stack"},
        panel,
        m.outcomes.some(o => (position[o.id] ?? 0) > .005) && h("div", {class: "card"}, h("h2", null, "Your positions"),
          m.outcomes.filter(o => (position[o.id] ?? 0) > .005).map(o =>
            h("div", null, h("span", {class: "tag " + o.id}, o.name), " " + sh(position[o.id]!) + " shares"))))));
}

let fieldId = 0;
function field(labelText: string, input: HTMLElement, hint?: string): HTMLElement {
  input.id ||= "field-" + ++fieldId;
  const hintId = input.id + "-hint";
  if (hint) input.setAttribute("aria-describedby", hintId);
  return h("div", {class: "field"}, h("label", {for: input.id}, labelText), input,
    hint && h("div", {class: "hint", id: hintId}, hint));
}

function joinView(): HTMLElement {
  if (user) { location.hash = "#/"; return h("div"); }
  if (!myEmail) { location.replace("/login?next=/join"); return h("div"); }
  const name = h("input", {type: "text", autocomplete: "nickname", maxlength: "40"});
  const err = h("div", {class: "err"});
  return h("div", {class: "card narrow"}, h("form", {onsubmit: async e => {
    e.preventDefault();
    try { // someone who arrived by invite link goes back to it once they have a name
      user = (await api<{user: User}>("/join", {name: name.value})).user;
      const back = sessionStorage.getItem("afterJoin"); sessionStorage.removeItem("afterJoin");
      location.hash = "#" + (back || "/");
    }
    catch (ex) { err.textContent = messageOf(ex); }
  }},
    h("h1", {style: "margin-bottom:6px"}, "Join Cauldet"),
    h("p", {class: "sub"}, "Signed in as " + myEmail + "."),
    field("Display name", name, "Shown on the leaderboard and on your trades."),
    h("button", {class: "primary", style: "width:100%"}, "Join and get 1,000 credits"),
    err));
}

async function newMarketView(groupId?: string): Promise<HTMLElement> {
  if (!user) { location.replace(signInHref()); return h("div"); }
  const mine = (await api<{groups: Group[]}>("/groups")).groups.filter(g => g.is_member);
  const where = h("select", null, h("option", {value: ""}, "Everyone (campus-wide)"),
    mine.map(g => h("option", {value: g.id, selected: String(g.id) === groupId}, g.name + (g.is_private ? " (private)" : ""))));
  const q = h("input", {type: "text", required: true, maxlength: 300, placeholder: "Will the dining hall reopen before spring break?"});
  const d = h("textarea", {rows: "4", maxlength: "2000", placeholder: "Exactly what counts as YES, and what source settles it."});
  const def = new Date(Date.now() + 14 * 864e5 - new Date().getTimezoneOffset() * 6e4).toISOString().slice(0, 16);
  const c = h("input", {type: "datetime-local", value: def});
  const type = h("select", null, h("option", {value: "binary"}, "Binary · Yes or No"),
    h("option", {value: "multi"}, "Multiple outcomes"));
  const choices = h("fieldset", {class: "choices", hidden: true, disabled: true});
  const names = ["", "", ""];
  function drawChoices() {
    const edit = (i: number, target: number) => {
      if (target < 0 || target >= names.length) return;
      [names[i], names[target]] = [names[target]!, names[i]!];
      drawChoices();
      choices.querySelectorAll("input")[target]?.focus();
    };
    choices.replaceChildren(h("legend", null, "Outcomes"), ...names.map((name, i) => h("div", {class: "choice"},
      h("input", {type: "text", maxlength: 60, required: true, value: name, "aria-label": "Outcome " + (i + 1),
        oninput: e => { names[i] = (e.target as HTMLInputElement).value; }}),
      h("button", {type: "button", disabled: i === 0, onclick: () => edit(i, i - 1), "aria-label": "Move outcome " + (i + 1) + " up"}, "↑"),
      h("button", {type: "button", disabled: i === names.length - 1, onclick: () => edit(i, i + 1), "aria-label": "Move outcome " + (i + 1) + " down"}, "↓"),
      h("button", {type: "button", disabled: names.length <= 3, onclick: () => {
        names.splice(i, 1); drawChoices(); choices.querySelectorAll("input")[Math.min(i, names.length - 1)]?.focus();
      }, "aria-label": "Remove outcome " + (i + 1)}, "×"))),
      h("button", {type: "button", disabled: names.length >= MAX_OUTCOMES, onclick: () => {
        names.push(""); drawChoices(); choices.querySelectorAll("input")[names.length - 1]?.focus();
      }}, "Add outcome"));
  }
  drawChoices();
  type.addEventListener("change", () => {
    d.required = type.value === "multi";
    choices.hidden = choices.disabled = !d.required;
  });
  const err = h("div", {class: "err"});
  return h("div", {class: "wide"},
    h("h1", null, "New market"),
    h("p", {class: "sub"}, "Set a closing time and explain how one winning outcome will be determined."),
    h("form", {class: "card", onsubmit: async e => {
      e.preventDefault();
      try {
        const {id} = await api<{id: number}>("/markets", {question: q.value, description: d.value, closes_at: new Date(c.value).getTime() / 1000,
          group_id: where.value ? Number(where.value) : null, type: type.value, outcomes: type.value === "multi" ? names : undefined});
        location.hash = "#/m/" + id;
      } catch (ex) { err.textContent = messageOf(ex); }
    }},
      field("Question", q), field("Market type", type), choices, field("Resolution criteria", d), field("Trading closes", c),
      mine.length ? field("Who it's for", where, "Markets in a private group are visible to its members only.") : null,
      h("button", {class: "primary"}, "Create market"), err));
}

const amountText = (value: number): string => sh(value) + " cr";
const signedCredits = (value: number): string => (value > .005 ? "+" : "") + amountText(Math.abs(value) < .005 ? 0 : value);
const pnlClass = (value: number) => value > .005 ? "up" : value < -.005 ? "down" : "";

type Snapshot = {ts: number; value: number; pnl: number};
function performanceChart(points: Snapshot[], metric: "value" | "pnl"): HTMLElement {
  const money = (value: number) => metric === "pnl" ? signedCredits(value) : amountText(value);
  if (points.length < 2) return h("p", {class: "meta"},
    "Only one snapshot is available in this range. History grows as you revisit your portfolio.");
  const first = points[0]!, last = points.at(-1)!;
  const change = last[metric] - first[metric];
  const domain = points.map(p => p[metric]);
  const min = Math.min(...domain), max = Math.max(...domain);
  const span = Math.max(1, max - min), lower = min - span * .1, upper = max + span * .1;
  const x = (ts: number) => 63 + (ts - first.ts) / (last.ts - first.ts) * 529;
  const y = (v: number) => 172 - (v - lower) / (upper - lower) * 154;
  const svg = svgEl("svg", {viewBox: "0 0 612 200", width: "100%", role: "img",
    "aria-label": (metric === "value" ? "Portfolio value" : "Profit and loss") + " history"});
  for (const tick of [lower, (upper + lower) / 2, upper]) {
    svg.append(svgEl("line", {x1: 63, x2: 592, y1: y(tick), y2: y(tick), stroke: "var(--line)"}),
      svgEl("text", {x: 55, y: y(tick) + 4, "text-anchor": "end"}, sh(tick)));
  }
  svg.append(svgEl("polyline", {points: points.map(p => `${x(p.ts)},${y(p[metric])}`).join(" "),
    fill: "none", stroke: "var(--accent)", "stroke-width": 2, "stroke-linejoin": "round"}),
    svgEl("text", {x: 63, y: 193}, when(first.ts)),
    svgEl("text", {x: 592, y: 193, "text-anchor": "end"}, when(last.ts)));
  const marker = svgEl("circle", {cx: x(last.ts), cy: y(last[metric]), r: 4, fill: "var(--accent)"});
  svg.append(marker);
  const details = h("div", {class: "meta"});
  function select(index: number) {
    const point = points[index]!;
    const timestamp = new Date(point.ts * 1000).toLocaleString();
    marker.setAttribute("cx", String(x(point.ts)));
    marker.setAttribute("cy", String(y(point[metric])));
    details.textContent = timestamp + " · " + money(point[metric]);
    slider.value = String(index);
    slider.setAttribute("aria-valuetext", details.textContent);
  }
  const slider = h("input", {type: "range", min: 0, max: points.length - 1, step: 1, "aria-label": "Explore portfolio snapshots",
    oninput: e => select(Number((e.currentTarget as HTMLInputElement).value))});
  select(points.length - 1);
  svg.addEventListener("pointermove", e => {
    const rect = svg.getBoundingClientRect();
    const ts = first.ts + (((e.clientX - rect.left) / rect.width * 612) - 63) / 529 * (last.ts - first.ts);
    let index = points.findIndex(p => p.ts >= ts);
    if (index < 0) index = points.length - 1;
    if (index > 0 && ts - points[index - 1]!.ts < points[index]!.ts - ts) index--;
    select(index);
  });
  const percent = metric === "value" && first.value > 0 ? ` · ${(change / first.value * 100).toFixed(2)}%` : "";
  return h("div", null, h("p", {class: pnlClass(change)}, signedCredits(change) + percent), svg, slider, details);
}

function allocation(positions: Holding[], total: number): HTMLElement {
  if (total <= 0) return h("p", {class: "meta"}, "No open holdings to allocate.");
  let start = 0;
  const segments = positions.filter(position => position.value > 0).map((position, index) => {
    const share = 100 * position.value / total;
    const color = `hsl(${((position.market_id ?? index) * 137 + position.outcome_id.length * 17
      + (position.outcome_id.charCodeAt(position.outcome_id.length - 1) || 0) * 43) % 360} 47% 42%)`;
    const stop = `${color} ${start}% ${start + share}%`;
    start += share;
    return {position, color, stop, share};
  });
  const center = h("div", {class: "donut-center"}, amountText(total));
  const detail = h("p", {class: "meta allocation-detail", role: "status"}, "Select a holding to inspect its value.");
  return h("div", {class: "allocation"},
    h("div", {class: "donut", style: "background:conic-gradient(" + segments.map(s => s.stop).join(",") + ")", "aria-hidden": "true"}, center),
    detail,
    h("ul", {class: "allocation-legend"}, segments.map(({position, color, share}) =>
      h("li", null, h("button", {type: "button", onclick: () => {
        center.textContent = amountText(position.value);
        detail.textContent = position.question + " · " + position.outcome_name + " · " + amountText(position.value) + " · " + share.toFixed(2) + "%";
      }}, h("span", {class: "swatch", style: "background:" + color, "aria-hidden": "true"}),
      h("span", null, position.question + " · " + position.outcome_name), h("span", null, share.toFixed(1) + "%"))))));
}

async function portfolioView(): Promise<HTMLElement> {
  if (!user) { location.replace(signInHref()); return h("div"); }
  const portfolio = await api<{positions: Holding[]; balance: number; holdings: number; value: number;
    realized: number; unrealized: number; pnl: number; return_percent: number; other_credits: number; history: Snapshot[];
    transactions: {label: string | null; outcome_name: string | null; event: string; shares: number | null; credits: number; ts: number}[];
  }>("/portfolio");
  const open = portfolio.positions.filter(p => p.status === "open");
  const stat = (label: string, v: number, signed = false) => h("div", {class: "card"},
    h("div", {class: "meta"}, label), h("div", {class: "pct " + (signed ? pnlClass(v) : "")}, signed ? signedCredits(v) : amountText(v)));
  const graph = h("div");
  const ranges = [1, 7, 30, 70, Infinity];
  let range = 0;
  let metric: "value" | "pnl" = "value";
  const update = () => {
    const end = portfolio.history.at(-1)!.ts;
    graph.replaceChildren(performanceChart(portfolio.history.filter(p => p.ts >= end - ranges[range]! * 86400), metric));
  };
  update();
  return h("div", {class: "stack"},
    h("div", null, h("h1", null, "Portfolio"), h("p", {class: pnlClass(portfolio.pnl)},
      "All-time P&L " + signedCredits(portfolio.pnl) + " · " + portfolio.return_percent.toFixed(2) + "%")),
    h("div", {class: "stats"}, stat("Portfolio value", portfolio.value), stat("Available balance", portfolio.balance),
      stat("Holdings value", portfolio.holdings), stat("Realized P&L", portfolio.realized, true),
      stat("Unrealized P&L", portfolio.unrealized, true),
      Math.abs(portfolio.other_credits) > .005 && stat("Other credits", portfolio.other_credits, true)),
    h("div", {class: "two"},
      h("section", {class: "card"},
        h("h2", null, "Performance"),
        h("div", {class: "filters"},
          segmented("Performance range", ["1D", "1W", "1M", "10W", "All time"], index => { range = index; update(); }),
          segmented("Performance metric", ["Value", "P&L"], index => { metric = index === 0 ? "value" : "pnl"; update(); })),
        graph),
      h("section", {class: "card"}, h("h2", null, "Holdings allocation"), allocation(open, portfolio.holdings))),
    h("section", {class: "card"}, h("h2", null, "Open positions"),
      open.length ? h("table", null,
        h("tr", null, h("th", null, "Market / outcome"), h("th", {class: "num"}, "Shares"),
          h("th", {class: "num"}, "Value"), h("th", {class: "num"}, "P&L")),
        open.map(p => h("tr", null,
          h("td", null, p.market_id ? h("a", {href: "#/m/" + p.market_id}, p.question) : p.question,
            h("div", {class: "meta"}, p.outcome_name + " · " + pct(p.price))),
          h("td", {class: "num"}, sh(p.shares)), h("td", {class: "num"}, amountText(p.value)),
          h("td", {class: "num " + pnlClass(p.pnl)}, signedCredits(p.pnl)))))
      : h("p", {class: "meta"}, "No open positions.")),
    h("section", {class: "card"}, h("h2", null, "Open orders"),
      h("p", {class: "meta"}, "Trades execute immediately. Cauldet holds no open orders or reserved funds.")),
    h("section", {class: "card"}, h("h2", null, "Recent transactions"),
      portfolio.transactions.length ? h("table", null,
        h("tr", null, h("th", null, "Transaction"), h("th", {class: "num"}, "Date"), h("th", {class: "num"}, "Credits")),
        portfolio.transactions.map(t => h("tr", null,
          h("td", null, t.event + (t.shares === null ? "" : " " + sh(Math.abs(t.shares)) + " shares"),
            h("div", {class: "meta"}, (t.label ?? "Restricted market") + (t.outcome_name ? " · " + t.outcome_name : ""))),
          h("td", {class: "num"}, when(t.ts)), h("td", {class: "num " + pnlClass(t.credits)}, signedCredits(t.credits)))))
      : h("p", {class: "meta"}, "No trades or settlements yet.")));
}

async function leaderboardView(): Promise<HTMLElement> {
  const {leaderboard, start_balance} = await api<{leaderboard: Ranked[]; start_balance: number}>("/leaderboard");
  return h("div", {class: "wide"},
    h("h1", null, "Leaderboard"),
    h("p", {class: "sub"}, "Net worth is cash plus open positions at current prices."),
    h("div", {class: "card"}, rankTable(leaderboard, start_balance)));
}

// ---- settings ----
function settingsView(): HTMLElement {
  if (!user) { location.replace(signInHref()); return h("div"); }
  function preference(key: "notify" | "anonymous_mode", title: string, label: string, description: string) {
    const box = h("input", {type: "checkbox", checked: user?.[key]});
    const note = h("div", {class: "hint", role: "status"});
    box.addEventListener("change", async () => {
      box.disabled = true;
      try {
        user = (await api<{user: User}>("/settings", {[key]: box.checked})).user;
        note.textContent = "Saved.";
      } catch (e) { box.checked = !box.checked; note.textContent = messageOf(e); }
      finally { box.disabled = false; }
    });
    return h("section", {class: "card"}, h("h2", null, title), h("label", {class: "check"}, box, label),
      h("p", {class: "hint"}, description), note);
  }
  return h("div", {class: "wide stack"},
    h("div", null, h("h1", null, "Settings"), h("p", {class: "sub"}, user.name + " · " + myEmail)),
    preference("notify", "Email", "Email me about new markets and results",
      "Get updates for campus markets, your groups and markets you hold shares in."),
    preference("anonymous_mode", "Privacy", "Default to anonymous trading",
      "New trades default to anonymous and your account is hidden from leaderboards. Each trade can override this. Earlier trades keep their original visibility. Cauldet retains ownership for accounting and authorized administration."));
}

// ---- admin ----
async function adminView(): Promise<HTMLElement> {
  if (!user || !user.is_admin) { location.replace("#/"); return h("div"); }
  const {users, mail_ready} = await api<{users: Person[]; mail_ready: boolean}>("/admin/users");
  const mailNote = h("span", {class: "meta"}, mail_ready ? "Email is set up." : "Email isn't set up yet, so nothing is being sent.");
  const test: HTMLButtonElement = h("button", {onclick: async () => {
    test.disabled = true; mailNote.textContent = "Sending…";
    try { const r = await api<{to: string}>("/admin/test-email", {}); mailNote.textContent = "Sent to " + r.to + ". Check your inbox."; }
    catch (e) { mailNote.textContent = messageOf(e); }
    test.disabled = false;
  }}, "Send me a test email");
  const emails = users.map(u => u.email).join(", ");
  const copy: HTMLButtonElement = h("button", {onclick: async () => {
    try { await navigator.clipboard.writeText(emails); copy.textContent = "Copied"; } catch (e) { copy.textContent = "Couldn't copy"; }
  }}, "Copy all emails");
  return h("div", null,
    h("div", {class: "head"},
      h("div", null, h("h1", null, "People"),
        h("p", {class: "sub", style: "margin:0"}, users.length + " account" + (users.length === 1 ? "" : "s") + ". Only you can see this page.")),
      copy),
    h("div", {style: "display:flex;align-items:center;gap:16px;flex-wrap:wrap;margin:16px 0 20px"}, test, mailNote),
    h("div", {class: "card", style: "overflow-x:auto"}, h("table", null,
      h("tr", null, h("th", null, "Name"), h("th", null, "Email"), h("th", null, "Emails"), h("th", null, "Joined"), h("th", null, "Last trade"),
        h("th", {class: "num"}, "Trades"), h("th", {class: "num"}, "Groups"), h("th", {class: "num"}, "Cash"), h("th", {class: "num"}, "Net worth")),
      users.map(u => h("tr", null,
        h("td", {style: "font-weight:600;white-space:nowrap"}, u.name + (u.is_admin ? " (admin)" : "")),
        h("td", null, h("a", {href: "mailto:" + u.email, style: "text-decoration:underline;text-underline-offset:3px"}, u.email)),
        h("td", null, u.notify ? "on" : "off"),
        h("td", {style: "white-space:nowrap"}, when(u.created)),
        h("td", {style: "white-space:nowrap"}, u.last_trade ? when(u.last_trade) : "never"),
        h("td", {class: "num"}, u.trades), h("td", {class: "num"}, u.groups),
        h("td", {class: "num"}, cr(u.balance) + " cr"), h("td", {class: "num"}, cr(u.net_worth) + " cr"))))));
}

// ---- groups ----
async function groupsView(): Promise<HTMLElement> {
  const {groups} = await api<{groups: Group[]}>("/groups");
  const row = (g: Group) => h("a", {href: "#/g/" + g.id, class: "card mkt"},
    h("div", {class: "q"}, g.name),
    h("div", {class: "row"}, g.is_member && h("span", {class: "tag yes"}, "Member"), h("span", {class: "tag"}, GROUP_MODES[g.mode])),
    h("div", {class: "meta", style: "grid-area:m"}, g.description),
    h("div", {class: "meta"}, g.members + " member" + (g.members === 1 ? "" : "s") + " · " +
      g.markets + " market" + (g.markets === 1 ? "" : "s") + " · run by " + g.owner));
  return h("div", null,
    h("div", {class: "head"},
      h("div", null, h("h1", null, "Groups"),
        h("p", {class: "sub", style: "margin:0"}, "A group has its own markets and its own leaderboard. Anyone can start one.")),
      user && h("a", {href: "#/groups/new", class: "btn primary"}, "New group")),
    groups.length ? h("div", {class: "grid"}, groups.map(row))
      : h("div", {class: "card empty"}, "No groups yet. " + (user ? "Start the first one." : "Sign in with a CMU email to start one.")));
}

function accessFields(current: GroupMode, creating: boolean) {
  const mode = h("select", null, Object.entries(GROUP_MODES).map(([value, label]) =>
    h("option", {value, selected: value === current}, label)));
  const passcode = h("input", {type: "password", autocomplete: "new-password", minlength: 16, maxlength: 128});
  const passcodeField = field(creating ? "Passphrase" : "New passphrase", passcode,
    creating ? "Use at least 16 characters. Share it only with people you want to join." : "Leave blank to keep the current passphrase.");
  const update = () => {
    passcodeField.hidden = passcode.disabled = mode.value !== "passcode";
    passcode.required = !passcode.disabled && (creating || current !== "passcode");
  };
  mode.addEventListener("change", update);
  update();
  return {nodes: [field("Group access", mode), passcodeField], data: () => ({mode: mode.value, passcode: passcode.value || undefined})};
}

function newGroupView(): HTMLElement {
  if (!user) { location.replace(signInHref()); return h("div"); }
  const name = h("input", {type: "text", required: true, minlength: 2, maxlength: 60});
  const desc = h("textarea", {rows: 3, maxlength: 500});
  const access = accessFields("public", true);
  const err = h("div", {class: "err", role: "status"});
  return h("div", {class: "wide"},
    h("h1", null, "New group"),
    h("form", {class: "card", onsubmit: async e => {
      e.preventDefault();
      try {
        const {id} = await api<{id: number}>("/groups", {name: name.value, description: desc.value, ...access.data()});
        location.hash = "#/g/" + id;
      } catch (ex) { err.textContent = messageOf(ex); }
    }}, field("Group name", name), field("Description (optional)", desc), access.nodes,
    h("button", {class: "primary"}, "Create group"), err));
}

type GroupAccess = {mode: "private" | "passcode"; pending: boolean};

function restrictedGroupView(id: string, access: GroupAccess): HTMLElement {
  const passphrase = h("input", {type: "password", required: true, minlength: 16, maxlength: 128, autocomplete: "off"});
  const feedback = h("div", {class: "err", role: "status"});
  return h("form", {class: "card narrow", onsubmit: async e => {
    e.preventDefault();
    try {
      await api(`/groups/${id}/join`, access.mode === "passcode" ? {passcode: passphrase.value} : {});
      await render();
    } catch (error) { feedback.textContent = messageOf(error); }
  }}, h("h1", null, "Request group access"),
    access.mode === "passcode" && field("Passphrase", passphrase),
    access.pending ? h("p", {role: "status"}, "Your request is pending approval.")
      : h("button", {class: "primary"}, access.mode === "passcode" ? "Join group" : "Request membership"), feedback);
}

async function groupView(id: string): Promise<HTMLElement> {
  type Member = {user_id: number; name: string};
  const data = await api<{
    restricted?: GroupAccess; group: Group; markets: Market[]; leaderboard: Ranked[]; start_balance: number;
    members?: Member[]; requests?: Member[];
  }>("/groups/" + id);
  if (data.restricted) return restrictedGroupView(id, data.restricted);
  const {group: g, markets, leaderboard, start_balance} = data;
  const feedback = h("div", {class: "err", role: "status"});
  const act = async (path: string, body: unknown = {}) => {
    try { await api(`/groups/${id}/${path}`, body); await render(); }
    catch (e) { feedback.textContent = messageOf(e); }
  };
  const link = g.invite_code ? location.origin + "/i/" + g.invite_code : "";
  const copy = h("button", {type: "button", onclick: async () => {
    try { await navigator.clipboard.writeText(link); copy.textContent = "Copied"; }
    catch (e) { feedback.textContent = "Select and copy the invitation link."; }
  }}, "Copy link");
  const access = accessFields(g.mode, false);
  return h("div", null,
    h("div", {class: "head"},
      h("div", null, h("h1", null, g.name),
        h("p", {class: "sub"}, GROUP_MODES[g.mode] + " · " + g.members + (g.members === 1 ? " member" : " members")
          + (g.is_member ? " · Member" : ""))),
      g.is_member ? h("a", {href: "#/new/" + g.id, class: "btn primary"}, "New market")
        : user ? h("button", {class: "primary", onclick: () => act("join")}, "Join group")
        : h("a", {href: signInHref(), class: "btn primary"}, signInText() + " to join")),
    g.description && h("p", {class: "desc"}, g.description), feedback,
    h("div", {class: "two"},
      h("div", null, marketList(markets, "No open markets in this group.", true)),
      h("div", {class: "stack"},
        g.is_owner && h("form", {class: "card", onsubmit: e => { e.preventDefault(); return act("settings", access.data()); }},
          h("h2", null, "Manage access"), access.nodes, h("button", {class: "primary"}, "Save group access")),
        g.is_owner && (g.mode === "invite" || g.mode === "public") && h("section", {class: "card"},
          h("h2", null, "Invitation"),
          link && h("input", {type: "text", readonly: true, value: link, onfocus: e => (e.target as HTMLInputElement).select(), "aria-label": "Invite link"}),
          h("div", {class: "seg"},
            link && copy,
            h("button", {onclick: () => act("invite", {active: true})}, link ? "Replace link" : "Generate link"),
            link && h("button", {onclick: () => act("invite", {active: false})}, "Revoke link"))),
        g.is_owner && g.mode === "private" && h("section", {class: "card"}, h("h2", null, "Membership requests"),
          data.requests?.length ? data.requests.map(member => h("div", {class: "field"},
            h("strong", null, member.name), h("div", {class: "seg"},
              h("button", {onclick: () => act("members/" + member.user_id, {action: "approve"})}, "Approve"),
              h("button", {onclick: () => act("members/" + member.user_id, {action: "reject"})}, "Reject"))))
            : h("p", {class: "meta"}, "No pending requests.")),
        data.members && h("section", {class: "card"}, h("h2", null, "Members"), data.members.map(member =>
          h("div", {class: "head"}, h("span", null, member.name),
            member.user_id !== user?.id && h("button", {onclick: () => act("members/" + member.user_id, {action: "remove"})}, "Remove")))),
        h("div", {class: "card"}, h("h2", null, "Member rankings"), rankTable(leaderboard, start_balance)),
        g.is_member && !g.is_owner && h("button", {class: "link", onclick: () => {
          if (confirm("Leave " + g.name + "?")) void api(`/groups/${id}/leave`, {}).then(() => { location.hash = "#/groups"; })
            .catch(e => { feedback.textContent = messageOf(e); });
        }}, "Leave group"))));
}

async function inviteView(code: string): Promise<HTMLElement> {
  const {group: g} = await api<{group: {id: number; name: string | null; is_member: boolean}}>("/invites/" + code);
  if (g.is_member) { location.replace("#/g/" + g.id); return h("div"); }
  if (!user) sessionStorage.setItem("afterJoin", "/i/" + code);
  const err = h("div", {class: "err"});
  return h("div", {class: "card narrow"},
    h("p", {class: "meta", style: "margin:0 0 6px"}, "You're invited to join"),
    h("h1", null, g.name ?? "Private group invitation"),
    user ? h("button", {class: "primary", style: "width:100%", onclick: async () => {
        try { const r = await api<{id: number}>(`/invites/${code}/join`, {}); location.hash = "#/g/" + r.id; } catch (e) { err.textContent = messageOf(e); }
      }}, "Join group")
      : h("a", {href: myEmail ? "#/join" : "/login?next=/i/" + code, class: "btn primary", style: "width:100%"}, myEmail ? "Pick a display name first" : "Sign in with CMU email to join"),
    err);
}

// ---- router ----
let renderSeq = 0;
async function render(): Promise<void> {
  const seq = ++renderSeq;
  const route = location.hash.slice(1) || "/";
  renderBar();
  const app = byId("app");
  document.title = "Cauldet"; // a market page sets its own title once loaded
  let view: HTMLElement;
  try {
    const m = route.match(/^\/(m|g|new)\/(\d+)$/), inv = route.match(/^\/i\/(t[a-f0-9]{48}|[a-z]{16})$/);
    const [, kind, id = ""] = m ?? [];
    if (kind === "m") view = await marketView(id);
    else if (kind === "g") view = await groupView(id);
    else if (kind) view = await newMarketView(id);
    else if (inv) view = await inviteView(inv[1] ?? "");
    else if (route === "/groups") view = await groupsView();
    else if (route === "/admin") view = await adminView();
    else if (route === "/settings") view = settingsView();
    else if (route === "/groups/new") view = newGroupView();
    else if (route === "/join") view = joinView();
    else if (route === "/new") view = await newMarketView();
    else if (route === "/portfolio") view = await portfolioView();
    else if (route === "/leaderboard") view = await leaderboardView();
    else view = await marketsView();
  } catch (e) {
    view = h("div", {class: "card empty"}, messageOf(e));
  }
  if (seq === renderSeq) { app.replaceChildren(view); renderBar(); }
}

// Shared links look like /m/3; the page itself routes on the part after "#".
if (/^\/(m|g|i)\//.test(location.pathname)) history.replaceState(null, "", "/#" + location.pathname);
document.querySelector(".skip")?.addEventListener("click", event => {
  event.preventDefault();
  byId("app").focus();
});
window.addEventListener("hashchange", () => {
  byId("feedback").textContent = "";
  byId("app").replaceChildren(h("p", {class: "empty", role: "status"}, "Loading…"));
  void render().then(() => { byId("app").focus({preventScroll: true}); window.scrollTo(0, 0); });
});
(async () => {
  try { const r = await api<{user: User | null; email: string | null}>("/me"); user = r.user; myEmail = r.email; } catch (e) {}
  render();
})();
