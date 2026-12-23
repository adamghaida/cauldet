// The page's script: routing, views and the trade panel. Built into public/app.js (see `npm run build`).

// ---- what the API sends back (see src/worker.ts) ----
import {buyFill, MAX_OUTCOMES, sellFill, tradeLimits, type Outcome} from "../shared/lmsr";
type ListedOutcome = Outcome & {price: number};
type Role = "user" | "moderator" | "admin";
interface User { id: number; name: string; email: string; balance: number; is_admin: boolean; notify: boolean; anonymous_mode: boolean; role: Role; suspended: boolean; }
interface GroupRef { id: number; name: string; is_private: boolean; }
interface Market {
  linked_answers: boolean; parent_id: number | null;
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
type GroupMode = "public" | "private" | "invite";
const GROUP_MODES: Record<GroupMode, string> = {
  public: "Public", private: "Private (approval required)", invite: "Invite only",
};
interface Group {
  id: number; name: string; description: string; is_private: boolean; owner: string; members: number; markets: number;
  mode: GroupMode; is_member: boolean; is_owner?: boolean; invite_code?: string;
}
interface Person {
  id: number; name: string; email: string | null; is_admin: boolean; notify: boolean; created: number;
  role: Role; suspended: boolean; is_founder: boolean; is_me: boolean; is_configured: boolean;
  trades: number; last_trade: number | null; groups: number; balance: number; net_worth: number; limit_buys: number;
}
interface Profile { id: number; name: string; bio: string; class_year: number | null; major: string; has_avatar: boolean; }
type ProfileLink = Pick<Profile, "id" | "name">;
interface ProfilePage {
  profile: Profile; followers: ProfileLink[]; following: ProfileLink[]; is_following: boolean;
  reputation: {starting: number; score: number};
  reportable_markets: {id: number; question: string; reported: number | null; reviewed: number | null}[];
}
interface Activity {
  kind: "trade" | "market"; ts: number; market_id: number; question: string;
  person: ProfileLink & {has_avatar: boolean}; shares: number | null; outcome: string | null;
}

let user: User | null = null, myEmail: string | null = "";
let accountHasAvatar = false, avatarVersion = 0;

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
const signInHref = (): string => myEmail ? "/join" : "/login?next=" + encodeURIComponent(location.pathname);
const signInText = (): string => myEmail ? "Join" : "Sign in";
const avatarUrl = (id: number): string => "/api/profiles/" + id + "/avatar"
  + (id === user?.id && avatarVersion ? "?v=" + avatarVersion : "");

function avatar(name: string, src: string): HTMLElement {
  return src ? h("img", {class: "avatar", src, alt: ""})
    : h("span", {class: "avatar initials", "aria-hidden": "true"}, Array.from(name)[0]?.toLocaleUpperCase() ?? "");
}

// ---- header ----
function accountWidget(me: User): HTMLElement {
  const trigger = h("summary", {class: "btn account-name", "aria-label": `Account menu for ${me.name}`},
    avatar(me.name, accountHasAvatar ? avatarUrl(me.id) : ""), h("span", null, me.name));
  const widget = h("details", {class: "actions account-widget", onfocusout: e => {
    if (!widget.contains((e as FocusEvent).relatedTarget as Node | null)) widget.open = false;
  }, onkeydown: e => {
    if ((e as KeyboardEvent).key === "Escape" && widget.open) {
      widget.open = false;
      trigger.focus();
    }
  }}, trigger, h("div", {class: "action-list"},
    h("a", {class: "btn", href: "/u/" + me.id}, "View profile"),
    h("a", {class: "btn", href: "/portfolio"}, "Portfolio"),
    h("a", {class: "btn", href: "/settings"}, "Settings"),
    h("a", {class: "btn", href: "/logout"}, "Log out")));
  return widget;
}

function renderBar(): void {
  const route = location.pathname;
  const link = (href: string, text: string) => {
    const active = route === href || (href === "/people" && route === "/people/following");
    return h("a", {href, class: active ? "on" : "", "aria-current": active ? "page" : undefined}, text);
  };
  const themeControl = h("button", {type: "button", class: "theme-toggle", "aria-label": "Dark mode", onclick: () => {
    const theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem("cauldet-theme", theme); } catch {}
    updateThemeControl();
  }});
  function updateThemeControl() {
    const dark = document.documentElement.dataset.theme === "dark";
    themeControl.setAttribute("aria-pressed", String(dark));
    themeControl.title = dark ? "Switch to light mode" : "Switch to dark mode";
    themeControl.replaceChildren(svgEl("svg", {viewBox: "0 0 24 24", width: 18, height: 18,
      "aria-hidden": "true", fill: "none", stroke: "currentColor", "stroke-width": 1.8, "stroke-linecap": "round"},
      svgEl("path", {d: dark
        ? "M12 2v2m0 16v2M2 12h2m16 0h2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4m0-14.2-1.4 1.4M6.3 17.7l-1.4 1.4M16 12a4 4 0 1 0-8 0 4 4 0 0 0 8 0"
        : "M20.9 13.35A9 9 0 0 1 10.65 3.1a9 9 0 1 0 10.25 10.25Z"})));
  }
  updateThemeControl();
  byId("bar").replaceChildren(...flatten([
    h("a", {href: "/", class: "logo"}, "cauldet"),
    h("nav", null, link("/", "Markets"), link("/groups", "Groups"), link("/people", "People"), link("/leaderboard", "Leaderboard"),
      user && link("/portfolio", "Portfolio"), link("/faq", "FAQ"),
      user && user.role !== "user" && link("/admin", "Admin")),
    user
      ? h("div", {class: "who signed-in"}, h("span", {class: "bal"}, cr(user.balance) + " cr"),
          accountWidget(user), themeControl)
      : h("div", {class: "who"}, themeControl, h("a", {href: signInHref(), class: "btn primary"}, signInText()))]));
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
  return h("a", {href: "/m/" + m.id, class: "card mkt"},
    h("div", {class: "q"}, m.question),
    h("div", {class: "row"}, statusTag(m),
      m.status === "open" && (m.type === "multi" ? [...m.outcomes].sort((a, b) => b.price - a.price) : m.outcomes).slice(0, 3).map(o =>
        h("span", {class: "tag " + o.id}, o.name + " " + pct(o.price))),
      m.status === "open" && m.outcomes.length > 3 && h("span", {class: "meta"}, "+" + (m.outcomes.length - 3) + " outcomes")),
    h("div", {class: "meta"}, (m.group && !inGroup ? m.group.name + ", " : "") +
      cr(m.volume) + " cr volume, " + m.traders + " trader" + (m.traders === 1 ? "" : "s") +
      (m.status === "open" ? ", closes " + when(m.closes_at) : "")));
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
        h("td", null, i + 1), h("td", null, h("a", {class: "profile-link", href: "/u/" + r.id}, r.name)),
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
      user && h("a", {href: "/new", class: "btn primary"}, "New market")),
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

interface CommentRow {id: number; name: string | null; body: string; ts: number; can_delete: boolean;}

function discussion(path: string, comments: CommentRow[]): HTMLElement {
  const status = h("p", {class: "err", role: "status"});
  const input = h("textarea", {rows: 3, maxlength: 1000, required: true});
  const post = h("button", {type: "submit", class: "primary"}, "Post comment");
  return h("section", {class: "card stack"}, h("h2", null, "Discussion"),
    comments.length ? comments.map(comment => h("article", null,
      h("p", {class: "meta"}, comment.name ?? "Anonymous", " · ", when(comment.ts)),
      h("p", {class: "desc"}, comment.body),
      comment.can_delete && h("button", {type: "button", class: "link", onclick: async () => {
        if (!confirm("Delete this comment?")) return;
        try { await api(`/comments/${comment.id}/delete`, {}); void render(); }
        catch (e) { status.textContent = messageOf(e); }
      }}, "Delete"))) : h("p", {class: "meta"}, "No comments yet."),
    user ? h("form", {onsubmit: async e => {
      e.preventDefault();
      post.disabled = true;
      try { await api(path + "/comments", {body: input.value}); void render(); }
      catch (error) { status.textContent = messageOf(error); }
      finally { post.disabled = false; }
    }}, field("Add a comment", input), post) : h("a", {href: signInHref(), class: "profile-link"}, signInText() + " to comment"),
    status);
}

