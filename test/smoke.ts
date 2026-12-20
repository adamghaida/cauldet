// End-to-end check: starts the Worker locally on a throwaway database and drives the real API.
// Run with `npm test`. No Cloudflare account is needed.
import {spawn, execFileSync} from "node:child_process";
import {copyFileSync, existsSync, rmSync} from "node:fs";

const PORT = 8791, STATE = ".wrangler/test-state", BASE = `http://127.0.0.1:${PORT}`;
const wrangler = (...args: string[]) => execFileSync("npx", ["wrangler", ...args], {stdio: ["ignore", "pipe", "pipe"], env: {...process.env, WRANGLER_HIDE_BANNER: "true"}});

if (!existsSync(".dev.vars")) copyFileSync(".dev.vars.example", ".dev.vars");
rmSync(STATE, {recursive: true, force: true});
wrangler("d1", "execute", "polycmu", "--local", "--persist-to", STATE, "--file=schema.sql");

const server = spawn("npx", ["wrangler", "dev", "--port", String(PORT), "--persist-to", STATE],
  {stdio: ["ignore", "pipe", "pipe"], detached: true, env: {...process.env, WRANGLER_HIDE_BANNER: "true"}});
let log = "";
server.stdout.on("data", d => log += d); server.stderr.on("data", d => log += d);
const stop = () => { try { if (server.pid) process.kill(-server.pid); } catch (e) {} };

// The API's answers are checked field by field below, so their shape is left loose here.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Answer = {status: number; data: any};

// who: a name becomes name@andrew.cmu.edu; null is a signed-out visitor.
async function call(who: string | null, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
  const res = await fetch(BASE + "/api" + path, {
    method: body === undefined ? "GET" : "POST",
    headers: {"X-Dev-Email": who ? `${who}@andrew.cmu.edu` : "anon", ...(body === undefined ? {} : {"Content-Type": "application/json"}), ...headers},
    body: body === undefined ? undefined : JSON.stringify(body)});
  return {status: res.status, data: await res.json().catch(() => ({}))};
}

let failed = 0, passed = 0;
function check(name: string, ok: boolean, detail?: unknown): void {
  if (ok) passed++; else { failed++; console.error(`FAIL  ${name}${detail === undefined ? "" : "  " + JSON.stringify(detail)}`); }
}
const near = (a: number, b: number, eps = 1e-6): boolean => Math.abs(a - b) < eps;

