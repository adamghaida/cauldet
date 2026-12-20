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

  // --- CSV exports are snapshots of the empty public LMSR book, even after trades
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