async function marketView(id: string): Promise<HTMLElement> {
  const path = "/markets/" + id;
  const {market: m, history, trades, position, available_balance, can_resolve, reputation_vote, children, parent, comments, can_add_submarket} = await api<{
    market: Market; history: PricePoint[]; trades: Trade[]; position: Position;
    available_balance: number | null; can_resolve: boolean; can_add_submarket: boolean;
    children: {id: number; name: string; price: number; status: string; outcome: string | null}[];
    parent: {id: number; question: string} | null; comments: CommentRow[];
    reputation_vote: {truthful: number | null; report_status: "pending" | "reviewed" | null} | null}>(path);
  document.title = m.question + " - Cauldet";
  if (user && available_balance !== null) user.balance = available_balance;
  const tradable = !m.linked_answers && m.status === "open" && !isClosed(m);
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
    // At the price limit a trade still fills, at the limit's flat price, without moving the market.
    const {buyCredits: fits, flatBuy} = tradeLimits(m.b, values, state.index);
    const canBuy = flatBuy || fits >= .01;
    const input = h("input", {type: "number", min: "0", step: "any", inputmode: "decimal",
      placeholder: state.action === "buy" ? "Credits to spend" : "Shares to sell"});
    const preview = h("div", {class: "preview", role: "status"}), err = h("div", {class: "err", role: "status"});
    const go = h("button", {class: "primary", style: "width:100%"}, state.action === "buy" ? "Buy " : "Sell ", outcome.name);
    const update = () => {
      const v = parseFloat(input.value);
      err.textContent = "";
      go.disabled = submitting || !Number.isFinite(v) || (state.action === "buy" ? v < 1 || v > me.balance || !canBuy
        : (v < .01 && v < held - 1e-9) || v > held + 1e-6);
      if (!Number.isFinite(v) || v <= 0) { preview.replaceChildren(); return; }
      if (state.action === "buy" && (v < 1 || v > me.balance)) {
        preview.textContent = v < 1 ? "Enter at least 1 credit." : "Amount exceeds your available balance.";
        return;
      }
      if (state.action === "sell" && ((v < .01 && v < held - 1e-9) || v > held + 1e-6)) {
        preview.textContent = v <= held + 1e-6 ? "Enter at least 0.01 shares, or sell all." : "Quantity exceeds your position.";
        return;
      }
      if (state.action === "buy") {
        if (!canBuy) { preview.replaceChildren(outcome.name + " is at the market price limit."); return; }
        const f = buyFill(m.b, values, state.index, v), onCurve = f.credits - f.flat;
        preview.replaceChildren(
          ...(f.flat > .005 ? [outcome.name + " is at 99%, the limit" + (onCurve > .005 ? " after the first " + cr(onCurve) + " cr" : "") +
            ", so the rest buys at 0.99 cr a share without moving the price. "]
            : f.credits < v - .005 ? ["Only ", h("b", null, cr(f.credits) + " cr"), " fits before " + outcome.name + " reaches the price limit. "] : []),
          "You get ", h("b", null, sh(f.shares) + " shares"), " at an average of " + (f.credits / f.shares).toFixed(2) +
          " cr. Pays ", h("b", null, cr(f.shares) + " cr"), " if " + outcome.name + ".");
      } else {
        const f = sellFill(m.b, values, state.index, Math.min(v, held));
        preview.replaceChildren(
          ...(f.flat > .005 ? [outcome.name + " is at 1%, the limit, so " + (f.moved > .005 ? "the last " + sh(f.flat) + " shares sell" : "these sell") +
            " at 0.01 cr each without moving the price. "] : []),
          "You receive ", h("b", null, sh(f.credits) + " cr"), " for " + sh(f.shares) + " shares.");
      }
    };
    input.addEventListener("input", update);
    const submit = async () => {
      if (submitting || go.disabled) return;
      submitting = go.disabled = true;
      try {
        const fill = await api<{shares: number; credits: number; balance: number; warning: string | null}>(`/markets/${id}/trade`,
          {side: outcome.id, action: state.action, amount: parseFloat(input.value), anonymous});
        if (fill.warning) alert(fill.warning); // leaning on bets at the 99% limit
        if (user) user.balance = fill.balance;
        byId("feedback").textContent = `${fill.shares > 0 ? "Bought" : "Sold"} ${sh(Math.abs(fill.shares))} ${outcome.name} shares for ${sh(Math.abs(fill.credits))} cr.`;
        if (location.pathname === "/m/" + id) void render();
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
        ? ["Balance: " + cr(me.balance) + " cr. ", canBuy && me.balance >= 1 && h("button", {class: "link",
            onclick: () => { input.value = String(Math.floor((flatBuy ? me.balance : Math.min(me.balance, fits)) * 100) / 100); update(); }}, "Max")]
        : [sh(held) + " " + outcome.name + " shares available. ",
           held > 0 && h("button", {class: "link", onclick: () => { input.value = String(held); update(); }}, "Sell all")]),
      preview, h("label", {class: "check"}, h("input", {type: "checkbox", checked: anonymous,
        onchange: e => { anonymous = (e.target as HTMLInputElement).checked; }}), "Trade anonymously"), go, err);
  }
  drawPanel();
  const rating = reputation_vote && settlementRating(path, reputation_vote.truthful, reputation_vote.report_status, !!m.group?.is_private);

  const resolutionStatus = h("p", {class: "err", role: "status"});
  let resolving = false;
  const settle = async (outcome: string) => {
    if (resolving) return;
    resolving = true;
    try {
      await api(`/markets/${id}/resolve`, {outcome});
      user = (await api<{user: User | null}>("/me")).user;
      void render();
    } catch (e) { resolutionStatus.textContent = messageOf(e); }
    finally { resolving = false; }
  };
  const resolveCard = can_resolve && m.status === "open" && h("section", {class: "card"},
    h("h2", null, "Settlement"),
    h("p", {class: "meta"}, "Settlement ends trading. Winning shares pay one credit each."),
    h("div", {class: "seg"}, (m.linked_answers
      ? children.filter(child => child.status === "open" || child.outcome === "yes").map(child => ({id: String(child.id), name: child.name}))
      : m.outcomes).map(o => h("button", {onclick: () => {
        if (confirm("Resolve this market " + o.name + "?")) void settle(o.id);
      }}, "Resolve " + o.name))),
    resolutionStatus);

  const submarketTitle = h("input", {type: "text", maxlength: 160, required: true});
  const submarketCriteria = h("textarea", {rows: 3, maxlength: 2000, required: true});
  const submarketStatus = h("p", {class: "err", role: "status"});
  const add = h("button", {class: "primary"}, "Create sub-market");
  const related = (children.length || can_add_submarket) && h("section", {class: "card stack"},
    h("h2", null, m.linked_answers ? "Linked answers" : "Sub-markets"),
    children.map(child => h("div", {class: "head"},
      h("a", {class: "profile-link", href: "/m/" + child.id}, child.name),
      h("span", {class: "tag"}, child.status === "resolved" ? "Resolved " + child.outcome : "Yes " + pct(child.price)))),
    can_add_submarket && h("details", {class: "disclosure"}, h("summary", null, "Add sub-market"),
      h("form", {onsubmit: async e => {
        e.preventDefault();
        add.disabled = true;
        try {
          const result = await api<{id: number}>(path + "/submarkets",
            {question: submarketTitle.value, description: submarketCriteria.value});
          go("/m/" + result.id);
        } catch (error) { submarketStatus.textContent = messageOf(error); }
        finally { add.disabled = false; }
      }}, field("Question", submarketTitle), field("Resolution criteria", submarketCriteria), add, submarketStatus)));
  const shareUrl = location.origin + "/m/" + m.id;
  const share: HTMLButtonElement = h("button", {class: "link", onclick: async () => {
    const line = m.status === "void" ? "Voided" : m.status === "resolved" ? "Resolved " + OUTCOME(m) : m.type === "binary" ? pct(m.outcomes[0]!.price) + " chance of Yes" : m.outcomes.length + " outcomes";
    try {
      if (typeof navigator.share === "function") await navigator.share({title: m.question, text: m.question + " (" + line + ")", url: shareUrl});
      else { await navigator.clipboard.writeText(shareUrl); share.textContent = "Link copied"; setTimeout(() => share.textContent = "Share", 2000); }
    } catch (e) { if (!(e instanceof Error && e.name === "AbortError")) prompt("Copy this link:", shareUrl); }
  }}, "Share");
  return h("div", null,
    parent && h("p", null, h("a", {class: "profile-link", href: "/m/" + parent.id}, parent.question)),
    h("div", {class: "head"}, h("h1", {class: "q"}, m.question), share),
    h("p", {class: "sub"}, m.group && [h("a", {href: "/g/" + m.group.id, style: "text-decoration:underline;text-underline-offset:3px"}, m.group.name), ", "],
      (m.group ? "by " : "By ") + m.creator + ", " + cr(m.volume) + " cr volume, " +
      (m.status === "open" ? (isClosed(m) ? "closed " : "closes ") + when(m.closes_at) : m.status === "void" ? "voided" : "resolved")),
    h("div", {class: "two detail"},
      h("div", {class: "stack"},
        !m.linked_answers && h("div", {class: "card market-chart"}, graph), related,
        m.description && h("div", {class: "card"}, h("h2", null, "Resolution criteria"), h("div", {class: "desc"}, m.description)),
        h("div", {class: "card"}, h("h2", null, "Recent trades"),
          trades.length ? h("table", null, trades.map(t => h("tr", null,
            h("td", null, t.name ?? "Anonymous"),
            h("td", null, t.shares > 0 ? "bought " : "sold ", h("span", {class: "tag " + t.side}, OUTCOME(m, t.side))),
            h("td", {class: "num"}, sh(Math.abs(t.shares)) + " sh"),
            h("td", {class: "num"}, sh(Math.abs(t.credits)) + " cr"))))
          : h("div", {class: "meta"}, "No trades yet.")), rating, resolveCard, discussion(path, comments)),
      h("div", {class: "stack"},
        !m.linked_answers && panel,
        m.outcomes.some(o => (position[o.id] ?? 0) > .005) && h("div", {class: "card"}, h("h2", null, "Your positions"),
          m.outcomes.filter(o => (position[o.id] ?? 0) > .005).map(o =>
            h("div", null, h("span", {class: "tag " + o.id}, o.name), " " + sh(position[o.id]!) + " shares"))))));
}

