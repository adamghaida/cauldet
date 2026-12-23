// The page's script: routing, views and the trade panel. Built into public/app.js (see `npm run build`).

// ---- what the API sends back (see src/worker.ts) ----
type Side = "yes" | "no";
interface User { id: number; name: string; email: string; balance: number; is_admin: boolean; notify: boolean; }
interface GroupRef { id: number; name: string; is_private: boolean; }
interface Market {
  id: number; question: string; description: string; creator: string; status: "open" | "resolved"; outcome: Side | null;
  closes_at: number; created: number; b: number; q_yes: number; q_no: number; p_yes: number; volume: number; traders: number;
  group: GroupRef | null;
  /** A question with several answers: `answers` lists them, most likely first. It isn't traded itself. */
  multi: boolean; answers?: Answer[];
  /** For an answer: its own text, and the question it belongs to. */
  answer: string | null; parent_id: number | null;
}
interface Answer { id: number; answer: string; p_yes: number; status: "open" | "resolved"; outcome: Side | null; }
interface PricePoint { ts: number; p: number; }
interface Trade { name: string; side: Side; shares: number; credits: number; ts: number; }
interface Position { yes: number; no: number; }
interface Comment { id: number; name: string; body: string; ts: number; holds: Side | null; can_delete: boolean; }
interface Holding extends Position { market_id: number; question: string; status: "open" | "resolved"; outcome: Side | null; p_yes: number; value: number; }
interface Ranked { id: number; name: string; balance: number; net_worth: number; }
interface Group {
  id: number; name: string; description: string; is_private: boolean; owner: string; members: number; markets: number;
  is_member: boolean; is_owner?: boolean; invite_code?: string;
}
interface Person {
  id: number; name: string; email: string; is_admin: boolean; notify: boolean; created: number;
  trades: number; last_trade: number | null; groups: number; balance: number; net_worth: number; limit_buys: number;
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
    // Links are written "#/m/3" in this file and come out as plain "/m/3": that is the address a
    // chat app can preview (it never sees anything after a "#").
    else if (k === "href" && typeof v === "string" && v.startsWith("#/")) el.setAttribute(k, v.slice(1));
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
// "just now", "5m ago", "3h ago", "2d ago", then the date.
function ago(ts: number): string {
  const s = Date.now() / 1000 - ts;
  return s < 60 ? "just now" : s < 3600 ? Math.floor(s / 60) + "m ago" : s < 86400 ? Math.floor(s / 3600) + "h ago"
    : s < 7 * 86400 ? Math.floor(s / 86400) + "d ago" : when(ts);
}
const isClosed = (m: Market): boolean => m.status === "open" && m.closes_at * 1000 <= Date.now();

// ---- LMSR, mirrored from the server for trade previews ----
function cost(b: number, q1: number, q2: number): number { const a = q1 / b, c = q2 / b, m = Math.max(a, c); return b * (m + Math.log(Math.exp(a - m) + Math.exp(c - m))); }
function sharesFor(b: number, qSide: number, qOther: number, credits: number): number { const m = (cost(b, qSide, qOther) + credits) / b; return b * (m + Math.log1p(-Math.exp(qOther / b - m))) - qSide; }

const OUTCOME = (m: {outcome: Side | null}): string => (m.outcome ?? "").toUpperCase();

function statusTag(m: Market): HTMLElement | null {
  if (m.multi) return m.status === "resolved" ? h("span", {class: "tag yes"}, "Resolved") : isClosed(m) ? h("span", {class: "tag closed"}, "Closed, awaiting resolution") : null;
  if (m.status === "resolved") return h("span", {class: "tag " + m.outcome}, "Resolved " + OUTCOME(m));
  if (isClosed(m)) return h("span", {class: "tag closed"}, "Closed, awaiting resolution");
  return null;
}

// Where "Sign in" goes: CMU sign-in for a visitor, the display-name step for someone signed in.
const signInHref = (): string => myEmail ? "/join" : "/login?next=" + encodeURIComponent(location.pathname);

// Moves to another page of the site without reloading it. Sign-in is a real page load.
function go(to: string, replace = false): void {
  if (to.startsWith("/login")) { location.replace(to); return; }
  history[replace ? "replaceState" : "pushState"](null, "", to);
  window.scrollTo(0, 0);
  render();
}
const signInText = (): string => myEmail ? "Join" : "Sign in";

// ---- header ----
function renderBar(): void {
  const route = location.pathname;
  const link = (href: string, text: string) => h("a", {href: "#" + href, class: route === href ? "on" : ""}, text);
  byId("bar").replaceChildren(...flatten([
    h("a", {href: "#/", class: "logo"}, "cauldet"),
    h("nav", null, link("/", "Markets"), link("/groups", "Groups"), link("/leaderboard", "Leaderboard"),
      user && link("/portfolio", "Portfolio"), user && link("/new", "New market"),
      user && user.is_admin && link("/admin", "People")),
    user
      ? h("div", {class: "who"}, h("span", {class: "bal"}, cr(user.balance) + " cr"),
          h("a", {href: "#/settings", title: "Settings"}, user.name + (user.is_admin ? " (admin)" : "")),
          h("a", {href: "/logout", style: "color:var(--muted)"}, "Log out"))
      : h("div", {class: "who"}, h("a", {href: signInHref(), class: "btn primary"}, signInText()))]));
}

// ---- views ----
// One market row. `inGroup` leaves the group's name off when the page is already that group's.
// On a card, a question with several answers shows its leader large and the next two beneath.
function answersSummary(m: Market): Kid[] {
  const [top, ...rest] = m.answers ?? [];
  if (!top) return [h("div", {class: "row"}, statusTag(m))];
  return [
    h("div", {class: "row"}, h("div", {class: "pct"}, top.outcome === "yes" ? "Won" : pct(top.p_yes), h("small", null, top.answer)), statusTag(m)),
    h("div", {class: "ans", style: "grid-area:m"},
      rest.slice(0, 2).map(a => h("div", {class: "arow"}, h("span", null, a.answer), h("span", null, a.status === "open" ? pct(a.p_yes) : a.outcome === "yes" ? "Won" : "Lost"))),
      rest.length > 2 && h("div", {class: "arow more"}, "+ " + (rest.length - 2) + " more")),
  ];
}

function marketCard(m: Market, inGroup = false): HTMLElement {
  return h("a", {href: "#/m/" + m.id, class: "card mkt"},
    h("div", {class: "q"}, m.question),
    ...flatten(m.multi ? answersSummary(m) : [h("div", {class: "row"},
      h("div", {class: "pct"}, pct(m.p_yes), h("small", null, "chance")), statusTag(m)),
    h("div", {class: "meter"}, h("i", {style: "width:" + m.p_yes * 100 + "%"}))]),
    h("div", {class: "meta"}, (m.group && !inGroup ? m.group.name + " · " : "") +
      (!m.multi && m.answers?.length ? m.answers.length + " sub-market" + (m.answers.length === 1 ? "" : "s") + " · " : "") +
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
  return h("div", null,
    h("div", {class: "head"},
      h("div", null, h("h1", null, "Markets"),
        h("p", {class: "sub", style: "margin:0"}, "Call what happens on campus. Played with in-game credits; everyone starts with 1,000.")),
      user && h("a", {href: "#/new", class: "btn primary"}, "New market")),
    marketList(markets, "No open markets yet. " + (user ? "Create the first one." : "Sign in with a CMU email to create the first one.")));
}

function chart(history: PricePoint[]): SVGElement {
  const W = 620, H = 200, L = 34, R = 8, T = 10, B = 22;
  const first = history[0] ?? {ts: Date.now() / 1000, p: 0.5};
  const last = {ts: Date.now() / 1000, p: (history[history.length - 1] ?? first).p};
  const pts = history.concat([last]);
  const t0 = first.ts, span = Math.max(1, last.ts - t0);
  const x = (ts: number) => L + (ts - t0) / span * (W - L - R), y = (p: number) => T + (1 - p) * (H - T - B);
  let d = "M" + x(first.ts) + " " + y(first.p);
  for (const pt of pts.slice(1)) d += " H" + x(pt.ts) + " V" + y(pt.p);
  const svg = svgEl("svg", {viewBox: `0 0 ${W} ${H}`, width: "100%", role: "img", "aria-label": "YES price over time"});
  for (const g of [0, 0.25, 0.5, 0.75, 1]) {
    svg.append(svgEl("line", {x1: L, x2: W - R, y1: y(g), y2: y(g), stroke: "#e4e4e4", "stroke-dasharray": g === 0.5 ? "" : "3 4"}));
    svg.append(svgEl("text", {x: L - 6, y: y(g) + 4, "text-anchor": "end"}, g * 100 + "%"));
  }
  svg.append(svgEl("path", {d, fill: "none", stroke: "#c41230", "stroke-width": 1.5, "stroke-linejoin": "round"}));
  svg.append(svgEl("circle", {cx: x(last.ts), cy: y(last.p), r: 3.5, fill: "#c41230"}));
  svg.append(svgEl("text", {x: L, y: H - 5}, when(t0)));
  svg.append(svgEl("text", {x: W - R, y: H - 5, "text-anchor": "end"}, "now"));
  return svg;
}

// The discussion under a market. It redraws in place, so posting doesn't reset the rest of the page.
function discussionFor(id: string, firstComments: Comment[]): HTMLElement {
  // ---- discussion: redrawn in place, so posting doesn't reset the rest of the page ----
  let comments = firstComments;
  const thread = h("div"), count = h("span", {class: "meta", style: "font-weight:400"});
  const reload = async () => { comments = (await api<{comments: Comment[]}>("/markets/" + id)).comments; drawThread(); };
  function drawThread(): void {
    count.textContent = comments.length ? " · " + comments.length : "";
    thread.replaceChildren(...flatten(comments.length ? comments.map(c => h("div", {class: "cmt"},
      h("div", {class: "by"},
        h("span", null, h("b", null, c.name), c.holds && [" ", h("span", {class: "tag " + c.holds}, "holds " + c.holds.toUpperCase())]),
        h("span", null, ago(c.ts), c.can_delete && [" · ", h("button", {class: "link", onclick: async () => {
          if (!confirm("Delete this comment?")) return;
          try { await api(`/comments/${c.id}/delete`, {}); await reload(); } catch (e) { alert(messageOf(e)); }
        }}, "Delete")])),
      h("div", {class: "body"}, c.body)))
      : [h("div", {class: "meta"}, "No comments yet. Say why you think it's YES or NO.")]));
  }
  drawThread();
  const box = h("textarea", {rows: "2", maxlength: "1000", placeholder: "Add a comment: evidence, a source, your reasoning"});
  const boxErr = h("div", {class: "err"});
  const post: HTMLButtonElement = h("button", {onclick: async () => {
    if (!box.value.trim() || post.disabled) return;
    post.disabled = true; boxErr.textContent = "";
    try { await api(`/markets/${id}/comments`, {body: box.value}); box.value = ""; await reload(); }
    catch (e) { boxErr.textContent = messageOf(e); }
    post.disabled = false;
  }}, "Post");
  const discussion = h("div", {class: "card"}, h("h2", null, "Discussion", count), thread,
    user ? h("div", {class: "cmtbox"}, box, h("div", {class: "row"}, boxErr, post))
      : h("p", {class: "meta", style: "margin:16px 0 0"}, h("a", {href: signInHref(), style: "text-decoration:underline;text-underline-offset:3px"},
          signInText()), " to join the discussion."));
  return discussion;
}

// "Share": the phone's share sheet where there is one, otherwise copies the link.
function shareButton(id: number, title: string, line: string): HTMLButtonElement {
  const url = location.origin + "/m/" + id;
  const share: HTMLButtonElement = h("button", {class: "link", onclick: async () => {
    try {
      if (typeof navigator.share === "function") await navigator.share({title, text: title + " (" + line + ")", url});
      else { await navigator.clipboard.writeText(url); share.textContent = "Link copied"; setTimeout(() => share.textContent = "Share", 2000); }
    } catch (e) { if (!(e instanceof Error && e.name === "AbortError")) prompt("Copy this link:", url); }
  }}, "Share");
  return share;
}

// The page for a question with several answers: each answer links to its own market.
function eventView(id: string, m: Market, canResolve: boolean, comments: Comment[]): HTMLElement {
  const answers = m.answers ?? [], open = answers.filter(a => a.status === "open");
  const top = open[0], winner = answers.find(a => a.outcome === "yes");
  const settle = async (a: Answer) => {
    if (!confirm('Resolve this with "' + a.answer + '" as the winner? Every other open answer resolves NO. This can\'t be undone.')) return;
    try { await api(`/markets/${id}/resolve-answer`, {answer_id: a.id}); user = (await api<{user: User | null}>("/me")).user; render(); }
    catch (e) { alert(messageOf(e)); }
  };
  return h("div", null,
    h("h1", {class: "q"}, m.question),
    h("p", {class: "sub"}, m.group && [h("a", {href: "#/g/" + m.group.id, style: "text-decoration:underline;text-underline-offset:3px"}, m.group.name), " · "],
      "By " + m.creator + " · " + answers.length + " answers · " + cr(m.volume) + " cr volume · " +
      (m.status === "open" ? (isClosed(m) ? "closed " : "closes ") + when(m.closes_at) : "resolved"), " · ",
      shareButton(m.id, m.question, winner ? winner.answer + " won" : top ? top.answer + " leads at " + pct(top.p_yes) : answers.length + " answers")),
    h("div", {class: "two"},
      h("div", {class: "stack"},
        h("div", {class: "card"},
          h("div", {style: "display:flex;justify-content:space-between;align-items:baseline"}, h("h2", null, "Answers"), statusTag(m)),
          answers.map(a => h("a", {href: "#/m/" + a.id, class: "answer"},
            h("span", {class: "name"}, a.answer),
            a.status === "open" ? h("span", {class: "odds"}, pct(a.p_yes))
              : h("span", {class: "tag " + (a.outcome ?? "")}, a.outcome === "yes" ? "Won" : "Lost"),
            h("div", {class: "meter"}, h("i", {style: "width:" + (a.status === "open" ? a.p_yes : Number(a.outcome === "yes")) * 100 + "%"}))))),
        m.description && h("div", {class: "card"}, h("h2", null, "Resolution criteria"), h("div", {class: "desc"}, m.description))),
      h("div", {class: "stack"},
        h("div", {class: "card"}, h("h2", null, "How to trade"),
          h("p", {class: "meta", style: "margin:0"}, "Each answer is its own YES/NO market with its own odds. Open an answer to buy YES if you think it's the one, or NO if you think it isn't.")),
        canResolve && open.length > 0 && h("div", {class: "card"}, h("h2", null, "Resolve"),
          h("p", {class: "meta", style: "margin-top:0"}, "Pick the winner. It resolves YES, every other answer resolves NO, and trading ends. This can't be undone."),
          open.map(a => h("button", {style: "width:100%;margin-top:8px", onclick: () => settle(a)}, a.answer + " won"))))),
    h("div", {class: "talk"}, discussionFor(id, comments)));
}

async function marketView(id: string): Promise<HTMLElement> {
  const {market: m, history, trades, position, can_resolve, comments: firstComments, limit_buys, limit_buy_warn, parent, can_add} = await api<{
    market: Market; history: PricePoint[]; trades: Trade[]; position: Position; can_resolve: boolean; comments: Comment[];
    limit_buys: number; limit_buy_warn: number; parent: {id: number; question: string} | null; can_add: boolean}>("/markets/" + id);
  document.title = m.question + " · Cauldet";
  if (m.multi) return eventView(id, m, can_resolve, firstComments);
  const tradable = m.status === "open" && !isClosed(m);
  // The panel opens on the side they already hold, since that's the only side they can add to.
  const state: {action: "buy" | "sell"; side: Side} = {action: "buy", side: position.no > 0.005 && position.yes <= 0.005 ? "no" : "yes"};
  const panel = h("div", {class: "card"});

  function drawPanel(): void {
    if (!tradable) {
      panel.replaceChildren(h("h2", null, "Trading closed"),
        h("p", {class: "meta"}, m.status === "resolved" ? "This market resolved " + OUTCOME(m) + ". Winning shares paid 1 credit each."
          : "Waiting for this market to be resolved."));
      return;
    }
    if (!user) {
      panel.replaceChildren(h("h2", null, "Trade"),
        h("p", {class: "meta"}, myEmail ? "Pick a display name to start trading." : "Anyone can watch. Trading needs a CMU email."),
        h("a", {href: signInHref(), class: "btn primary"}, signInText()));
      return;
    }
    const me = user;
    const held = position[state.side];
    // One position per market: someone holding the other side has to sell it before buying this one.
    const opposite: Side = state.side === "yes" ? "no" : "yes";
    const blocked = state.action === "buy" && position[opposite] > 0.005;
    const input = h("input", {type: "number", min: "0", step: "any", inputmode: "decimal",
      placeholder: state.action === "buy" ? "Credits to spend" : "Shares to sell"});
    const preview = h("div", {class: "preview"}), err = h("div", {class: "err"});
    const go = h("button", {class: "primary", style: "width:100%"}, state.action === "buy" ? "Buy " : "Sell ", state.side.toUpperCase());
    const [qs, qo] = state.side === "yes" ? [m.q_yes, m.q_no] : [m.q_no, m.q_yes];
    // What moves the price before a side hits its 1%-99% limit; the rest of a trade fills at the
    // limit's flat price without moving the market (the server does the same).
    const fits = Math.max(0, cost(m.b, qo + Math.log(99) * m.b, qo) - cost(m.b, qs, qo));
    const room = Math.max(0, qs - (qo - Math.log(99) * m.b));
    const SIDE = state.side.toUpperCase(), other = state.side === "yes" ? "NO" : "YES";
    const update = () => {
      const v = parseFloat(input.value);
      err.textContent = "";
      if (!(v > 0)) { preview.replaceChildren(); return; }
      if (state.action === "buy") {
        const onCurve = Math.min(v, fits), flat = v - onCurve;
        const s = (onCurve > 0 ? sharesFor(m.b, qs, qo, onCurve) : 0) + flat / 0.99;
        // Leaning on limit-price bets? Say so before they place another.
        const week = limit_buys + flat;
        preview.replaceChildren(
          ...(flat > 0.005 && week > limit_buy_warn ? [h("div", {class: "warn"}, "That would make " + cr(week) +
            " cr this week in bets at the 99% limit. They pay about 1% and move no price, so they're watched.")] : []),
          ...(flat > 0.005 ? [SIDE + " is at 99%, the limit" + (onCurve > 0.005 ? " after the first " + cr(onCurve) + " cr" : "") +
            ", so the rest buys at 0.99 cr a share without moving the price. "] : []),
          "You get ", h("b", null, sh(s) + " shares"), " at an average of " + (v / s).toFixed(2) +
          " cr. Pays ", h("b", null, cr(s) + " cr"), " if " + SIDE + ".");
      } else {
        const s = Math.min(v, held), onCurve = Math.min(s, room), flat = s - onCurve;
        const got = cost(m.b, qs, qo) - cost(m.b, qs - onCurve, qo) + flat * 0.01;
        preview.replaceChildren(
          ...(flat > 0.005 ? [other + " is at 99%, the limit, so " + (onCurve > 0.005 ? "the last " + sh(flat) + " shares sell" : "these sell") +
            " at 0.01 cr each without moving the price. "] : []),
          "You receive ", h("b", null, sh(got) + " cr"), " for " + sh(s) + " shares.");
      }
    };
    input.addEventListener("input", update);
    input.disabled = go.disabled = blocked;
    const set = (patch: Partial<typeof state>) => { Object.assign(state, patch); drawPanel(); };
    const submit = async () => {
      if (go.disabled) return;
      go.disabled = true;
      try {
        const done = await api<{warning: string | null}>(`/markets/${id}/trade`, {side: state.side, action: state.action, amount: parseFloat(input.value)});
        if (done.warning) alert(done.warning);
        user = (await api<{user: User | null}>("/me")).user;
        render();
      } catch (e) { err.textContent = messageOf(e); go.disabled = false; }
    };
    go.addEventListener("click", submit);
    input.addEventListener("keydown", e => { if (e.key === "Enter") submit(); });
    panel.replaceChildren(
      h("div", {class: "tabs"},
        h("button", {class: state.action === "buy" ? "on" : "", onclick: () => set({action: "buy"})}, "Buy"),
        h("button", {class: state.action === "sell" ? "on" : "", onclick: () => set({action: "sell"})}, "Sell")),
      h("div", {class: "seg"},
        h("button", {class: "yes" + (state.side === "yes" ? " on" : ""), onclick: () => set({side: "yes"})}, "YES " + Math.round(m.p_yes * 100) + "%"),
        h("button", {class: "no" + (state.side === "no" ? " on" : ""), onclick: () => set({side: "no"})}, "NO " + Math.round((1 - m.p_yes) * 100) + "%")),
      input,
      h("div", {class: "hint"}, blocked
        ? ["You hold " + sh(position[opposite]) + " " + opposite.toUpperCase() + " shares. It's one position per market, so sell them before buying " +
            state.side.toUpperCase() + ". ", h("button", {class: "link", onclick: () => set({action: "sell", side: opposite})}, "Sell " + opposite.toUpperCase())]
        : state.action === "buy"
        ? ["Balance: " + cr(me.balance) + " cr. ", me.balance >= 1 && h("button", {class: "link",
            onclick: () => { input.value = String(Math.floor(me.balance * 100) / 100); update(); }}, "Max")]
        : ["You hold " + sh(held) + " " + state.side.toUpperCase() + " shares. ",
           held > 0 && h("button", {class: "link", onclick: () => { input.value = String(held); update(); }}, "Sell all")]),
      preview, go, err);
  }
  drawPanel();

  const resolveCard = can_resolve && m.status === "open" && h("div", {class: "card"},
    h("h2", null, "Resolve"),
    h("p", {class: "meta", style: "margin-top:0"}, "Pays out every winning share and ends trading. This can't be undone."),
    h("div", {class: "seg", style: "margin:0"}, (["yes", "no"] as Side[]).map(o =>
      h("button", {onclick: async () => {
        if (!confirm("Resolve this market " + o.toUpperCase() + "?")) return;
        try { await api(`/markets/${id}/resolve`, {outcome: o}); user = (await api<{user: User | null}>("/me")).user; render(); }
        catch (e) { alert(messageOf(e)); }
      }}, "Resolve " + o.toUpperCase()))));

  const discussion = discussionFor(id, firstComments);

  // Sub-markets: bets within this one ("Yes, and it's X"), each a market of its own.
  const subs = m.answers ?? [];
  const subName = h("input", {type: "text", maxlength: "60", placeholder: "Yes, and…"}), subErr = h("div", {class: "err"});
  const subAdd: HTMLButtonElement = h("button", {type: "button", onclick: async () => {
    if (!subName.value.trim() || subAdd.disabled) return;
    subAdd.disabled = true;
    try { await api(`/markets/${id}/answers`, {answer: subName.value}); render(); }
    catch (e) { subErr.textContent = messageOf(e); subAdd.disabled = false; }
  }}, "Add");
  const subCard = (subs.length > 0 || can_add) && h("div", {class: "card"}, h("h2", null, "Sub-markets"),
    h("p", {class: "meta", style: "margin:0 0 4px"}, "Bets on how this comes out YES. Each has its own odds; if this market resolves NO, they all resolve NO."),
    subs.map(a => h("a", {href: "#/m/" + a.id, class: "answer"},
      h("span", {class: "name"}, a.answer),
      a.status === "open" ? h("span", {class: "odds"}, pct(a.p_yes))
        : h("span", {class: "tag " + (a.outcome ?? "")}, a.outcome === "yes" ? "Yes" : "No"),
      h("div", {class: "meter"}, h("i", {style: "width:" + (a.status === "open" ? a.p_yes : Number(a.outcome === "yes")) * 100 + "%"})))),
    can_add && h("div", {class: "cmtbox"}, subName, h("div", {class: "row"}, subErr, subAdd)));

  const shareUrl = location.origin + "/m/" + m.id;
  const share: HTMLButtonElement = h("button", {class: "link", onclick: async () => {
    const line = m.status === "resolved" ? "Resolved " + OUTCOME(m) : pct(m.p_yes) + " chance of YES";
    try {
      if (typeof navigator.share === "function") await navigator.share({title: m.question, text: m.question + " (" + line + ")", url: shareUrl});
      else { await navigator.clipboard.writeText(shareUrl); share.textContent = "Link copied"; setTimeout(() => share.textContent = "Share", 2000); }
    } catch (e) { if (!(e instanceof Error && e.name === "AbortError")) prompt("Copy this link:", shareUrl); }
  }}, "Share");
  return h("div", null,
    // An answer's page: its question above, as the way back to the other answers.
    parent && h("p", {class: "crumb"}, h("a", {href: "#/m/" + parent.id}, "← " + parent.question)),
    h("h1", {class: "q"}, parent && m.answer ? m.answer : m.question),
    h("p", {class: "sub"}, m.group && [h("a", {href: "#/g/" + m.group.id, style: "text-decoration:underline;text-underline-offset:3px"}, m.group.name), " · "],
      "By " + m.creator + " · " + cr(m.volume) + " cr volume · " +
      (m.status === "open" ? (isClosed(m) ? "closed " : "closes ") + when(m.closes_at) : "resolved"), " · ", share),
    h("div", {class: "two"},
      h("div", {class: "stack"},
        h("div", {class: "card"},
          h("div", {class: "pctrow", style: "display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:10px"},
            h("div", {class: "pct"}, pct(m.p_yes), h("small", null, "chance of YES")), statusTag(m)),
          chart(history)),
        subCard,
        m.description && h("div", {class: "card"}, h("h2", null, "Resolution criteria"), h("div", {class: "desc"}, m.description)),
        h("div", {class: "card"}, h("h2", null, "Recent trades"),
          trades.length ? h("table", null, trades.map(t => h("tr", null,
            h("td", null, t.name),
            h("td", null, t.shares > 0 ? "bought " : "sold ", h("span", {class: "tag " + t.side}, t.side.toUpperCase())),
            h("td", {class: "num"}, sh(Math.abs(t.shares)) + " sh"),
            h("td", {class: "num"}, cr(Math.abs(t.credits)) + " cr"))))
          : h("div", {class: "meta"}, parent ? "No trades yet." : "No trades yet. The price starts at 50%."))),
      h("div", {class: "stack"},
        panel,
        (position.yes > 0.005 || position.no > 0.005) && h("div", {class: "card"}, h("h2", null, "Your position"),
          position.yes > 0.005 && h("div", null, h("span", {class: "tag yes"}, "YES"), " " + sh(position.yes) + " shares"),
          position.no > 0.005 && h("div", {style: "margin-top:6px"}, h("span", {class: "tag no"}, "NO"), " " + sh(position.no) + " shares")),
        resolveCard)),
    // Below both columns, so on a phone the trade panel comes before a long thread.
    h("div", {class: "talk"}, discussion));
}

function field(labelText: string, input: HTMLElement, hint?: string): HTMLElement {
  return h("div", {class: "field"}, h("label", null, labelText), input, hint && h("div", {class: "hint"}, hint));
}

function joinView(): HTMLElement {
  if (user) { go("/", true); return h("div"); }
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
  if (!user) { go(signInHref(), true); return h("div"); }
  const mine = (await api<{groups: Group[]}>("/groups")).groups.filter(g => g.is_member);
  const where = h("select", null, h("option", {value: ""}, "Everyone (campus-wide)"),
    mine.map(g => h("option", {value: g.id, selected: String(g.id) === groupId}, g.name + (g.is_private ? " (private)" : ""))));
  const q = h("input", {type: "text", placeholder: "Will the dining hall reopen before spring break?"});
  // Several answers instead of yes/no: each answer gets its own odds.
  const several = h("input", {type: "checkbox", style: "width:auto;margin:0 8px 0 0"});
  const answerInput = () => h("input", {type: "text", maxlength: "60", placeholder: "An answer"});
  const answerList = h("div", null, answerInput(), answerInput(), answerInput());
  const addAnswer: HTMLButtonElement = h("button", {type: "button", class: "link", onclick: () => {
    answerList.append(answerInput());
    if (answerList.children.length >= 12) addAnswer.hidden = true;
  }}, "Add another answer");
  const answerField = h("div", {class: "field", hidden: true}, h("label", null, "Answers"), answerList,
    h("div", {class: "hint"}, "Each answer becomes its own YES/NO market, starting at even odds. Leave unused boxes empty. ", addAnswer));
  several.addEventListener("change", () => {
    answerField.hidden = !several.checked;
    q.placeholder = several.checked ? "Who will win the student election?" : "Will the dining hall reopen before spring break?";
  });
  const d = h("textarea", {rows: "4", maxlength: "2000", placeholder: "Exactly what counts as YES, and what source settles it."});
  const def = new Date(Date.now() + 14 * 864e5 - new Date().getTimezoneOffset() * 6e4).toISOString().slice(0, 16);
  const c = h("input", {type: "datetime-local", value: def});
  const err = h("div", {class: "err"});
  return h("div", {class: "wide"},
    h("h1", null, "New market"),
    h("p", {class: "sub"}, "Ask a yes/no question with a clear answer by a clear date. The admin resolves it; in a group, the group's owner can too."),
    h("form", {class: "card", onsubmit: async e => {
      e.preventDefault();
      // A second press while the first is still being saved would create it twice.
      const form = e.currentTarget as HTMLFormElement;
      if (form.dataset.busy) return;
      form.dataset.busy = "1";
      try {
        const answers = several.checked
          ? [...answerList.querySelectorAll("input")].map(i => i.value.trim()).filter(Boolean) : undefined;
        const {id} = await api<{id: number}>("/markets", {question: q.value, description: d.value, closes_at: new Date(c.value).getTime() / 1000,
          group_id: where.value ? Number(where.value) : null, answers});
        go("/m/" + id);
      } catch (ex) { err.textContent = messageOf(ex); delete form.dataset.busy; }
    }},
      field("Question", q),
      h("div", {class: "field"}, h("label", {style: "display:flex;align-items:center;font-size:15px;color:var(--ink)"}, several, "Several answers, instead of yes or no")),
      answerField,
      field("Resolution criteria", d), field("Trading closes", c),
      mine.length ? field("Who it's for", where, "Markets in a private group are visible to its members only.") : null,
      h("button", {class: "primary"}, "Create market"), err));
}

async function portfolioView(): Promise<HTMLElement> {
  if (!user) { go(signInHref(), true); return h("div"); }
  const {positions} = await api<{positions: Holding[]}>("/portfolio");
  const open = positions.filter(p => p.status === "open");
  const holdings = open.reduce((s, p) => s + p.value, 0);
  const stat = (label: string, v: number) => h("div", {class: "card"}, h("div", {class: "meta"}, label), h("div", {class: "pct"}, cr(v) + " cr"));
  return h("div", null,
    h("h1", {style: "margin-bottom:24px"}, "Portfolio"),
    h("div", {class: "stats"},
      stat("Cash", user.balance), stat("Open positions", holdings), stat("Net worth", user.balance + holdings)),
    h("div", {class: "card"},
      open.length ? h("table", null,
        h("tr", null, h("th", null, "Market"), h("th", null, "Holding"), h("th", {class: "num"}, "Chance"), h("th", {class: "num"}, "Value")),
        open.map(p => h("tr", null,
          h("td", null, h("a", {href: "#/m/" + p.market_id, style: "font-weight:600"}, p.question)),
          h("td", null, p.yes > 0.005 && [h("span", {class: "tag yes"}, "YES"), " " + sh(p.yes) + " "],
            p.no > 0.005 && [h("span", {class: "tag no"}, "NO"), " " + sh(p.no)]),
          h("td", {class: "num"}, pct(p.p_yes)), h("td", {class: "num"}, cr(p.value) + " cr"))))
      : h("div", {class: "empty"}, "No open positions. Pick a market and make a call.")));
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
  if (!user) { go(signInHref(), true); return h("div"); }
  const box = h("input", {type: "checkbox", checked: user.notify, style: "width:auto;margin:0 8px 0 0"});
  const note = h("div", {class: "hint"});
  box.addEventListener("change", async () => {
    try { user = (await api<{user: User}>("/settings", {notify: box.checked})).user; note.textContent = box.checked ? "Saved. Emails are on." : "Saved. Emails are off."; }
    catch (e) { box.checked = !box.checked; note.textContent = messageOf(e); }
  });
  return h("div", {class: "wide"},
    h("h1", null, "Settings"),
    h("p", {class: "sub"}, user.name + " · " + myEmail),
    h("div", {class: "card"},
      h("h2", null, "Email"),
      h("label", {style: "display:flex;align-items:center;font-size:15px;color:var(--ink)"}, box, "Email me about new markets and results"),
      h("div", {class: "hint"}, "You get an email when a market opens for everyone or in a group you're in, and when a market you hold shares in is resolved."),
      note));
}

// ---- admin ----
async function adminView(): Promise<HTMLElement> {
  if (!user || !user.is_admin) { go("/", true); return h("div"); }
  const {users, mail_ready, limit_buy_warn} = await api<{users: Person[]; mail_ready: boolean; limit_buy_warn: number}>("/admin/users");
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
        h("th", {class: "num"}, "Trades"), h("th", {class: "num"}, "Groups"),
        h("th", {class: "num", title: "Credits spent this week on buys at the 99% price limit"}, "Limit buys, 7d"), h("th", {class: "num"}, "Cash"), h("th", {class: "num"}, "Net worth")),
      users.map(u => h("tr", null,
        h("td", {style: "font-weight:600;white-space:nowrap"}, u.name + (u.is_admin ? " (admin)" : "")),
        h("td", null, h("a", {href: "mailto:" + u.email, style: "text-decoration:underline;text-underline-offset:3px"}, u.email)),
        h("td", null, u.notify ? "on" : "off"),
        h("td", {style: "white-space:nowrap"}, when(u.created)),
        h("td", {style: "white-space:nowrap"}, u.last_trade ? when(u.last_trade) : "never"),
        h("td", {class: "num"}, u.trades), h("td", {class: "num"}, u.groups),
        h("td", {class: "num" + (u.limit_buys > limit_buy_warn ? " down" : ""), style: u.limit_buys > limit_buy_warn ? "font-weight:600" : ""},
          u.limit_buys > 0.5 ? cr(u.limit_buys) + " cr" : "0"),
        h("td", {class: "num"}, cr(u.balance) + " cr"), h("td", {class: "num"}, cr(u.net_worth) + " cr"))))));
}