async function run(): Promise<void> {
  for (let i = 0; ; i++) { // wait for the server
    try { if ((await fetch(BASE + "/api/me")).ok) break; } catch (e) {}
    if (i > 120) throw new Error("wrangler dev did not start:\n" + log.slice(-2000));
    await new Promise(r => setTimeout(r, 500));
  }
  const closes = Date.now() / 1000 + 86400;
  let r: Answer;

  // --- accounts
  r = await call(null, "/me"); check("visitor is nobody", r.status === 200 && r.data.user === null && r.data.email === null, r);
  r = await call(null, "/join", {name: "Ghost"}); check("visitor can't join", r.status === 401, r);
  r = await call("ada", "/join", {name: "Ada"}); check("first to join is admin", r.status === 200 && r.data.user.is_admin && r.data.user.balance === 1000, r);
  r = await call("ada", "/join", {name: "Ada again"}); check("can't join twice", r.status === 409, r);
  r = await call("bob", "/join", {name: "Bob"}); check("second is not admin", r.status === 200 && !r.data.user.is_admin, r);
  await call("cy", "/join", {name: "Cy"});
  r = await call("ada+2", "/me"); check("plus-addresses are not signed in", r.data.email === null, r);
  const outsider = await fetch(BASE + "/api/me", {headers: {"X-Dev-Email": "x@gmail.com"}}).then(x => x.json()) as {email: string | null};
  check("other domains are not signed in", outsider.email === null, outsider);

  // --- forged requests
  r = await call("ada", "/markets", {question: "x", description: "", closes_at: closes}, {"Content-Type": "text/plain; application/json"});
  check("form-style POST refused", r.status === 415, r);
  r = await call("ada", "/markets", {question: "x", description: "", closes_at: closes}, {"Sec-Fetch-Site": "cross-site"});
  check("cross-site POST refused", r.status === 403, r);

  // --- markets and trading
  r = await call("bob", "/markets", {question: "   ", description: "", closes_at: closes}); check("blank question refused", r.status === 400, r);
  r = await call("bob", "/markets", {question: "Rain?", description: "", closes_at: closes - 2 * 86400}); check("past closing time refused", r.status === 400, r);
  r = await call("bob", "/markets", {question: "Rain tomorrow?", description: "Any rain.", closes_at: closes}); check("create market", r.status === 200 && r.data.id === 1, r);
  r = await call(null, "/markets"); check("visitor sees markets at 50%", r.data.markets.length === 1 && near(r.data.markets[0].p_yes, 0.5), r);
  r = await call(null, "/markets/1/trade", {side: "yes", action: "buy", amount: 10}); check("visitor can't trade", r.status === 401, r);
  r = await call("ada", "/markets/1/trade", {side: "yes", action: "buy", amount: 100});
  check("buy moves the price", r.status === 200 && near(r.data.credits, 100) && near(r.data.p_yes, 0.8160602794, 1e-6), r);
  const adaShares = r.data.shares;
  r = await call("ada", "/markets/1/trade", {side: "yes", action: "sell", amount: adaShares + 5}); check("can't sell more than held", r.status === 400, r);
  r = await call("ada", "/markets/1/trade", {side: "yes", action: "buy", amount: 5000}); check("can't spend more than balance", r.status === 400, r);
  r = await call("ada", "/markets/1/trade", {side: "yes", action: "sell", amount: adaShares});
  check("buying then selling everything returns the same credits", r.status === 200 && near(r.data.credits, -100, 1e-6) && near(r.data.p_yes, 0.5), r);
  r = await call("ada", "/me"); check("balance back to 1,000", near(r.data.user.balance, 1000, 1e-6), r);

  // --- privacy defaults and explicit per-trade overrides
  r = await call("ada", "/settings", {anonymous_mode: true});
  check("anonymous preference saved", r.status === 200 && r.data.user.anonymous_mode === true, r);
  r = await call("ada", "/markets/1/trade", {side: "yes", action: "buy", amount: 20});
  const privateShares = r.data.shares;
  check("can buy privately by default", r.status === 200 && privateShares > 0, r);
  r = await call("ada", "/markets/1/trade", {side: "yes", action: "sell", amount: privateShares, anonymous: false});
  check("can override default when selling", r.status === 200, r);
  r = await call(null, "/markets/1");
  check("public feed redacts only anonymous trade", r.data.trades[0].name === "Ada"
    && r.data.trades[1].name === null && !("user_id" in r.data.trades[1]), r);
  r = await call(null, "/leaderboard");
  check("anonymous account hidden from rankings", r.data.leaderboard.every((row: {name: string}) => row.name !== "Ada"), r);
  await call("ada", "/settings", {anonymous_mode: false});
  r = await call("ada", "/markets/1/trade", {side: "no", action: "buy", amount: 20});
  await call("ada", "/markets/1/trade", {side: "no", action: "sell", amount: r.data.shares, anonymous: true});
  r = await call(null, "/markets/1");
  check("explicit anonymous sell is redacted", r.data.trades[0].name === null && r.data.trades[1].name === "Ada", r);

  // --- the 1%-99% limit: an oversized buy fills to the line, the rest stays with the buyer
  r = await call("bob", "/markets/1/trade", {side: "yes", action: "buy", amount: 1000});
  check("all-in buy stops at 99%", r.status === 200 && near(r.data.p_yes, 0.99, 1e-9) && r.data.unspent > 500 && near(r.data.credits + r.data.unspent, 1000, 1e-6), r);
  r = await call("bob", "/markets/1/trade", {side: "yes", action: "buy", amount: 10}); check("no buying past 99%", r.status === 400, r);
  r = await call("cy", "/markets/1/trade", {side: "no", action: "buy", amount: 100}); check("the other side can still buy", r.status === 200 && r.data.p_yes < 0.99, r);

  // --- concurrent buys can't overspend
  const results = await Promise.all(Array.from({length: 8}, () => call("ada", "/markets/1/trade", {side: "no", action: "buy", amount: 300})));
  r = await call("ada", "/me");
  check("eight simultaneous 300-credit buys never overdraw 1,000", r.data.user.balance >= -1e-6 && results.filter(x => x.status === 200).length <= 3, results.map(x => x.status));

  // --- groups
  r = await call("bob", "/groups", {name: "Secret", description: "", is_private: true}); check("create private group", r.status === 200, r);
  const gid = r.data.id;
  r = await call("bob", "/markets", {question: "Private question?", description: "", closes_at: closes, group_id: gid}); check("market in own group", r.status === 200, r);
  const pm = r.data.id;
  r = await call("cy", "/markets", {question: "x", description: "", closes_at: closes, group_id: gid}); check("non-member can't add a market", r.status === 403, r);
  r = await call("cy", `/markets/${pm}`); check("private market hidden from non-members", r.status === 404, r);
  r = await call(null, "/markets"); check("private market hidden from visitors", r.data.markets.every((m: {id: number}) => m.id !== pm), r);
  r = await call("cy", `/groups/${gid}`); check("private group hidden from non-members", r.status === 404, r);
  r = await call("cy", `/groups/${gid}/join`, {}); check("can't join a private group without the link", r.status === 404, r);
  const code = (await call("bob", `/groups/${gid}`)).data.group.invite_code;
  r = await call("cy", `/invites/${code}/join`, {}); check("invite link lets you in", r.status === 200, r);
  r = await call("cy", `/markets/${pm}`); check("member sees the private market", r.status === 200 && r.data.market.group.id === gid, r);
  r = await call("cy", `/markets/${pm}/resolve`, {outcome: "yes"}); check("member can't resolve", r.status === 403, r);
  r = await call("bob", `/markets/${pm}/resolve`, {outcome: "yes"}); check("group owner can resolve", r.status === 200, r);

  // --- resolution pays one credit per winning share, and nothing is created or lost
  r = await call("bob", "/markets/1/resolve", {outcome: "yes"}); check("non-admin can't resolve a campus market", r.status === 403, r);
  const before = (await call(null, "/leaderboard")).data.leaderboard;
  const bobYes = (await call("bob", "/markets/1")).data.position.yes;
  const bobCash = before.find((u: {name: string}) => u.name === "Bob").balance;
  r = await call("ada", "/markets/1/resolve", {outcome: "yes"}); check("admin resolves", r.status === 200, r);
  r = await call("ada", "/markets/1/resolve", {outcome: "no"}); check("can't resolve twice", r.status === 400, r);
  r = await call("bob", "/me"); check("winner is paid one credit a share", near(r.data.user.balance, bobCash + bobYes, 1e-6), r);
  r = await call("bob", "/markets/1/trade", {side: "yes", action: "buy", amount: 10}); check("no trading after resolution", r.status === 400, r);

  // --- admin page and settings
  r = await call("bob", "/admin/users"); check("People page is admin-only", r.status === 403, r);
  r = await call("ada", "/admin/users"); check("admin sees everyone's email", r.status === 200 && r.data.users.length === 3 && r.data.users.every((u: {email: string}) => u.email.includes("@")), r);
  r = await call(null, "/leaderboard"); check("no emails on public pages", !JSON.stringify(r.data).includes("@"), r);
  r = await call("bob", "/settings", {notify: false}); check("emails can be switched off", r.status === 200 && r.data.user.notify === false, r);

  // --- mutually exclusive outcomes share one LMSR and one settlement
  const question = "Who wins the tournament?";
  const create = {question, description: "Official final result.", closes_at: closes, type: "multi"};
  r = await call("ada", "/markets", {...create, outcomes: ["A", "a", "C"]});
  check("duplicate outcome names refused", r.status === 400, r);
  r = await call("ada", "/markets", {...create, outcomes: ["A", "B", "C", "D"]});
  check("multi-outcome market created", r.status === 200, r);
  const multi = "/markets/" + r.data.id;
  r = await call(null, multi);
  check("four equal prices initially", r.data.market.p_yes === null && r.data.market.outcomes.length === 4
    && r.data.market.outcomes.every((o: {price: number}) => near(o.price, .25)), r);
  r = await call("cy", multi + "/trade", {side: "yes", action: "buy", amount: 10});
  check("binary outcome refused on multi market", r.status === 400, r);
  const a = await call("cy", multi + "/trade", {side: "o1", action: "buy", amount: 100});
  const b = await call("cy", multi + "/trade", {side: "o2", action: "buy", amount: 50});
  check("prices normalize across outcomes", a.status === 200 && b.status === 200 &&
    near(b.data.prices.reduce((sum: number, price: number) => sum + price, 0), 1), b);
  r = await call("cy", multi + "/trade", {side: "o1", action: "sell", amount: a.data.shares / 2});
  check("partial sale settles immediately", r.status === 200 && near(r.data.shares, -a.data.shares / 2) && r.data.credits < 0, r);
  r = await call("cy", multi);
  check("positions and price history retain distinct outcomes",
    near(r.data.position.o1, a.data.shares / 2) && near(r.data.position.o2, b.data.shares)
    && r.data.history.at(-1).prices.length === 4, r);
  const cyBefore = (await call("cy", "/me")).data.user.balance;
  const settlements = await Promise.all([call("ada", multi + "/resolve", {outcome: "o2"}), call("ada", multi + "/resolve", {outcome: "o1"})]);
  check("concurrent settlement applies exactly once", settlements.filter(s => s.status === 200).length === 1, settlements);
  r = await call("cy", "/me");
  check("only winning outcome paid", near(r.data.user.balance, cyBefore + (settlements[0]!.status === 200 ? b.data.shares : a.data.shares / 2)), r);
  const oversized = await call("ada", "/markets", {...create, outcomes: ["A", "B", "C", "D"]});
  const bobAvailable = (await call("bob", "/me")).data.user.balance;
  r = await call("bob", `/markets/${oversized.data.id}/trade`, {side: "o4", action: "buy", amount: Math.min(bobAvailable, 999)});
  check("large multi outcome buy protects the least probable outcomes", r.status === 200
    && near(r.data.prices[3], .97) && near(Math.min(...r.data.prices), .01) && r.data.unspent > 0, r);

  // --- CSV exports retain their headers when the book is empty
  for (const path of ["/markets/1", multi]) {
    const csv = await fetch(BASE + `/api${path}/orderbook.csv`, {headers: {"X-Dev-Email": "anon"}});
    check("empty book export has fixed headers and no trade or market text", csv.ok
      && (await csv.text()) === "market_id,market_name,outcome,order_side,price,available_quantity,snapshot_timestamp\r\n"
      && /^attachment; filename="market-\d+-orderbook-\d{4}-\d\d-\d\d.csv"$/.test(csv.headers.get("Content-Disposition") || ""), csv.status);
  }
  const privateCsv = await fetch(BASE + `/api/markets/${pm}/orderbook.csv`, {headers: {"X-Dev-Email": "anon"}});
  check("private book export denied", privateCsv.status === 404, privateCsv.status);
  const memberCsv = await fetch(BASE + `/api/markets/${pm}/orderbook.csv`, {headers: {"X-Dev-Email": "cy@andrew.cmu.edu"}});
  check("member can export the private book", memberCsv.status === 200, memberCsv.status);
  // --- group membership policies are enforced by the API
  r = await call("bob", "/groups", {mode: "public", name: "Public group", description: ""});
  const publicGroup = "/groups/" + r.data.id;
  check("public group open join", (await call("cy", publicGroup + "/join", {})).status === 200);
  r = await call("bob", "/groups", {mode: "private", name: "Approval group", description: "Restricted description"});
  const approvalId = r.data.id, approvalGroup = "/groups/" + approvalId;
  const cyId = (await call("cy", "/me")).data.user.id;
  r = await call("cy", approvalGroup);
  check("approval landing exposes no group content", r.status === 200 && r.data.restricted.mode === "private" && !r.data.group, r);
  r = await call("cy", approvalGroup + "/join", {});
  check("approval request is pending", r.data.pending === true, r);
  r = await call("cy", approvalGroup + "/members/" + cyId, {action: "approve"});
  check("requester cannot approve themselves", r.status === 404, r);
  r = await call("bob", approvalGroup + "/members/" + cyId, {action: "reject"});
  check("owner can reject request", r.status === 200 &&
    (await call("cy", approvalGroup)).data.restricted.pending === false, r);
  await call("cy", approvalGroup + "/join", {});
  r = await call("bob", approvalGroup + "/members/" + cyId, {action: "approve"});
  check("owner can approve request", r.status === 200 && (await call("cy", approvalGroup)).data.group.is_member, r);
  r = await call("bob", "/markets", {question: "Keep this private?", description: "", closes_at: closes, group_id: approvalId});
  const protectedMarket = "/markets/" + r.data.id;
  const boardBefore = (await call(null, "/leaderboard")).data.leaderboard;
  await call("cy", protectedMarket + "/trade", {side: "yes", action: "buy", amount: 20});
  r = await call(null, "/leaderboard");
  const cyRank = (rows: {name: string; balance: number; net_worth: number}[]) => rows.find(row => row.name === "Cy")!;
  check("public ranking excludes restricted trading", near(cyRank(r.data.leaderboard).balance, cyRank(boardBefore).balance)
    && near(cyRank(r.data.leaderboard).net_worth, cyRank(boardBefore).net_worth), r);
  await call("bob", approvalGroup + "/members/" + cyId, {action: "remove"});
  r = await call("cy", protectedMarket);
  check("removed member cannot access protected market", r.status === 404, r);
  r = await call("cy", "/portfolio");
  check("former member keeps holdings without protected metadata", !JSON.stringify(r.data).includes("Keep this private?")
    && r.data.positions.some((p: {question: string}) => p.question === "Restricted market"), r);

  r = await call("cy", `/groups/${gid}/invite`, {active: true});
  check("members cannot grant access", r.status === 403, r);
  r = await call("cy", `/groups/${gid}`);
  check("invitation secret is owner-only", !r.data.group.invite_code, r);
  await call("bob", `/groups/${gid}/invite`, {active: false});
  r = await call("ada", `/invites/${code}/join`, {});
  check("revoked invite rejected", r.status === 404, r);
  await call("bob", `/groups/${gid}/invite`, {active: true});
  const replacement = (await call("bob", `/groups/${gid}`)).data.group.invite_code;
  const nextInvite = await fetch(BASE + `/login?next=/i/${replacement}`, {redirect: "manual"});
  check("new invite survives the login redirect", nextInvite.headers.get("Location") === `/#/i/${replacement}`);
  r = await call(null, `/invites/${replacement}`);
  check("private invite preview protects group content", r.status === 200 && r.data.group.name === null, r);
  check("replacement invite accepted", replacement !== code && (await call("ada", `/invites/${replacement}/join`, {})).status === 200);

  const passcode = "correct example passphrase";
  r = await call("bob", "/groups", {mode: "passcode", name: "Passphrase group", description: "", passcode});
  check("protected group created without returning passphrase", r.status === 200 && !JSON.stringify(r.data).includes(passcode), r);
  const protectedGroup = "/groups/" + r.data.id;
  for (let i = 0; i < 5; i++) {
    r = await call("cy", protectedGroup + "/join", {passcode: "incorrect sample passphrase"});
    check("incorrect passphrase denied", r.status === 403, r);
  }
  check("passphrase attempts are limited", (await call("cy", protectedGroup + "/join", {passcode})).status === 429);
  const rotated = "rotated example passphrase";
  await call("bob", protectedGroup + "/settings", {mode: "passcode", passcode: rotated});
  check("old passphrase rejected after rotation", (await call("ada", protectedGroup + "/join", {passcode})).status === 403);
  check("rotated passphrase works", (await call("ada", protectedGroup + "/join", {passcode: rotated})).status === 200);
  await call("bob", protectedGroup + "/settings", {mode: "public"});
  check("owner can remove passphrase by switching to open membership", (await call("cy", protectedGroup + "/join", {})).status === 200);

  // --- weighted average basis, realized settlement and actual snapshot history
  await call("analyst", "/join", {name: "Analyst"});
  const analyticsMarket = await call("ada", "/markets", {question: "Portfolio test?", description: "", closes_at: closes});
  const analyticsPath = "/markets/" + analyticsMarket.data.id;
  const initial = await call("analyst", "/portfolio");
  check("new portfolio starts with 1,000 and one real mark", initial.data.value === 1000 &&
    initial.data.pnl === 0 && initial.data.history.length === 1, initial);
  const buy1 = await call("analyst", analyticsPath + "/trade", {action: "buy", amount: 20, side: "yes"});
  const buy2 = await call("analyst", analyticsPath + "/trade", {action: "buy", amount: 30, side: "yes"});
  const shares = (buy1.data.shares + buy2.data.shares) / 2;
  const sale = await call("analyst", analyticsPath + "/trade", {action: "sell", amount: shares, side: "yes"});
  const proceeds = -sale.data.credits;
  const holdings = shares * sale.data.p_yes;
  r = await call("analyst", "/portfolio");
  check("sales realize weighted average cost", r.status === 200 && near(r.data.realized, proceeds - 25), r);
  check("unrealized marks and totals preserve full balance", near(r.data.holdings, holdings)
    && near(r.data.unrealized, holdings - 25) && near(r.data.value, 950 + proceeds + holdings)
    && near(r.data.pnl, r.data.value - 1000), r);
  check("same-day portfolio observation updates existing point", r.data.history.length === 1 && near(r.data.history[0].value, r.data.value), r);
  const secondRead = await call("analyst", "/portfolio");
  check("repeated read does not replay executions", near(secondRead.data.pnl, r.data.pnl), secondRead);
  await call("ada", analyticsPath + "/resolve", {outcome: "yes"});
  r = await call("analyst", "/portfolio");
  check("settlement realizes remaining cost without counting payout twice", near(r.data.realized, proceeds + shares - 50)
    && near(r.data.unrealized, 0) && near(r.data.holdings, 0) && near(r.data.value, r.data.balance)
    && r.data.transactions.some((t: {event: string; credits: number}) => t.event === "Settlement" && near(t.credits, shares)), r);
  check("portfolio analytics are account-only", (await call(null, "/portfolio")).status === 401);

  // --- voiding settles a market atomically at an equal amount per share
  const voidId = (await call("ada", "/markets", {...create, outcomes: ["A", "B", "C"]})).data.id;
  const voidPath = "/markets/" + voidId;
  const heldVoid = await call("analyst", voidPath + "/trade", {action: "buy", side: "o3", amount: 60});
  const beforeVoid = (await call("analyst", "/me")).data.user.balance;
  check("invalid market requires administrator", (await call("analyst", voidPath + "/resolve",
    {outcome: "void", reason: "Tournament cancelled"})).status === 403);
  check("void requires a reason", (await call("ada", voidPath + "/resolve", {outcome: "void"})).status === 400);
  r = await call("ada", voidPath + "/resolve", {outcome: "void", reason: "Tournament cancelled"});
  check("admin voids once with equal payout", r.status === 200
    && near((await call("analyst", "/me")).data.user.balance, beforeVoid + heldVoid.data.shares / 3)
    && (await call("ada", voidPath + "/resolve", {outcome: "o3"})).status === 400, r);
  r = await call(null, voidPath);
  check("void market publishes reason without a winner", r.data.market.status === "void"
    && r.data.market.outcome === null && r.data.market.void_reason === "Tournament cancelled", r);
  r = await call("analyst", "/portfolio");
  check("void payout appears in portfolio history", r.data.transactions.some((t: {event: string; credits: number}) =>
    t.event === "Void settlement" && near(t.credits, heldVoid.data.shares / 3)), r);
  // --- limit orders reserve assets and fill only when the complete AMM quote fits
  await call("limit-buyer", "/join", {name: "Limit buyer"});
  const orderMarket = await call("ada", "/markets", {question: "Will limits fill?", description: "", closes_at: closes});
  const orderPath = "/markets/" + orderMarket.data.id;
  r = await call("limit-buyer", orderPath + "/limit-orders", {action: "buy", side: "yes", quantity: 40, limit_price: .4, anonymous: true});
  const buyOrder = r.data.id;
  check("out-of-price buy waits and reserves credits", r.status === 200 && r.data.status === "pending" && near(r.data.balance, 984), r);
  r = await call("limit-buyer", "/portfolio");
  check("pending order visible to owner without reducing portfolio value", r.status === 200
    && r.data.pending_orders[0]?.id === buyOrder && near(r.data.reserved, 16) && near(r.data.value, 1000), r);
  r = await call("ada", `/limit-orders/${buyOrder}/cancel`, {});
  check("another account cannot cancel limit order", r.status === 404, r);
  r = await call("limit-buyer", orderPath + "/trade", {action: "buy", side: "no", amount: 990});
  check("market buy cannot spend reserved credits", r.status === 400, r);
  await call("cy", orderPath + "/trade", {action: "buy", side: "no", amount: 55});
  r = await call("limit-buyer", "/portfolio");
  check("limit buy fills after a price change and consumes actual cost", r.data.pending_orders.length === 0
    && near(r.data.reserved, 0) && r.data.balance >= 984 && near(r.data.positions[0]?.shares, 40), r);
  r = await call(null, orderPath);
  check("automatic limit fill honors anonymity and the price limit", r.data.trades[0]?.name === null
    && r.data.trades[0]?.credits / 40 <= .4 && r.data.trades[0]?.shares === 40, r);
  r = await call("limit-buyer", orderPath + "/limit-orders", {action: "sell", side: "yes", quantity: 30, limit_price: .5});
  const sellOrder = r.data.id;
  check("pending sell reserves shares", r.status === 200 && r.data.status === "pending", r);
  r = await call("limit-buyer", orderPath + "/trade", {action: "sell", side: "yes", amount: 15});
  check("market sell cannot spend reserved shares", r.status === 400, r);
  r = await call("limit-buyer", `/limit-orders/${sellOrder}/cancel`, {});
  check("owner can cancel pending order", r.status === 200, r);
  r = await call("limit-buyer", orderPath + "/trade", {action: "sell", side: "yes", amount: 15});
  check("cancelling frees reserved shares", r.status === 200 && near(r.data.shares, -15), r);
  r = await call("limit-buyer", orderPath + "/limit-orders", {action: "buy", side: "yes", quantity: 50, limit_price: .01});
  check("second limit buy waits before resolution", r.status === 200 && r.data.status === "pending", r);
  await call("ada", orderPath + "/resolve", {outcome: "no"});
  r = await call("limit-buyer", "/portfolio");
  check("settlement releases pending order reservations", r.data.pending_orders.length === 0 && near(r.data.reserved, 0), r);

  // --- depth, price-time priority, and partial fills on a multi-outcome book
  const makers = ["maker-a", "maker-b", "maker-c"];
  for (const who of makers) await call(who, "/join", {name: who});
  const bookMarket = await call("ada", "/markets", {question: '=Final, "preview"', description: "Official results.",
    closes_at: closes, type: "multi", outcomes: ["=Alpha", "Beta", "Gamma"]});
  const bookPath = "/markets/" + bookMarket.data.id;
  for (const who of makers) await call(who, bookPath + "/trade", {action: "buy", side: "o1", amount: 20});
  const place = (who: string, action: string, quantity: number, limit_price: number, anonymous = false) =>
    call(who, bookPath + "/limit-orders", {action, side: "o1", quantity, limit_price, anonymous});
  const expensive = await place("maker-a", "sell", 10, .75);
  const first = await place("maker-b", "sell", 10, .7, true);
  const second = await place("maker-c", "sell", 10, .7);
  check("offers outside the market maker quote rest", [expensive, first, second].every(o => o.data.status === "pending"));
  await call("limit-buyer", bookPath + "/limit-orders", {side: "o2", action: "buy", quantity: 3, limit_price: .01});
  const beforeBook = (await call(null, bookPath)).data;
  check("public depth aggregates by outcome, side and price", JSON.stringify(beforeBook.order_book) === JSON.stringify([
    {side: "o1", action: "sell", price: .7, quantity: 20}, {side: "o1", action: "sell", price: .75, quantity: 10},
    {side: "o2", action: "buy", price: .01, quantity: 3},
  ]), beforeBook.order_book);
  const fullBook = await fetch(BASE + `/api${bookPath}/orderbook.csv`, {headers: {"X-Dev-Email": "anon"}});
  const bookCsv = await fullBook.text();
  check("CSV includes all outcomes and escapes spreadsheet formulas in labels", fullBook.ok
    && bookCsv.includes(`,"'=Final, ""preview""","'=Alpha",sell,0.7,20,`)
    && bookCsv.includes(',"Beta",buy,0.01,3,')
    && !bookCsv.includes("maker-"), bookCsv);

  const buyerBalance = (await call("limit-buyer", "/me")).data.user.balance;
  const matched = await place("limit-buyer", "buy", 15, .72);
  check("higher price skips the more expensive maker and buys at the resting price", matched.data.status === "filled"
    && near(matched.data.filled_quantity, 15) && near(matched.data.balance, buyerBalance - 10.5), matched);
  const afterBook = (await call(null, bookPath)).data;
  check("same-price priority fills the earlier order and leaves five shares on the next", afterBook.order_book[0]?.quantity === 5
    && afterBook.trades[0]?.name === "maker-c" && afterBook.trades[0]?.shares === -5
    && afterBook.trades[2]?.name === null && afterBook.trades[2]?.shares === -10, afterBook.trades.slice(0, 4));
  check("peer trade counts volume once and preserves market maker history", near(afterBook.market.volume - beforeBook.market.volume, 10.5)
    && near(afterBook.market.outcomes[0].price, beforeBook.market.outcomes[0].price)
    && afterBook.history.length === beforeBook.history.length);
  const sellerPortfolio = await call("maker-c", "/portfolio");
  check("portfolio shows only the unfilled shares", sellerPortfolio.data.pending_orders[0]?.id === second.data.id
    && sellerPortfolio.data.pending_orders[0]?.quantity === 5, sellerPortfolio.data.pending_orders);
  await call("maker-c", `/limit-orders/${second.data.id}/cancel`, {});
  check("partial order cancellation removes the remaining level", (await call(null, bookPath)).data.order_book[0]?.price === .75);

  // --- concurrent crossing buys cannot fill the same shares twice
  const crossingMarket = await call("ada", "/markets", {question: "Do crossing orders fill once?", description: "", closes_at: closes});
  const crossingPath = "/markets/" + crossingMarket.data.id;
  const crossingQuote = await call("maker-a", crossingPath + "/trade", {action: "buy", side: "yes", amount: 20});
  const atQuote = (who: string, action: string, quantity: number) => call(who, crossingPath + "/limit-orders",
    {action, side: "yes", quantity, limit_price: crossingQuote.data.p_yes});
  await atQuote("maker-a", "sell", 7);
  await atQuote("maker-a", "buy", 6);
  const sameOwner = await call(null, crossingPath);
  check("orders from the same account do not cross", sameOwner.data.trades.length === 1 && sameOwner.data.order_book.length === 2);
  const racing = await Promise.all([atQuote("maker-b", "buy", 6), atQuote("maker-c", "buy", 6)]);
  const racedBook = await call(null, crossingPath);
  check("concurrent buyers split only the seven shares available", racing.every(trade => trade.status === 200)
    && racedBook.data.trades.filter((trade: {shares: number}) => trade.shares < 0)
      .reduce((sold: number, trade: {shares: number}) => sold - trade.shares, 0) === 7
    && racedBook.data.order_book[0]?.quantity === 11, {racing, book: racedBook.data.order_book});

  // --- profile details and photo are optional and follow account privacy
  const adaId = (await call("ada", "/me")).data.user.id;
  const profilePath = `/profiles/${adaId}`;
  r = await call(null, profilePath);
  check("existing account has an empty optional profile", r.status === 200 && r.data.profile.bio === ""
    && r.data.profile.class_year === null && r.data.profile.major === "" && r.data.profile.has_avatar === false, r);
  check("visitor cannot write a profile", (await call(null, "/profile", {bio: "Test"})).status === 401);
  check("write rejects an invalid class year", (await call("ada", "/profile", {class_year: 2027.5})).status === 400);
  check("write rejects a file with the wrong format", (await call("ada", "/profile", {avatar: "PHN2Zy8+"})).status === 400);
  const avatar = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAABAAEDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAAB//EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEBAAAAAAAAAAAAAAAAAAAFB//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AC8eub//2Q==";
  r = await call("ada", "/profile", {bio: "Campus forecaster", class_year: 2027, major: "Computer Science", avatar});
  check("owner saves profile details and a photo", r.status === 200 && r.data.profile.has_avatar === true, r);
  r = await call(null, profilePath);
  check("public profile shows optional details without email", r.data.profile.bio === "Campus forecaster"
    && r.data.profile.class_year === 2027 && r.data.profile.major === "Computer Science" && !("email" in r.data.profile), r);
  const publicPhoto = await fetch(BASE + `/api${profilePath}/avatar`, {headers: {"X-Dev-Email": "anon"}});
  check("profile photo is served as JPEG with the stored bytes", publicPhoto.ok && publicPhoto.headers.get("Content-Type") === "image/jpeg"
    && Buffer.from(await publicPhoto.arrayBuffer()).toString("base64") === avatar);
  await call("ada", "/settings", {anonymous_mode: true});
  check("anonymous profile is inaccessible to others", (await call("bob", profilePath)).status === 404);
  check("anonymous avatar URL is inaccessible to others", (await call(null, profilePath + "/avatar")).status === 404);
  check("anonymous owner still has their profile and photo", (await call("ada", profilePath)).data.profile.has_avatar === true
    && (await call("ada", profilePath + "/avatar")).status === 200);
  await call("ada", "/profile", {bio: "", class_year: null, major: "", avatar: null});
  r = await call("ada", profilePath);
  check("owner can clear every optional field", r.data.profile.has_avatar === false && r.data.profile.bio === ""
    && r.data.profile.class_year === null && r.data.profile.major === "" && (await call("ada", profilePath + "/avatar")).status === 404, r);

  // --- follows and attributed activity respect profile and market visibility
  const makerA = (await call("maker-a", "/me")).data.user.id;
  const makerB = (await call("maker-b", "/me")).data.user.id;
  const socialPath = `/profiles/${makerA}`;
  check("visitors cannot follow people", (await call(null, socialPath + "/follow", {following: true})).status === 401);
  check("accounts cannot follow themselves", (await call("maker-a", socialPath + "/follow", {following: true})).status === 400);
  await call("maker-b", socialPath + "/follow", {following: true});
  r = await call("maker-b", socialPath + "/follow", {following: true});
  check("following is idempotent and appears on both profiles", r.data.is_following === true && r.data.followers.length === 1
    && r.data.followers[0].id === makerB && (await call(null, `/profiles/${makerB}`)).data.following[0]?.id === makerA, r);
  const socialMarket = await call("maker-a", "/markets", {question: "A public market in People?", description: "", closes_at: closes});
  const socialTradePath = `/markets/${socialMarket.data.id}/trade`;
  await call("maker-a", socialTradePath, {side: "yes", action: "buy", amount: 3});
  await call("maker-a", socialTradePath, {side: "yes", action: "buy", amount: 5, anonymous: true});
  r = await call("maker-b", "/people/following");
  const socialEvents = r.data.activity.filter((event: {market_id: number}) => event.market_id === socialMarket.data.id);
  check("following feed shows attributed trades and markets from followed people", r.status === 200
    && socialEvents.length === 2 && socialEvents[0]?.kind === "trade" && socialEvents[0]?.outcome === "Yes"
    && socialEvents[1]?.kind === "market" && r.data.activity.every((event: {person: {id: number}}) => event.person.id === makerA), r);
  check("following feed requires an account", (await call(null, "/people/following")).status === 401);
  const protectedActivity = await call("bob", "/markets", {question: "Protected activity?", description: "", closes_at: closes, group_id: gid});
  check("People applies private-group visibility", protectedActivity.status === 200
    && (await call("bob", "/people/recent")).data.activity.some((event: {market_id: number}) => event.market_id === protectedActivity.data.id)
    && !(await call(null, "/people/recent")).data.activity.some((event: {market_id: number}) => event.market_id === protectedActivity.data.id));
  await call("maker-b", "/settings", {anonymous_mode: true});
  check("anonymous follower is hidden from other viewers", (await call(null, socialPath)).data.followers.length === 0
    && (await call("maker-b", socialPath)).data.is_following === true);
  await call("maker-b", "/settings", {anonymous_mode: false});
  await call("maker-a", "/settings", {anonymous_mode: true});
  check("private profiles and their activity do not appear elsewhere",
    (await call("maker-c", socialPath + "/follow", {following: true})).status === 404
    && (await call("maker-b", "/people/following")).data.activity.length === 0
    && (await call(null, `/profiles/${makerB}`)).data.following.length === 0);
  await call("maker-a", "/settings", {anonymous_mode: false});
  r = await call("maker-b", socialPath + "/follow", {following: false});
  check("unfollowing removes the connection and filters the feed", r.data.is_following === false
    && r.data.followers.length === 0 && (await call("maker-b", "/people/following")).data.activity.length === 0);

  // --- reputation ballots and private reports
  const ratedPath = `/markets/${socialMarket.data.id}`;
  const votePath = ratedPath + "/reputation-vote";
  check("unrated profiles start with 10 reputation points", (await call(null, socialPath)).data.reputation?.score === 10);
  await call("maker-b", ratedPath + "/trade", {action: "buy", side: "yes", amount: 2});
  await call("maker-c", ratedPath + "/trade", {action: "buy", side: "no", amount: 2});
  check("open markets cannot be rated", (await call("maker-b", votePath, {truthful: true})).status === 409);
  await call("ada", ratedPath + "/resolve", {outcome: "yes"});
  check("only traders other than the creator can vote", (await call("maker-a", votePath, {truthful: true})).status === 409
    && (await call("limit-buyer", votePath, {truthful: true})).status === 409 && (await call(null, votePath, {truthful: true})).status === 401);
  check("settled market offers voting only to eligible traders", (await call("maker-b", ratedPath)).data.reputation_vote?.truthful === null
    && (await call(null, ratedPath)).data.reputation_vote === null);
  const racingVotes = await Promise.all([call("maker-b", votePath, {truthful: true}), call("maker-b", votePath, {truthful: true})]);
  check("concurrent votes count once", racingVotes.filter(v => v.status === 200).length === 1, racingVotes);
  check("an accurate vote adds one reputation point", (await call(null, socialPath)).data.reputation?.score === 11);
  await call("maker-c", votePath, {truthful: false});
  const scored = await call(null, socialPath);
  check("public profiles show aggregated votes without report access", scored.data.reputation?.positive === 1
    && scored.data.reputation?.total === 2 && scored.data.reputation?.score === 10 && scored.data.reportable_markets.length === 0, scored);
  const reportPath = ratedPath + "/reputation-report";
  const reportBody = {reason: "Several inaccurate votes appeared together."};
  check("only the creator may report and only once per market", (await call("maker-b", reportPath, reportBody)).status === 409
    && (await call("maker-a", reportPath, reportBody)).status === 200 && (await call("maker-a", reportPath, reportBody)).status === 409);
  const reportQueue = "/admin/reputation-reports";
  const reports = await call("ada", reportQueue);
  check("report goes to the private admin queue", reports.data.reports[0]?.reason === reportBody.reason
    && reports.data.reports[0]?.negative_votes === 1 && (await call("maker-b", reportQueue)).status === 403);
  check("only admin may mark a report reviewed", (await call("maker-b", `${reportQueue}/${socialMarket.data.id}/review`, {})).status === 403
    && (await call("ada", `${reportQueue}/${socialMarket.data.id}/review`, {})).status === 200
    && (await call("ada", reportQueue)).data.reports.length === 0
    && !!(await call("maker-a", socialPath)).data.reportable_markets[0]?.reviewed
    && (await call(null, socialPath)).data.reputation?.total === 2);

  // --- chat rooms and membership checks
  const general = "/chat/general", groupChat = `/chat/${gid}`, publicChat = publicGroup.replace("/groups/", "/chat/");
  check("general chat requires an account to read and write", (await call(null, general)).status === 401
    && (await call(null, general, {message: "Hello"})).status === 401);
  check("chat rejects blank messages", (await call("bob", general, {message: "   "})).status === 400);
  const generalMessage = await call("bob", general, {message: "<b>Hello everyone</b>"});
  const publicMessages = await call("cy", general);
  check("signed-in accounts can read general chat with literal text and no identity details", generalMessage.status === 200
    && publicMessages.data.messages[0]?.message === "<b>Hello everyone</b>" && publicMessages.data.messages[0]?.name === "Bob"
    && !("user_id" in publicMessages.data.messages[0]), publicMessages);
  await call("ada", general, {message: "A message from anonymous mode"});
  check("anonymous chat authors are hidden", (await call("bob", general)).data.messages.at(-1)?.name === null);
  const groupMessage = await call("bob", groupChat, {message: "Members only"});
  const memberMessages = await call("cy", groupChat);
  check("group chat persists only in its own room", groupMessage.status === 200 && memberMessages.data.messages[0]?.message === "Members only"
    && (await call("cy", general)).data.messages.every((m: {id: number}) => m.id !== groupMessage.data.id), memberMessages);
  check("nonmembers cannot read or post in public or private group rooms", (await call("maker-b", groupChat)).status === 404
    && (await call("maker-b", groupChat, {message: "Hello"})).status === 404
    && (await call("maker-b", publicChat)).status === 404 && (await call("maker-b", publicChat, {message: "Hello"})).status === 404);
  await call("cy", `/groups/${gid}/leave`, {});
  check("leaving a group removes both chat permissions", (await call("cy", groupChat)).status === 404
    && (await call("cy", groupChat, {message: "Hello"})).status === 404);

  // --- pages
  let page = await fetch(BASE + "/m/1").then(x => x.text());
  check("market page carries its own preview title", page.includes('property="og:title" content="Rain tomorrow?"'), page.slice(0, 600));
  page = await fetch(BASE + `/m/${pm}`).then(x => x.text());
  check("private market page gives nothing away", !page.includes("Private question"), null);
  check("bad unsubscribe link is refused", (await fetch(BASE + "/unsubscribe?t=nope")).status === 404);
}

try { await run(); } catch (e) { failed++; console.error(e instanceof Error ? e.stack : e); }
stop();
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