function settlementRating(path: string, saved: number | null, reportState: "pending" | "reviewed" | null, isPrivate: boolean) {
  const status = h("p", {class: "hint", role: "status"}, saved === null ? "" :
    saved ? "You voted accurate." : "You voted inaccurate.");
  const explanation = h("textarea", {required: true, minlength: 10, maxlength: 1000, rows: 3});
  const email = h("input", {type: "checkbox"});
  const reportFeedback = h("p", {class: "hint", role: "status"}, reportState === "reviewed" ? "Admin reviewed your report." :
    reportState === "pending" ? "Your report is awaiting admin review." : "");
  const submit = h("button", {type: "submit", class: "primary"}, "Submit report");
  const reportForm = h("form", {onsubmit: async e => {
    e.preventDefault();
    submit.disabled = true;
    try {
      const result = await api<{email: "not_requested" | "recently_requested" | "unavailable" | "sent"}>(
        path + "/settlement-report", {reason: explanation.value, email_admin: email.checked});
      reportForm.hidden = true;
      reportFeedback.textContent = "Report saved in the admin queue." + ({
        not_requested: "", recently_requested: " An email was already requested for this market in the last hour.",
        unavailable: " An email could not be sent.", sent: " Admin email sent.",
      })[result.email];
    } catch (e) { reportFeedback.textContent = messageOf(e); }
    finally { submit.disabled = false; }
  }}, field("What was resolved incorrectly?", explanation, "Explain which criteria or evidence the settlement missed."),
  h("p", {class: "hint"}, "Only site admins can see your report. You can also send them an email notification."),
  h("label", {class: "check"}, email, "Email the admin"), submit);
  const report = h("details", {class: "disclosure", hidden: saved !== 0, open: saved === 0 && reportState === null}, h("summary", null, "Report incorrect settlement"),
    reportState === null && reportForm, reportFeedback);
  const buttons = [true, false].map(truthful => h("button", {type: "button", onclick: async () => {
    for (const button of buttons) button.disabled = true;
    try {
      await api(path + "/reputation-vote", {truthful});
      controls.replaceChildren();
      status.textContent = truthful ? "You voted accurate." : "You voted inaccurate.";
      report.hidden = truthful;
      report.open = !truthful;
      if (!truthful) explanation.focus();
    } catch (e) {
      status.textContent = messageOf(e);
      for (const button of buttons) button.disabled = false;
    }
  }}, truthful ? "Accurate" : "Inaccurate"));
  const controls = h("div", {class: "seg"}, saved === null && buttons);
  return h("section", {class: "card"}, h("h2", null, "Rate this settlement"),
    saved === null && h("p", {class: "meta"}, "Did the settlement follow the published criteria and available evidence? You can vote once." +
      (isPrivate ? "" : " Your vote counts toward the creator’s reputation.")),
    controls, status, report);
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
  if (user) { go("/"); return h("div"); }
  if (!myEmail) { location.replace("/login?next=/join"); return h("div"); }
  const name = h("input", {type: "text", autocomplete: "nickname", maxlength: "40"});
  const err = h("div", {class: "err"});
  return h("div", {class: "card narrow"}, h("form", {onsubmit: async e => {
    e.preventDefault();
    try { // someone who arrived by invite link goes back to it once they have a name
      user = (await api<{user: User}>("/join", {name: name.value})).user;
      const back = sessionStorage.getItem("afterJoin"); sessionStorage.removeItem("afterJoin");
      go(back || "/");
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
  const type = h("select", null, h("option", {value: "binary"}, "Yes or No"),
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
  const create = h("button", {class: "primary"}, "Create market");
  return h("div", {class: "wide"},
    h("h1", null, "New market"),
    h("p", {class: "sub"}, "Set a closing time and explain how one winning outcome will be determined."),
    h("form", {class: "card", onsubmit: async e => {
      e.preventDefault();
      if (create.disabled) return;
      create.disabled = true;
      try {
        const {id} = await api<{id: number}>("/markets", {question: q.value, description: d.value, closes_at: new Date(c.value).getTime() / 1000,
          group_id: where.value ? Number(where.value) : null, type: type.value, outcomes: type.value === "multi" ? names : undefined});
        go("/m/" + id);
      } catch (ex) { err.textContent = messageOf(ex); create.disabled = false; }
    }},
      field("Question", q), field("Market type", type), choices, field("Resolution criteria", d), field("Trading closes", c),
      mine.length ? field("Who it's for", where, "Markets in a private group are visible to its members only.") : null,
      create, err));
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
    details.textContent = timestamp + ", " + money(point[metric]);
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
  const percent = metric === "value" && first.value > 0 ? ` (${(change / first.value * 100).toFixed(2)}%)` : "";
  return h("div", null, h("p", {class: pnlClass(change)}, signedCredits(change) + percent), svg, slider, details);
}

function allocation(positions: Holding[], total: number): HTMLElement {
  if (total <= 0) return h("p", {class: "meta"}, "No open holdings to allocate.");
  let start = 0;
  const segments = positions.filter(position => position.value > 0).map((position, index) => {
    const share = 100 * position.value / total;
    const color = `hsl(${((position.market_id ?? index) * 137 + position.outcome_id.length * 17
      + (position.outcome_id.charCodeAt(position.outcome_id.length - 1) || 0) * 43) % 360} 47% var(--allocation-lightness))`;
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
        detail.textContent = `${position.question} (${position.outcome_name}) ${amountText(position.value)}, ${share.toFixed(2)}%`;
      }}, h("span", {class: "swatch", style: "background:" + color, "aria-hidden": "true"}),
      h("span", null, `${position.question} (${position.outcome_name})`), h("span", null, share.toFixed(1) + "%"))))));
}

async function portfolioView(): Promise<HTMLElement> {
  if (!user) { location.replace(signInHref()); return h("div"); }
  const portfolio = await api<{positions: Holding[]; balance: number; holdings: number; value: number;
    realized: number; unrealized: number; pnl: number; return_percent: number; other_credits: number; history: Snapshot[];
    transactions: {label: string | null; outcome_name: string | null; event: string; shares: number | null; credits: number; ts: number}[];
  }>("/portfolio");
  if (user) user.balance = portfolio.balance;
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
      "All-time P&L " + signedCredits(portfolio.pnl) + " (" + portfolio.return_percent.toFixed(2) + "%)")),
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
          h("td", null, p.market_id ? h("a", {href: "/m/" + p.market_id}, p.question) : p.question,
            h("div", {class: "meta"}, p.outcome_name + " (" + pct(p.price) + ")")),
          h("td", {class: "num"}, sh(p.shares)), h("td", {class: "num"}, amountText(p.value)),
          h("td", {class: "num " + pnlClass(p.pnl)}, signedCredits(p.pnl)))))
      : h("p", {class: "meta"}, "No open positions.")),
    h("section", {class: "card"}, h("h2", null, "Recent transactions"),
      portfolio.transactions.length ? h("table", null,
        h("tr", null, h("th", null, "Transaction"), h("th", {class: "num"}, "Date"), h("th", {class: "num"}, "Credits")),
        portfolio.transactions.map(t => h("tr", null,
          h("td", null, t.event + (t.shares === null ? "" : " " + sh(Math.abs(t.shares)) + " shares"),
            h("div", {class: "meta"}, (t.label ?? "Restricted market") + (t.outcome_name ? " (" + t.outcome_name + ")" : ""))),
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

function personLink(person: ProfileLink): HTMLAnchorElement {
  return h("a", {class: "profile-link", href: "/u/" + person.id}, person.name);
}

function reputationReport(reportable_markets: ProfilePage["reportable_markets"]) {
  const reviews = h("ul", {class: "reputation-reports"});
  const markets = h("select", {required: true});
  const reason = h("textarea", {required: true, minlength: 10, maxlength: 1000, rows: 3});
  const status = h("p", {class: "hint", role: "status"});
  const submit = h("button", {type: "submit"}, "Send report");
  const form = h("form", {onsubmit: async e => {
    e.preventDefault();
    submit.disabled = true;
    const market = reportable_markets.find(m => String(m.id) === markets.value && m.reported === null);
    if (!market) { submit.disabled = false; return; }
    try {
      await api(`/markets/${market.id}/reputation-report`, {reason: reason.value});
      market.reported = Date.now() / 1000;
      reason.value = "";
      drawReports();
      status.textContent = "Report sent for admin review.";
    } catch (e) { status.textContent = messageOf(e); }
    finally { submit.disabled = false; }
  }}, field("Market", markets), field("What makes you suspect coordinated voting?", reason), submit);
  function drawReports() {
    const choices = reportable_markets.filter(m => m.reported === null);
    markets.replaceChildren(...choices.map(m => h("option", {value: m.id}, m.question)));
    form.hidden = choices.length === 0;
    reviews.replaceChildren(...reportable_markets.filter(m => m.reported !== null).map(m =>
      h("li", null, h("a", {class: "profile-link", href: "/m/" + m.id}, m.question),
        h("span", {class: "meta"}, m.reviewed ? "Reviewed" : "Awaiting review"))));
    reviews.hidden = !reviews.childElementCount;
  }
  drawReports();
  return h("details", {class: "disclosure reputation-report"}, h("summary", null, "Report suspected vote brigading"),
      h("p", {class: "meta"}, "Reports go to the site admin. Sending one does not change your score."),
      !reportable_markets.length && h("p", {class: "meta"}, "You can report a settled public market you created that received an inaccurate vote."),
      form, reviews, status);
}

async function peopleView(following: boolean): Promise<HTMLElement> {
  if (following && !user) {
    return h("div", {class: "wide"}, h("h1", null, "People"),
      h("a", {href: signInHref(), class: "btn primary"}, signInText() + " to follow people"));
  }
  const {activity} = await api<{activity: Activity[]}>("/people/" + (following ? "following" : "recent"));
  const chat = peopleChat();
  return h("div", null, h("h1", null, "People"),
    h("div", {class: "seg people-controls"},
      user && [
      h("a", {class: "btn" + (following ? "" : " on"), href: "/people", "aria-current": following ? undefined : "page"}, "Recent activity"),
      h("a", {class: "btn" + (following ? " on" : ""), href: "/people/following", "aria-current": following ? "page" : undefined}, "Following")],
      h("button", {class: "chat-shortcut", type: "button", onclick: () => {
        chat.focus({preventScroll: true});
        chat.scrollIntoView({block: "start"});
      }}, "Go to chat")),
    h("div", {class: "two people-layout"},
    h("section", {"aria-label": following ? "Following" : "Recent activity"},
    activity.length ? h("ul", {class: "card activity-list"}, activity.map(event =>
      h("li", null, avatar(event.person.name, event.person.has_avatar ? avatarUrl(event.person.id) : ""),
        h("div", null, h("p", null, personLink(event.person), event.shares === null ? " created " :
          ` ${event.shares > 0 ? "bought" : "sold"} ${sh(Math.abs(event.shares))} ${event.outcome} shares on `,
          h("a", {href: "/m/" + event.market_id, class: "activity-market"}, event.question)),
        h("time", {class: "meta", datetime: new Date(event.ts * 1000).toISOString()}, when(event.ts))))))
      : h("p", {class: "card meta"}, following ? "Follow someone from their profile to see their activity here." : "No recent activity.")),
    chat));
}

function peopleChat(): HTMLElement {
  const panel = h("aside", {class: "card chat-panel", tabindex: -1, "aria-labelledby": "people-chat-title"},
    h("h2", {id: "people-chat-title"}, "Chat"));
  if (!user) {
    panel.append(h("a", {class: "btn", href: signInHref()}, signInText() + " to chat"));
    return panel;
  }
  const roomSelect = h("select", null, h("option", {value: "general"}, "General"));
  const log = h("ol", {class: "chat-log", tabindex: 0, "aria-label": "Chat messages"});
  const composer = h("textarea", {rows: 2, maxlength: 1000, required: true});
  const send = h("button", {class: "primary", type: "submit", disabled: true}, "Send");
  const status = h("p", {class: "hint", role: "status"});
  const drafts = new Map<string, string>();
  let room = "general", request = 0, displayed = "", ready = false, sending = false;

  function updateComposer() {
    composer.disabled = !ready || sending;
    send.disabled = composer.disabled || !composer.value.trim();
    roomSelect.disabled = sending;
  }
  async function refresh(scrollToEnd = false) {
    const seq = ++request;
    try {
      const {messages} = await api<{messages: {id: number; message: string; ts: number; own: number; name: string | null}[]}>
        ("/chat/" + room);
      if (seq !== request) return;
      const snapshot = JSON.stringify(messages);
      if (snapshot !== displayed) {
        const atEnd = scrollToEnd || !displayed || log.scrollHeight - log.scrollTop - log.clientHeight < 32;
        const items = messages.map(message => {
          const time = new Date(message.ts * 1000);
          return h("li", {class: "chat-message"}, h("div", {class: "chat-message-heading"},
            h("strong", null, message.own ? "You" : message.name ?? "Anonymous"),
            h("time", {class: "meta", datetime: time.toISOString()}, time.toLocaleString(undefined, {dateStyle: "short", timeStyle: "short"}))),
          h("p", {class: "desc"}, message.message));
        });
        log.replaceChildren(...(items.length ? items : [h("li", {class: "meta"}, "No messages yet.")]));
        displayed = snapshot;
        if (atEnd) log.scrollTop = log.scrollHeight;
      }
      if (!ready) status.textContent = "";
      ready = true;
    } catch (e) {
      if (seq !== request) return;
      ready = false;
      displayed = "";
      log.replaceChildren();
      status.textContent = messageOf(e);
    }
    updateComposer();
  }
  async function poll() {
    if (!panel.isConnected) return;
    if (!document.hidden && !sending) await refresh();
    window.setTimeout(poll, 5000);
  }
  roomSelect.addEventListener("change", () => {
    drafts.set(room, composer.value);
    room = roomSelect.value;
    composer.value = drafts.get(room) ?? "";
    displayed = "";
    ready = false;
    log.replaceChildren();
    status.textContent = "Loading messages…";
    updateComposer();
    void refresh(true);
  });
  composer.addEventListener("input", updateComposer);
  panel.append(field("Chat room", roomSelect), log, status, h("form", {onsubmit: async e => {
    e.preventDefault();
    const message = composer.value.trim();
    if (!ready || sending || !message) return;
    sending = true;
    updateComposer();
    try {
      await api("/chat/" + room, {message});
      composer.value = "";
      status.textContent = "Message sent.";
      await refresh(true);
    } catch (e) { status.textContent = messageOf(e); }
    finally { sending = false; updateComposer(); }
  }}, field("Message", composer), send));
  void api<{groups: Group[]}>("/groups").then(({groups}) => {
    const rooms = groups.filter(group => group.is_member);
    if (rooms.length) roomSelect.append(h("optgroup", {label: "Group chats"},
      rooms.map(group => h("option", {value: group.id}, group.name))));
  }).catch(e => { status.textContent = messageOf(e); });
  updateComposer();
  status.textContent = "Loading messages…";
  void refresh(true);
  window.setTimeout(poll, 5000);
  return panel;
}

// ---- settings ----
async function resizeProfilePhoto(file: File): Promise<string> {
  if (file.size > 15_000_000) throw new Error("Choose a photo under 15 MB.");
  const picture = await createImageBitmap(file);
  try {
    const canvas = h("canvas", {width: 256, height: 256});
    const context = canvas.getContext("2d");
    if (!context) throw new Error("This browser couldn't prepare the photo.");
    const size = Math.min(picture.width, picture.height);
    context.fillStyle = "white";
    context.fillRect(0, 0, 256, 256);
    context.drawImage(picture, (picture.width - size) / 2, (picture.height - size) / 2, size, size, 0, 0, 256, 256);
    const image = canvas.toDataURL("image/jpeg", .8);
    return image.length <= 60_000 ? image : canvas.toDataURL("image/jpeg", .55);
  } finally {
    picture.close();
  }
}

function profileEditor(profile: Profile): HTMLElement {
  const bio = h("textarea", {rows: 3, maxlength: 400}, profile.bio);
  const year = h("input", {type: "number", min: 1900, max: 2200, step: 1, inputmode: "numeric", value: profile.class_year});
  const major = h("input", {type: "text", maxlength: 80, value: profile.major});
  const fileInput = h("input", {type: "file", accept: "image/*"});
  const note = h("p", {class: "hint", role: "status"});
  const preview = h("div", {class: "avatar-preview"});
  const save = h("button", {type: "submit", class: "primary"}, "Save profile");
  let pendingPhoto: string | null | undefined;
  const remove = h("button", {type: "button", onclick: () => {
    pendingPhoto = null;
    fileInput.value = "";
    refreshPhoto();
    note.textContent = "Save your profile to remove the photo.";
  }}, "Remove photo");
  function refreshPhoto() {
    const src = pendingPhoto === undefined ? (profile.has_avatar ? avatarUrl(profile.id) : "") : pendingPhoto ?? "";
    preview.replaceChildren(avatar(profile.name, src));
    remove.hidden = !src;
  }
  refreshPhoto();
  fileInput.addEventListener("change", async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    save.disabled = remove.disabled = fileInput.disabled = true;
    note.textContent = "Preparing photo…";
    try {
      const image = await resizeProfilePhoto(file);
      if (!image.startsWith("data:image/jpeg;base64,") || image.length - image.indexOf(",") - 1 > 60_000) {
        throw new Error("Choose a smaller profile photo.");
      }
      pendingPhoto = image;
      refreshPhoto();
      note.textContent = "Photo ready to save.";
    } catch (e) {
      fileInput.value = "";
      note.textContent = messageOf(e);
    } finally {
      save.disabled = remove.disabled = fileInput.disabled = false;
    }
  });
  const fields = h("fieldset", {class: "profile-fields"},
    h("div", {class: "profile-photo"}, preview, field("Profile photo", fileInput), remove),
    field("Bio", bio), field("Class year", year), field("Major", major), save);
  return h("form", {class: "card", onsubmit: async e => {
    e.preventDefault();
    if (fields.disabled || save.disabled) return;
    fields.disabled = true;
    try {
      const saved = await api<{profile: Profile}>("/profile", {
        bio: bio.value, class_year: year.value === "" ? null : year.valueAsNumber, major: major.value,
        avatar: pendingPhoto?.split(",")[1] ?? pendingPhoto,
      });
      if (pendingPhoto !== undefined) avatarVersion++;
      profile = saved.profile;
      pendingPhoto = undefined;
      fileInput.value = "";
      if (user?.id === profile.id) {
        accountHasAvatar = profile.has_avatar;
        renderBar();
      }
      refreshPhoto();
      note.textContent = "Profile saved.";
    } catch (error) { note.textContent = messageOf(error); }
    finally { fields.disabled = false; }
  }},
  h("div", {class: "head"}, h("h2", null, "Profile"), h("a", {class: "profile-link", href: "/u/" + profile.id}, "View profile")),
  h("p", {class: "hint"}, "People can see these details on your profile when anonymous mode is off."),
  fields, note);
}

async function profileView(id: string): Promise<HTMLElement> {
  const path = "/profiles/" + id;
  let page = await api<ProfilePage>(path);
  const {profile} = page;
  const ownProfile = profile.id === user?.id;
  const connections = h("div", {class: "profile-connections"});
  const status = h("p", {class: "hint", role: "status"});
  const button = h("button", {type: "button", onclick: async () => {
    button.disabled = true;
    try {
      page = await api<ProfilePage>(path + "/follow", {following: !page.is_following});
      drawConnections();
      status.textContent = page.is_following ? "Following " + profile.name + "." : "Unfollowed " + profile.name + ".";
    } catch (e) { status.textContent = messageOf(e); }
    finally { button.disabled = false; }
  }});
  function drawConnections() {
    button.textContent = page.is_following ? "Unfollow" : "Follow";
    connections.replaceChildren(...([
      [page.followers.length + (page.followers.length === 1 ? " follower" : " followers"), page.followers],
      [page.following.length + " following", page.following],
    ] as const).map(([label, people]) => h("details", {class: "disclosure"}, h("summary", null, label), people.length
      ? h("ul", null, people.map(person => h("li", null, personLink(person))))
      : h("p", {class: "meta"}, "No people to show."))));
  }
  drawConnections();
  const {starting, score} = page.reputation;
  const heartState = score <= 0 ? "empty" : score <= starting / 2 ? "broken" : "full";
  const heart = {empty: "🖤", broken: "💔", full: "❤️"}[heartState];
  const explanation = h("p", {id: "reputation-explanation", class: "meta reputation-explanation", hidden: true},
    `Everyone starts at ${starting} points. On settled public markets, traders’ accurate votes add a point and inaccurate votes subtract one.`);
  const help = h("button", {type: "button", class: "reputation-help", "aria-label": "How reputation is calculated",
    "aria-expanded": "false", "aria-controls": explanation.id, onclick: () => {
      explanation.hidden = !explanation.hidden;
      help.setAttribute("aria-expanded", String(!explanation.hidden));
    }}, h("span", {"aria-hidden": "true"}, "?"));
  return h("article", {class: "profile-layout"},
    h("div", {class: "profile-main"},
      h("div", {class: "profile-heading"}, avatar(profile.name, profile.has_avatar ? avatarUrl(profile.id) : ""),
        h("div", null, h("h1", null, profile.name),
          (profile.class_year || profile.major) && h("p", {class: "meta"},
            [profile.major, profile.class_year && "Class of " + profile.class_year].filter(Boolean).join(", ")))),
      ownProfile ? h("a", {class: "btn", href: "/settings"}, "Edit profile") :
        user ? button : h("a", {class: "btn", href: signInHref()}, signInText() + " to follow"),
      status,
      profile.bio && h("section", {class: "profile-section"}, h("h2", null, "Bio"), h("p", {class: "desc"}, profile.bio)),
      h("section", {class: "profile-section"}, h("h2", null, "Connections"), connections)),
    h("aside", {class: "profile-sidebar", "aria-label": "Settlement reputation"},
      h("section", {class: "card reputation-panel"}, h("h2", null, "Settlement reputation"),
        h("div", {class: "reputation-score"}, h("div", {class: "reputation-value"},
          h("span", null, h("strong", null, score.toLocaleString()), h("span", {class: "meta"}, " points")), help),
          h("button", {type: "button", class: "reputation-heart", "data-heart": heartState, "aria-label": "Shake reputation heart",
            onclick: e => {
              if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
              (e.currentTarget as HTMLElement).classList.add("shaking");
            },
            onanimationend: e => (e.currentTarget as HTMLElement).classList.remove("shaking")}, h("span", {"aria-hidden": "true"}, heart))), explanation),
      ownProfile && reputationReport(page.reportable_markets)));
}

async function settingsView(): Promise<HTMLElement> {
  if (!user) { location.replace(signInHref()); return h("div"); }
  const {profile} = await api<{profile: Profile}>("/profiles/" + user.id);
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
    h("div", null, h("h1", null, "Settings"), h("p", {class: "sub"}, user.name + (myEmail ? " (" + myEmail + ")" : ""))),
    profileEditor(profile),
    preference("notify", "Email", "Email me about new markets and results",
      "Get updates for campus markets, your groups and markets you hold shares in."),
    preference("anonymous_mode", "Privacy", "Default to anonymous trading",
      "New trades default to anonymous. Your profile, follows, activity in People, and leaderboard entry are hidden. Each trade can override its attribution on the market page. Cauldet retains ownership for accounting and authorized administration."));
}

// ---- admin dashboard: for moderators and admins ----
// A moderator keeps the place tidy; an admin can also do whatever moves credits or power.
interface AdminMarket {
  id: number; question: string; description: string; status: string; outcome: string | null; closes_at: number; multi: number;
  several: number; parent_id: number | null; answer: string | null; creator: string; group_name: string | null; trades: number; volume: number;
}
interface AdminData {
  my_role: Role;
  counts: {users: number; suspended: number; open_markets: number; resolved_markets: number; trades: number; comments: number; credits: number};
  markets: AdminMarket[];
  traders: {market_id: number; user_id: number; name: string; trades: number; spent: number}[];
  comments: {id: number; market_id: number; question: string; user_id: number; name: string; body: string; ts: number}[];
  chat: {id: number; user_id: number; name: string; body: string; ts: number}[];
  log: {id: number; actor: string; action: string; target: string; detail: string; ts: number}[];
}
let adminTab = "People";

async function adminView(): Promise<HTMLElement> {
  if (!user || user.role === "user") { location.replace("/"); return h("div"); }
  const isAdminRole = user.role === "admin";
  // The report queues are an admin's to review; a moderator doesn't load them.
  type Vote = {id: number; question: string; name: string; reason: string; created: number; negative_votes: number};
  type Dispute = {id: number; market_id: number; question: string; name: string; reason: string; created: number; outcome: string; criteria: string};
  const [d, {users, mail_ready, limit_buy_warn}, {reports}, {reports: disputes}] = await Promise.all([
    api<AdminData>("/admin/overview"),
    api<{users: Person[]; mail_ready: boolean; limit_buy_warn: number}>("/admin/users"),
    isAdminRole ? api<{reports: Vote[]}>("/admin/reputation-reports") : Promise.resolve<{reports: Vote[]}>({reports: []}),
    isAdminRole ? api<{reports: Dispute[]}>("/admin/settlement-reports") : Promise.resolve<{reports: Dispute[]}>({reports: []}),
  ]);
  // Runs an action, then redraws the dashboard with what changed.
  const act = async (path: string, body: unknown) => { try { await api(path, body); void render(); } catch (e) { alert(messageOf(e)); } };
  const disputeStatus = h("p", {class: "hint", role: "status"});
  const emptyDisputes = h("p", {class: "meta", hidden: !!disputes.length}, "No settlement reports awaiting review.");
  const disputeList = h("div", {class: "stack"}, disputes.map(dispute => {
    const review = h("button", {type: "button", onclick: async () => {
      review.disabled = true;
      try {
        await api(`/admin/settlement-reports/${dispute.id}/review`, {});
        entry.remove();
        emptyDisputes.hidden = disputeList.childElementCount > 0;
        disputeStatus.textContent = "Settlement report marked reviewed.";
      } catch (e) { disputeStatus.textContent = messageOf(e); review.disabled = false; }
    }}, "Mark reviewed");
    const entry = h("article", null, h("a", {class: "profile-link", href: "/m/" + dispute.market_id}, dispute.question),
      h("p", {class: "meta"}, dispute.name + ", " + when(dispute.created) + ", settled as " + dispute.outcome),
      dispute.criteria && h("p", {class: "desc"}, "Resolution criteria: " + dispute.criteria),
      h("p", {class: "desc"}, dispute.reason), review);
    return entry;
  }));
  const reportStatus = h("p", {class: "hint", role: "status"});
  const reportList = h("div", {class: "stack"});
  function drawReports() {
    reportList.replaceChildren(...(reports.length ? reports.map(report => {
      const button = h("button", {type: "button", onclick: async () => {
        button.disabled = true;
        try {
          await api(`/admin/reputation-reports/${report.id}/review`, {});
          reports.splice(reports.indexOf(report), 1);
          drawReports();
          reportStatus.textContent = "Report marked reviewed.";
        } catch (e) { reportStatus.textContent = messageOf(e); button.disabled = false; }
      }}, "Mark reviewed");
      return h("article", null, h("a", {class: "profile-link", href: "/m/" + report.id}, report.question),
        h("p", {class: "meta"}, `${report.name}, ${when(report.created)}, ${report.negative_votes} inaccurate ${report.negative_votes === 1 ? "vote" : "votes"}`),
        h("p", {class: "desc"}, report.reason), button);
    }) : [h("p", {class: "meta"}, "No reports awaiting review.")]));
  }
  drawReports();
  const mailNote = h("span", {class: "meta"}, mail_ready ? "Email is set up." : "Email isn't set up yet, so nothing is being sent.");
  const test: HTMLButtonElement = h("button", {onclick: async () => {
    test.disabled = true; mailNote.textContent = "Sending…";
    try { const r = await api<{to: string}>("/admin/test-email", {}); mailNote.textContent = "Sent to " + r.to + ". Check your inbox."; }
    catch (e) { mailNote.textContent = messageOf(e); }
    test.disabled = false;
  }}, "Send me a test email");
  const emails = users.map(u => u.email).filter(Boolean).join(", ");
  const copy: HTMLButtonElement = h("button", {onclick: async () => {
    try { await navigator.clipboard.writeText(emails); copy.textContent = "Copied"; } catch (e) { copy.textContent = "Couldn't copy"; }
  }}, "Copy all emails");

  // ---- people: roles and suspension ----
  const roleCell = (x: Person): Kid => {
    const fixed = x.is_founder ? " (founder)" : x.is_me ? " (you)" : x.is_configured ? " (by setting)" : "";
    if (!isAdminRole || fixed) return x.role + fixed;
    const pick: HTMLSelectElement = h("select", {style: "width:auto;min-height:0;padding:4px 8px", "aria-label": "Role for " + x.name, onchange: () => {
      const label = pick.value === "user" ? "an ordinary account" : pick.value === "admin" ? "an admin" : "a moderator";
      if (confirm("Make " + x.name + " " + label + "?")) void act(`/admin/users/${x.id}/role`, {role: pick.value}); else pick.value = x.role;
    }}, (["user", "moderator", "admin"] as Role[]).map(r => h("option", {value: r, selected: r === x.role}, r)));
    return pick;
  };
  const suspendCell = (x: Person): Kid => {
    if (x.is_me || x.is_founder || (!isAdminRole && x.role !== "user")) return x.suspended ? "suspended" : "";
    return h("button", {class: "link", type: "button", onclick: () => {
      if (x.suspended) { void act(`/admin/users/${x.id}/suspend`, {suspended: false}); return; }
      const reason = prompt("Suspend " + x.name + "? They can still look, but not trade, post or create.\nReason (for the log):");
      if (reason !== null) void act(`/admin/users/${x.id}/suspend`, {suspended: true, reason});
    }}, x.suspended ? "Lift suspension" : "Suspend");
  };
  const peoplePanel = () => [
    isAdminRole && h("div", {style: "display:flex;align-items:center;gap:16px;flex-wrap:wrap;margin:0 0 20px"}, copy, test, mailNote),
    h("div", {class: "card", style: "overflow-x:auto"}, h("table", null,
      h("tr", null, h("th", null, "Name"), isAdminRole && h("th", null, "Email"), h("th", null, "Role"), h("th", null, ""), h("th", null, "Joined"),
        h("th", null, "Last trade"), h("th", {class: "num"}, "Trades"),
        h("th", {class: "num", title: "Credits spent this week on buys at the 99% price limit"}, "Limit buys, 7d"), h("th", {class: "num"}, "Cash"), h("th", {class: "num"}, "Net worth")),
      users.map(u => h("tr", {style: u.suspended ? "color:var(--muted)" : ""},
        h("td", {style: "font-weight:600;white-space:nowrap"}, personLink(u)),
        isAdminRole && h("td", null, u.email && h("a", {href: "mailto:" + u.email, style: "text-decoration:underline;text-underline-offset:3px"}, u.email)),
        h("td", {style: "white-space:nowrap"}, roleCell(u)), h("td", {style: "white-space:nowrap"}, suspendCell(u)),
        h("td", {style: "white-space:nowrap"}, when(u.created)),
        h("td", {style: "white-space:nowrap"}, u.last_trade ? when(u.last_trade) : "never"),
        h("td", {class: "num"}, u.trades),
        h("td", {class: "num" + (u.limit_buys > limit_buy_warn ? " down" : ""), style: u.limit_buys > limit_buy_warn ? "font-weight:600" : ""},
          u.limit_buys > .5 ? cr(u.limit_buys) + " cr" : "0"),
        h("td", {class: "num"}, cr(u.balance) + " cr"), h("td", {class: "num"}, cr(u.net_worth) + " cr")))))];

  // ---- markets: fix wording, cancel, undo one person's trades ----
  let editing: number | null = null;
  const marketsBox = h("div");
  const editor = (m: AdminMarket): HTMLElement => {
    const q = h("input", {type: "text", value: m.parent_id == null ? m.question : m.answer ?? ""});
    const desc = h("textarea", {rows: "3", maxlength: "2000"}); desc.value = m.description;
    const closes = h("input", {type: "datetime-local", value: new Date(m.closes_at * 1000 - new Date().getTimezoneOffset() * 6e4).toISOString().slice(0, 16)});
    const traders = d.traders.filter(t => t.market_id === m.id);
    return h("div", {style: "padding:16px 0"},
      field(m.parent_id == null ? "Question" : "Name", q), field("Resolution criteria", desc),
      m.parent_id == null && field("Trading closes", closes),
      h("div", {style: "display:flex;gap:12px;margin-top:12px"},
        h("button", {class: "primary", type: "button", onclick: () => void act(`/admin/markets/${m.id}/edit`, m.parent_id == null
          ? {question: q.value, description: desc.value, closes_at: new Date(closes.value).getTime() / 1000}
          : {answer: q.value, description: desc.value})}, "Save"),
        h("button", {type: "button", onclick: () => { editing = null; drawMarkets(); }}, "Close")),
      isAdminRole && m.status === "open" && traders.length > 0 && [h("h2", {style: "margin:20px 0 4px"}, "Undo one person's trades"),
        h("p", {class: "hint", style: "margin:0 0 6px"}, "Returns what they put in, removes their holding, and takes their effect out of the price."),
        traders.map(t => h("div", {style: "display:flex;justify-content:space-between;align-items:center;gap:12px;padding:6px 0"},
          h("span", null, personLink({id: t.user_id, name: t.name}), ", " + t.trades + " trade" + (t.trades === 1 ? "" : "s") + ", " + cr(t.spent) + " cr in"),
          h("button", {class: "link", type: "button", onclick: () => {
            if (confirm("Undo all of " + t.name + "'s trades in this market and return " + cr(t.spent) + " credits? This can't be reversed."))
              void act(`/admin/markets/${m.id}/undo-trades`, {user_id: t.user_id});
          }}, "Undo")))]);
  };
  function drawMarkets(): void {
    marketsBox.replaceChildren(...flatten([h("div", {class: "card", style: "overflow-x:auto"}, h("table", null,
      h("tr", null, h("th", null, "Market"), h("th", null, "By"), h("th", null, "Status"), h("th", {class: "num"}, "Trades"), h("th", {class: "num"}, "Volume"), h("th", null, "")),
      d.markets.map(m => {
        const canCancel = m.status === "open" && (isAdminRole || m.trades === 0);
        return [h("tr", null,
          h("td", {style: m.parent_id != null ? "padding-left:24px" : "font-weight:600"},
            h("a", {class: "profile-link", href: "/m/" + m.id}, m.parent_id != null ? "↳ " + m.answer : m.question),
            m.group_name && h("span", {class: "meta"}, ", " + m.group_name), !!m.several && h("span", {class: "meta"}, ", several outcomes")),
          h("td", {style: "white-space:nowrap"}, m.creator),
          h("td", {style: "white-space:nowrap"}, m.multi ? "" : m.status === "open" ? (m.closes_at * 1000 <= Date.now() ? "closed" : "open") : m.status + " " + (m.outcome ?? "").toUpperCase()),
          h("td", {class: "num"}, m.multi ? "" : m.trades), h("td", {class: "num"}, m.multi ? "" : cr(m.volume) + " cr"),
          h("td", {style: "white-space:nowrap;text-align:right"},
            h("button", {class: "link", type: "button", onclick: () => { editing = editing === m.id ? null : m.id; drawMarkets(); }}, "Edit"),
            canCancel && [" ", h("button", {class: "link", type: "button", onclick: () => {
              const reason = prompt((m.trades ? "Cancel this market and refund all " + m.trades + " trades?" : "Remove this market?") +
                " It is deleted along with anything under it, and can't be brought back.\nReason (for the log):");
              if (reason !== null) void act(`/admin/markets/${m.id}/cancel`, {reason});
            }}, m.trades ? "Cancel and refund" : "Remove")])),
          editing === m.id && h("tr", null, h("td", {colspan: "6"}, editor(m)))];
      })))]));
  }
  drawMarkets();

  // ---- comments, the general chat room, and the log ----
  const post = (who: ProfileLink, where: Kid, body: string, ts: number, remove: () => void): HTMLElement => h("article", null,
    h("p", {class: "meta", style: "display:flex;justify-content:space-between;gap:12px;margin:0"},
      h("span", null, personLink(who), where), h("span", null, when(ts) + " ", h("button", {class: "link", type: "button", onclick: remove}, "Delete"))),
    h("p", {class: "desc", style: "margin:4px 0 0"}, body));
  const commentsPanel = () => [
    h("section", {class: "card"}, h("h2", null, "Comments on markets"), h("div", {class: "stack"}, d.comments.length
      ? d.comments.map(c => post({id: c.user_id, name: c.name}, [" on ", h("a", {class: "profile-link", href: "/m/" + c.market_id}, c.question)], c.body, c.ts,
          () => { if (confirm("Delete this comment?")) void act(`/comments/${c.id}/delete`, {}); }))
      : h("p", {class: "meta"}, "No comments yet."))),
    h("section", {class: "card"}, h("h2", null, "General chat"), h("div", {class: "stack"}, d.chat.length
      ? d.chat.map(c => post({id: c.user_id, name: c.name}, null, c.body, c.ts,
          () => { if (confirm("Delete this message?")) void act(`/admin/chat/${c.id}/delete`, {}); }))
      : h("p", {class: "meta"}, "No messages yet.")))];
  const reportsPanel = () => [
    h("section", {class: "card"}, h("h2", null, "Settlement reports"), disputeList, emptyDisputes, disputeStatus),
    h("section", {class: "card"}, h("h2", null, "Reputation reports"), reportList, reportStatus)];
  const logPanel = () => h("div", {class: "card", style: "overflow-x:auto"}, d.log.length ? h("table", null,
    h("tr", null, h("th", null, "When"), h("th", null, "Who"), h("th", null, "Did"), h("th", null, "Detail")),
    d.log.map(l => h("tr", null, h("td", {style: "white-space:nowrap"}, when(l.ts)), h("td", {style: "white-space:nowrap;font-weight:600"}, l.actor),
      h("td", null, l.action + " " + l.target), h("td", {class: "meta"}, l.detail))))
    : h("p", {class: "meta"}, "Nothing yet. Every action taken here is recorded."));

  const panels: Record<string, () => Kid> = {People: peoplePanel, Markets: () => marketsBox, Comments: commentsPanel,
    ...(isAdminRole ? {Reports: reportsPanel} : {}), Log: logPanel};
  if (!(adminTab in panels)) adminTab = "People";
  const body = h("div");
  const tabs = h("div", {class: "tabs", role: "group", "aria-label": "Admin sections", style: "margin-bottom:var(--space-4)"},
    Object.keys(panels).map(name => h("button", {type: "button", "aria-pressed": String(name === adminTab), onclick: () => show(name)},
      name + (name === "Reports" && reports.length + disputes.length ? " (" + (reports.length + disputes.length) + ")" : ""))));
  function show(name: string): void {
    adminTab = name;
    [...tabs.children].forEach((b, n) => b.setAttribute("aria-pressed", String(Object.keys(panels)[n] === name)));
    body.replaceChildren(...flatten([panels[name]!()]));
  }
  show(adminTab);
  const c = d.counts;
  const stat = (label: string, value: string) => h("div", {class: "card"}, h("div", {class: "meta"}, label), h("div", {class: "pct"}, value));
  return h("div", null,
    h("div", {class: "head"}, h("div", null, h("h1", null, "Admin"),
      h("p", {class: "sub", style: "margin:0"}, isAdminRole ? "You're an admin: you can do everything here, including roles and anything that moves credits."
        : "You're a moderator: you can delete comments and chat messages, fix market wording, remove markets nobody has traded, and suspend accounts."))),
    h("div", {class: "stats"}, stat("People" + (c.suspended ? ", " + c.suspended + " suspended" : ""), String(c.users)),
      stat("Open markets, " + c.resolved_markets + " settled", String(c.open_markets)), stat("Trades", String(c.trades))),
    tabs, body);
}

// ---- groups ----
async function groupsView(): Promise<HTMLElement> {
  const {groups} = await api<{groups: Group[]}>("/groups");
  const row = (g: Group) => h("a", {href: "/g/" + g.id, class: "card mkt"},
    h("div", {class: "q"}, g.name),
    h("div", {class: "row"}, g.is_member && h("span", {class: "tag yes"}, "Member"), h("span", {class: "tag"}, GROUP_MODES[g.mode])),
    h("div", {class: "meta", style: "grid-area:m"}, g.description),
    h("div", {class: "meta"}, g.members + " member" + (g.members === 1 ? "" : "s") + ", " +
      g.markets + " market" + (g.markets === 1 ? "" : "s") + ", run by " + g.owner));
  return h("div", null,
    h("div", {class: "head"},
      h("div", null, h("h1", null, "Groups"),
        h("p", {class: "sub", style: "margin:0"}, "A group has its own markets and its own leaderboard. Anyone can start one.")),
      user && h("a", {href: "/groups/new", class: "btn primary"}, "New group")),
    groups.length ? h("div", {class: "grid"}, groups.map(row))
      : h("div", {class: "card empty"}, "No groups yet. " + (user ? "Start the first one." : "Sign in with a CMU email to start one.")));
}

function groupAccessSelect(current: GroupMode) {
  return h("select", null, Object.entries(GROUP_MODES).map(([value, label]) =>
    h("option", {value, selected: value === current}, label)));
}

function newGroupView(): HTMLElement {
  if (!user) { location.replace(signInHref()); return h("div"); }
  const name = h("input", {type: "text", required: true, minlength: 2, maxlength: 60});
  const desc = h("textarea", {rows: 3, maxlength: 500});
  const access = groupAccessSelect("public");
  const err = h("div", {class: "err", role: "status"});
  return h("div", {class: "wide"},
    h("h1", null, "New group"),
    h("form", {class: "card", onsubmit: async e => {
      e.preventDefault();
      try {
        const {id} = await api<{id: number}>("/groups", {name: name.value, description: desc.value, mode: access.value});
        go("/g/" + id);
      } catch (ex) { err.textContent = messageOf(ex); }
    }}, field("Group name", name), field("Description (optional)", desc), field("Group access", access),
    h("button", {class: "primary"}, "Create group"), err));
}

type GroupAccess = {mode: "private"; pending: boolean};

function restrictedGroupView(id: string, access: GroupAccess): HTMLElement {
  const feedback = h("div", {class: "err", role: "status"});
  return h("form", {class: "card narrow", onsubmit: async e => {
    e.preventDefault();
    try {
      await api(`/groups/${id}/join`, {});
      await render();
    } catch (error) { feedback.textContent = messageOf(error); }
  }}, h("h1", null, "Request group access"),
    access.pending ? h("p", {role: "status"}, "Your request is pending approval.")
      : h("button", {class: "primary"}, "Request membership"), feedback);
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
  const access = groupAccessSelect(g.mode);
  return h("div", null,
    h("div", {class: "head"},
      h("div", null, h("h1", null, g.name),
        h("p", {class: "sub"}, GROUP_MODES[g.mode] + ", " + g.members + (g.members === 1 ? " member" : " members")
          + (g.is_member ? ". You’re a member." : ""))),
      g.is_member ? h("a", {href: "/new/" + g.id, class: "btn primary"}, "New market")
        : user ? h("button", {class: "primary", onclick: () => act("join")}, "Join group")
        : h("a", {href: signInHref(), class: "btn primary"}, signInText() + " to join")),
    g.description && h("p", {class: "desc"}, g.description), feedback,
    h("div", {class: "two"},
      h("div", null, marketList(markets, "No open markets in this group.", true)),
      h("div", {class: "stack"},
        g.is_owner && h("form", {class: "card", onsubmit: e => { e.preventDefault(); return act("settings", {mode: access.value}); }},
          h("h2", null, "Manage access"), field("Group access", access), h("button", {class: "primary"}, "Save group access")),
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
          if (confirm("Leave " + g.name + "?")) void api(`/groups/${id}/leave`, {}).then(() => { go("/groups"); })
            .catch(e => { feedback.textContent = messageOf(e); });
        }}, "Leave group"))));
}