// ---- groups ----
async function groupsView(): Promise<HTMLElement> {
  const {groups} = await api<{groups: Group[]}>("/groups");
  const row = (g: Group) => h("a", {href: "#/g/" + g.id, class: "card mkt"},
    h("div", {class: "q"}, g.name),
    h("div", {class: "row"}, g.is_member && h("span", {class: "tag yes"}, "Member"), g.is_private && h("span", {class: "tag"}, "Private")),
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

function newGroupView(): HTMLElement {
  if (!user) { go(signInHref(), true); return h("div"); }
  const name = h("input", {type: "text", maxlength: "60", placeholder: "CS 15-122 section B"});
  const desc = h("textarea", {rows: "3", maxlength: "500", placeholder: "What this group is for."});
  const priv = h("input", {type: "checkbox", style: "width:auto;margin:0 8px 0 0"});
  const err = h("div", {class: "err"});
  return h("div", {class: "wide"},
    h("h1", null, "New group"),
    h("p", {class: "sub"}, "You'll get an invite link to share. You can resolve the markets in your own group."),
    h("form", {class: "card", onsubmit: async e => {
      e.preventDefault();
      // A second press while the first is still being saved would create it twice.
      const form = e.currentTarget as HTMLFormElement;
      if (form.dataset.busy) return;
      form.dataset.busy = "1";
      try {
        const {id} = await api<{id: number}>("/groups", {name: name.value, description: desc.value, is_private: priv.checked});
        go("/g/" + id);
      } catch (ex) { err.textContent = messageOf(ex); delete form.dataset.busy; }
    }},
      field("Group name", name), field("Description (optional)", desc),
      h("div", {class: "field"},
        h("label", {style: "display:flex;align-items:center;font-size:15px;color:var(--ink)"}, priv, "Private"),
        h("div", {class: "hint"}, "Private: only people with the invite link can join, and only members see its markets. Otherwise anyone can see and join it.")),
      h("button", {class: "primary"}, "Create group"), err));
}

async function groupView(id: string): Promise<HTMLElement> {
  const {group: g, markets, leaderboard, start_balance} = await api<{
    group: Group; markets: Market[]; leaderboard: Ranked[]; start_balance: number}>("/groups/" + id);
  const act = async (path: string) => { try { await api(path, {}); render(); } catch (e) { alert(messageOf(e)); } };
  const link = g.invite_code ? location.origin + "/i/" + g.invite_code : "";
  const copy: HTMLButtonElement = h("button", {onclick: async () => {
    try { await navigator.clipboard.writeText(link); copy.textContent = "Copied"; } catch (e) { copy.textContent = "Copy it from the box"; }
  }}, "Copy link");
  return h("div", null,
    h("div", {class: "head"},
      h("div", null, h("h1", {class: "q"}, g.name),
        h("p", {class: "sub", style: "margin:0"}, (g.is_private ? "Private group" : "Group") + " · run by " + g.owner + " · " +
          g.members + " member" + (g.members === 1 ? "" : "s"))),
      g.is_member ? h("a", {href: "#/new/" + g.id, class: "btn primary"}, "New market")
        : user ? h("button", {class: "primary", onclick: () => act(`/groups/${id}/join`)}, "Join group")
        : h("a", {href: signInHref(), class: "btn primary"}, signInText() + " to join")),
    g.description && h("p", {class: "desc", style: "margin:12px 0 24px;max-width:640px"}, g.description),
    h("div", {class: "two", style: "margin-top:20px"},
      h("div", null, marketList(markets, g.is_member ? "No open markets in this group yet. Create the first one." : "No open markets in this group yet.", true)),
      h("div", {class: "stack"},
        link && h("div", {class: "card"}, h("h2", null, "Invite link"),
          h("input", {type: "text", readonly: true, value: link, onfocus: e => (e.target as HTMLInputElement).select(), "aria-label": "Invite link"}),
          h("div", {class: "hint", style: "margin-bottom:12px"}, "Anyone with a CMU email who opens this can join."), copy),
        h("div", {class: "card"}, h("h2", null, "Members"), rankTable(leaderboard, start_balance)),
        g.is_member && !g.is_owner && h("div", {class: "card"},
          h("button", {class: "link", onclick: () => { if (confirm("Leave " + g.name + "?")) act(`/groups/${id}/leave`); }}, "Leave group")))));
}

async function inviteView(code: string): Promise<HTMLElement> {
  const {group: g} = await api<{group: Group}>("/invites/" + code);
  if (g.is_member) { go("/g/" + g.id, true); return h("div"); }
  if (!user) sessionStorage.setItem("afterJoin", "/i/" + code);
  const err = h("div", {class: "err"});
  return h("div", {class: "card narrow"},
    h("p", {class: "meta", style: "margin:0 0 6px"}, "You're invited to join"),
    h("h1", {style: "margin-bottom:6px"}, g.name),
    h("p", {class: "sub"}, (g.is_private ? "Private group" : "Group") + " · run by " + g.owner + " · " + g.members + " member" + (g.members === 1 ? "" : "s")),
    g.description && h("p", {class: "desc"}, g.description),
    user ? h("button", {class: "primary", style: "width:100%", onclick: async () => {
        try { const r = await api<{id: number}>(`/invites/${code}/join`, {}); go("/g/" + r.id); } catch (e) { err.textContent = messageOf(e); }
      }}, "Join group")
      : h("a", {href: myEmail ? "#/join" : "/login?next=/i/" + code, class: "btn primary", style: "width:100%"}, myEmail ? "Pick a display name first" : "Sign in with CMU email to join"),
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
    const m = route.match(/^\/(m|g|new)\/(\d+)$/), inv = route.match(/^\/i\/([a-z]{16})$/);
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

// Every page has a plain address (/m/3, /leaderboard). Older links used "/#/m/3"; they still work.
const fromHash = () => { if (location.hash.startsWith("#/")) history.replaceState(null, "", location.hash.slice(1)); };
fromHash();
window.addEventListener("hashchange", () => { fromHash(); render(); });
window.addEventListener("popstate", render);
// Clicking a link to another page of the site swaps the page in place instead of reloading.
document.addEventListener("click", e => {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const a = e.target instanceof Element ? e.target.closest("a") : null;
  const href = a?.getAttribute("href") ?? "";
  if (!a || a.target || !href.startsWith("/") || href.startsWith("//") || /^\/(login|logout|api|og|unsubscribe)(\/|\?|$)/.test(href)) return;
  e.preventDefault();
  go(href);
});
(async () => {
  try { const r = await api<{user: User | null; email: string | null}>("/me"); user = r.user; myEmail = r.email; } catch (e) {}
  render();
})();