async function inviteView(code: string): Promise<HTMLElement> {
  const {group: g} = await api<{group: {id: number; name: string | null; is_member: boolean}}>("/invites/" + code);
  if (g.is_member) { location.replace("/g/" + g.id); return h("div"); }
  if (!user) sessionStorage.setItem("afterJoin", "/i/" + code);
  const err = h("div", {class: "err"});
  return h("div", {class: "card narrow"},
    h("p", {class: "meta", style: "margin:0 0 6px"}, "You're invited to join"),
    h("h1", null, g.name ?? "Private group invitation"),
    user ? h("button", {class: "primary", style: "width:100%", onclick: async () => {
        try { const r = await api<{id: number}>(`/invites/${code}/join`, {}); go("/g/" + r.id); } catch (e) { err.textContent = messageOf(e); }
      }}, "Join group")
      : h("a", {href: myEmail ? "/join" : "/login?next=/i/" + code, class: "btn primary", style: "width:100%"}, myEmail ? "Pick a display name first" : "Sign in with CMU email to join"),
    err);
}

// ---- router ----
let renderSeq = 0;
async function render(): Promise<void> {
  const seq = ++renderSeq;
  const route = location.pathname;
  renderBar();
  const app = byId("app");
  document.title = "Cauldet"; // a market page sets its own title once loaded
  let view: HTMLElement;
  try {
    const m = route.match(/^\/(m|g|new|u)\/(\d+)$/), inv = route.match(/^\/i\/(t[a-f0-9]{48}|[a-z]{16})$/);
    const [, kind, id = ""] = m ?? [];
    if (kind === "m") view = await marketView(id);
    else if (kind === "g") view = await groupView(id);
    else if (kind === "u") view = await profileView(id);
    else if (kind) view = await newMarketView(id);
    else if (inv) view = await inviteView(inv[1] ?? "");
    else if (route === "/groups") view = await groupsView();
    else if (route === "/people" || route === "/people/following") view = await peopleView(route === "/people/following");
    else if (route === "/admin") view = await adminView();
    else if (route === "/settings") view = await settingsView();
    else if (route === "/groups/new") view = newGroupView();
    else if (route === "/join") view = joinView();
    else if (route === "/new") view = await newMarketView();
    else if (route === "/faq") view = h("div", null, (byId("faq-page") as HTMLTemplateElement).content.cloneNode(true));
    else if (route === "/portfolio") view = await portfolioView();
    else if (route === "/leaderboard") view = await leaderboardView();
    else view = await marketsView();
  } catch (e) {
    view = h("div", {class: "card empty"}, messageOf(e));
  }
  if (seq === renderSeq) { app.replaceChildren(view); renderBar(); }
}

// Old shared links used a hash route.
function fromHash() {
  if (/^#\/(?!\/)[a-z0-9/]*$/.test(location.hash)) history.replaceState(null, "", location.hash.slice(1));
}
function navigate() {
  fromHash();
  byId("feedback").textContent = "";
  byId("app").replaceChildren(h("p", {class: "empty", role: "status"}, "Loading…"));
  void render().then(() => { byId("app").focus({preventScroll: true}); window.scrollTo(0, 0); });
}
function go(path: string) {
  history.pushState(null, "", path);
  navigate();
}
fromHash();
document.querySelector(".skip")?.addEventListener("click", event => {
  event.preventDefault();
  byId("app").focus();
});
window.addEventListener("hashchange", navigate);
window.addEventListener("popstate", navigate);
document.addEventListener("click", e => {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const a = e.target instanceof Element ? e.target.closest("a") : null;
  const href = a?.getAttribute("href") ?? "";
  if (!a || a.target || !href.startsWith("/") || href.startsWith("//")
      || /^\/(login|logout|api|og|unsubscribe)(\/|\?|$)/.test(href)) return;
  e.preventDefault();
  go(href);
});
(async () => {
  try {
    const r = await api<{user: User | null; email: string | null; has_avatar: boolean}>("/me");
    user = r.user; myEmail = r.email; accountHasAvatar = r.has_avatar;
  } catch (e) {}
  render();
})();
