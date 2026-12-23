// End-to-end check: starts the Worker locally on a throwaway database and drives the real API.
// Run with `npm test`. No Cloudflare account is needed.
import {spawn, execFileSync} from "node:child_process";
import {copyFileSync, existsSync, rmSync} from "node:fs";
import {createServer} from "node:http";
import type {AddressInfo} from "node:net";

const PORT = 8791, STATE = ".wrangler/test-state", BASE = `http://127.0.0.1:${PORT}`;
const wrangler = (...args: string[]) => execFileSync("npx", ["wrangler", ...args], {stdio: ["ignore", "pipe", "pipe"], env: {...process.env, WRANGLER_HIDE_BANNER: "true"}});

if (!existsSync(".dev.vars")) copyFileSync(".dev.vars.example", ".dev.vars");
rmSync(STATE, {recursive: true, force: true});
wrangler("d1", "execute", "polycmu", "--local", "--persist-to", STATE, "--file=schema.sql");

type TestEmail = {to: string[]; subject: string; text: string};
const settlementEmails: TestEmail[] = [];
let rejectSettlementEmails = false;
const mail = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const batch = JSON.parse(Buffer.concat(chunks).toString()) as TestEmail[];
  const reports = batch.filter(message => message.subject === "Cauldet settlement report");
  settlementEmails.push(...reports);
  response.writeHead(reports.length && rejectSettlementEmails ? 503 : 200).end("{}");
});
await new Promise<void>((resolve, reject) => mail.once("error", reject).listen(0, "127.0.0.1", resolve));
const mailPort = (mail.address() as AddressInfo).port;

const server = spawn("npx", ["wrangler", "dev", "--port", String(PORT), "--persist-to", STATE,
  "--var", "ADMIN_ANDREW_IDS:ada", "--var", "RESEND_API_KEY:local-test",
  "--var", `RESEND_API_URL:http://127.0.0.1:${mailPort}`],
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
  r = await call("ada", "/join", {name: "Ada"});
  check("the first account is admin", r.status === 200 && r.data.user.is_admin && r.data.user.balance === 1000, r);
  r = await call("bob", "/join", {name: "Bob"});
  check("a later account without a configured ID is not admin", r.status === 200 && !r.data.user.is_admin, r);
  r = await call("ada", "/join", {name: "Ada again"}); check("can't join twice", r.status === 409, r);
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

  // --- the 1%-99% limit: an oversized buy moves the price to the line and fills the rest at the flat price
  r = await call("bob", "/markets/1/trade", {side: "yes", action: "buy", amount: 1000});
  check("all-in buy stops the price at 99% and spends it all", r.status === 200 && near(r.data.p_yes, 0.99, 1e-9) && r.data.unspent === 0 && near(r.data.credits, 1000, 1e-6), r);
  r = await call("bob", "/markets/1/trade", {side: "yes", action: "buy", amount: 10}); check("with nothing left to spend", r.status === 400, r);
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
  const oversized = await call("ada", "/markets", {...create, question: "Who wins the regional tournament?", outcomes: ["A", "B", "C", "D"]});
  const bobAvailable = (await call("bob", "/me")).data.user.balance;
  r = await call("bob", `/markets/${oversized.data.id}/trade`, {side: "o4", action: "buy", amount: Math.min(bobAvailable, 999)});
  check("a large multi outcome buy stops at 99% and fills the rest at the flat price", r.status === 200
    && near(r.data.prices[3], .99, 1e-9) && near(r.data.prices.reduce((sum: number, p: number) => sum + p, 0), 1) && r.data.unspent === 0, r);

  // --- public depth and CSV were removed
  r = await call(null, multi);
  check("market detail excludes order book data", r.status === 200 && !("order_book" in r.data), r);
  check("order book CSV is no longer available", (await call(null, multi + "/orderbook.csv")).status === 404);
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
  check("new invite survives the login redirect", nextInvite.headers.get("Location") === `/i/${replacement}`);
  r = await call(null, `/invites/${replacement}`);
  check("private invite preview protects group content", r.status === 200 && r.data.group.name === null, r);
  check("replacement invite accepted", replacement !== code && (await call("ada", `/invites/${replacement}/join`, {})).status === 200);

  check("passphrase mode cannot be created or enabled", (await call("bob", "/groups",
    {mode: "passcode", name: "Passphrase group", description: ""})).status === 400
    && (await call("bob", publicGroup + "/settings", {mode: "passcode"})).status === 400);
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

  // --- legacy void history is retained, but new void requests do not move funds
  const cancellable = "/markets/" + (await call("ada", "/markets", {...create, question: "Who wins the autumn tournament?", outcomes: ["A", "B", "C"]})).data.id;
  await call("analyst", cancellable + "/trade", {action: "buy", side: "o3", amount: 60});
  const beforeVoid = (await call("analyst", "/me")).data.user.balance;
  r = await call("ada", cancellable + "/resolve", {outcome: "void", reason: "Tournament cancelled"});
  check("void requests are rejected without changing market or balance", r.status === 400
    && (await call(null, cancellable)).data.market.status === "open"
    && near((await call("analyst", "/me")).data.user.balance, beforeVoid), r);

  // --- limit orders were retired
  const makers = ["maker-a", "maker-b", "maker-c"];
  for (const who of [...makers, "limit-buyer"]) await call(who, "/join", {name: who});
  check("limit order routes are unavailable", (await call("ada", "/markets/1/limit-orders", {})).status === 404
    && (await call("ada", "/limit-orders/1/cancel", {})).status === 404);
  check("portfolio has no pending orders or reserved credits", !("pending_orders" in (await call("ada", "/portfolio")).data)
    && !("reserved" in (await call("ada", "/portfolio")).data));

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
  await call("bob", ratedPath + "/trade", {action: "buy", side: "no", amount: 2});
  const settlementPath = ratedPath + "/settlement-report";
  const inaccurate = {reason: "The official result showed that the event did not reach its target.", email_admin: true};
  check("open markets cannot be rated or reported", (await call("maker-b", votePath, {truthful: true})).status === 409
    && (await call("maker-c", settlementPath, inaccurate)).status === 409);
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

  // --- trader settlement disputes and optional admin email
  check("report requires an inaccurate vote", (await call("maker-b", settlementPath, inaccurate)).status === 409
    && (await call("limit-buyer", settlementPath, inaccurate)).status === 409);
  r = await call("maker-c", settlementPath, inaccurate);
  const mailNotice = settlementEmails[0];
  check("trader requests an email that contains only the admin queue link", r.status === 200 && r.data.email === "sent"
    && mailNotice?.to.length === 1 && mailNotice.to[0] === "ada@andrew.cmu.edu" && mailNotice.text.includes("/#/admin")
    && !mailNotice.text.includes(inaccurate.reason), r);
  check("one report per trader", (await call("maker-c", settlementPath, inaccurate)).status === 409);
  check("reporter can see pending status only for their own report",
    (await call("maker-c", ratedPath)).data.reputation_vote?.report_status === "pending"
    && (await call("maker-b", ratedPath)).data.reputation_vote?.report_status === null);
  const settlementQueue = "/admin/settlement-reports";
  r = await call("ada", settlementQueue);
  const reportId = r.data.reports[0]?.id;
  check("admin queue includes the market and evidence and is private", r.status === 200
    && r.data.reports[0]?.market_id === socialMarket.data.id && r.data.reports[0]?.reason === inaccurate.reason
    && (await call("maker-c", settlementQueue)).status === 403
    && (await call("maker-c", settlementQueue + "/" + reportId + "/review", {})).status === 403, r);
  check("admin review dismisses the report and updates the reporter",
    (await call("ada", settlementQueue + "/" + reportId + "/review", {})).status === 200
    && (await call("ada", settlementQueue)).data.reports.length === 0
    && (await call("maker-c", ratedPath)).data.reputation_vote?.report_status === "reviewed");
  await call("bob", votePath, {truthful: false});
  r = await call("bob", settlementPath, inaccurate);
  check("another report queues without repeating the recent admin email", r.status === 200
    && r.data.email === "recently_requested" && settlementEmails.length === 1
    && (await call("bob", ratedPath)).data.reputation_vote?.report_status === "pending", r);

  const privateDispute = "/markets/" + (await call("bob", "/markets",
    {question: "Private disputed market?", description: "Use the published result.", closes_at: closes, group_id: gid})).data.id;
  await call("cy", privateDispute + "/trade", {action: "buy", side: "no", amount: 12});
  await call("bob", privateDispute + "/resolve", {outcome: "yes"});
  await call("cy", privateDispute + "/reputation-vote", {truthful: false});
  rejectSettlementEmails = true;
  r = await call("cy", privateDispute + "/settlement-report", inaccurate);
  check("private market report survives email failure and sends no private content", r.status === 200 && r.data.email === "unavailable"
    && !settlementEmails.at(-1)?.text.includes("Private disputed market?")
    && (await call("ada", settlementQueue)).data.reports.some((report: {question: string}) => report.question === "Private disputed market?")
    && (await call("maker-a", privateDispute + "/settlement-report", inaccurate)).status === 409, r);
  rejectSettlementEmails = false;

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

  // --- upstream discussion, plain URLs and binary sub-markets
  const createBinary = (question: string) => call("bob", "/markets", {question, description: "Official results.", closes_at: closes});
  const parentId = (await createBinary("Will the engineering fair happen?")).data.id;
  const parent = "/markets/" + parentId;
  check("near-identical open question is rejected", (await createBinary("Will the ENGINEERING FAIR happen!")).status === 409);
  const data = {question: "Will it be outdoors?", description: "Use the venue in the official schedule."};
  check("only the creator can add a sub-market", (await call("cy", parent + "/submarkets", data)).status === 403);
  const childId = (await call("bob", parent + "/submarkets", data)).data.id;
  const child = "/markets/" + childId;
  check("sub-market links to its parent", (await call(null, child)).data.parent?.id === parentId
    && (await call(null, parent)).data.children?.[0]?.id === childId);
  await call("cy", child + "/trade", {side: "no", action: "buy", amount: 25});
  const childHolding = (await call("cy", child)).data.position.no;
  const balanceBefore = (await call("cy", "/me")).data.user.balance;
  await call("ada", parent + "/resolve", {outcome: "no"});
  check("No settlement pays a sub-market's winning No shares", (await call(null, child)).data.market.outcome === "no"
    && near((await call("cy", "/me")).data.user.balance, balanceBefore + childHolding));
  await call("cy", "/settings", {anonymous_mode: true});
  const comment = await call("cy", child + "/comments", {body: "<b>My evidence</b>"});
  const thread = (await call(null, child)).data.comments;
  check("public comments preserve text and hide anonymous authors", thread[0]?.body === "<b>My evidence</b>" && thread[0]?.name === null);
  check("only authorized accounts can delete a comment", (await call("bob", `/comments/${comment.data.id}/delete`, {})).status === 404
    && (await call("cy", `/comments/${comment.data.id}/delete`, {})).status === 200);
  const faq = await fetch(BASE + "/faq");
  check("plain FAQ address serves the app shell", faq.ok && (await faq.text()).includes('id="faq-page"'));

  // --- the price limit: a trade moves the price only as far as 1% or 99%; the rest fills at the limit's flat price
  const dee = "dee"; await call(dee, "/join", {name: "Dee"}); await call("eve", "/join", {name: "Eve"}); await call("fay", "/join", {name: "Fay"});
  r = await call("bob", "/markets", {question: "Limit check?", description: "", closes_at: closes}); const lim = r.data.id;
  const curve = 100 * Math.log(50); // credits that take a fresh market from 50% to 99%
  r = await call(dee, `/markets/${lim}/trade`, {side: "yes", action: "buy", amount: 1000});
  check("an all-in buy spends everything and stops the price at 99%", r.status === 200 && near(r.data.p_yes, .99, 1e-9) && near(r.data.credits, 1000)
    && r.data.unspent === 0 && near(r.data.shares, 100 * Math.log(99) + (1000 - curve) / .99, 1e-6), r);
  check("heavy buying at the limit is warned", typeof r.data.warning === "string" && r.data.warning.includes("99% limit"), r);
  r = await call("eve", `/markets/${lim}/trade`, {side: "yes", action: "buy", amount: 10});
  check("buying at 99% fills at 0.99 a share without moving the price", r.status === 200 && near(r.data.shares, 10 / .99) && near(r.data.p_yes, .99, 1e-9) && r.data.warning === null, r);
  r = await call("ada", "/admin/users");
  check("admin sees who is buying at the limit", near(r.data.users.find((u: {name: string}) => u.name === "Dee").limit_buys, 1000 - curve, 1e-6)
    && near(r.data.users.find((u: {name: string}) => u.name === "Eve").limit_buys, 10) && r.data.limit_buy_warn === 300, r.data.users);
  r = await call("fay", `/markets/${lim}/trade`, {side: "no", action: "buy", amount: 100}); check("the other side moves the price back", r.status === 200 && r.data.p_yes < .99, r);
  r = await call("eve", `/markets/${lim}/trade`, {side: "yes", action: "buy", amount: 600}); check("and it returns to the limit", near(r.data.p_yes, .99, 1e-9), r);
  r = await call("fay", `/markets/${lim}/trade`, {side: "no", action: "sell", amount: 10});
  check("selling at the 1% end pays 0.01 a share without moving the price", r.status === 200 && near(r.data.credits, -.1) && near(r.data.p_yes, .99, 1e-9) && r.data.unsold === 0, r);
  const eveYes = (await call("eve", `/markets/${lim}`)).data.position.yes, eveCash = (await call("eve", "/me")).data.user.balance;
  r = await call("ada", `/markets/${lim}/resolve`, {outcome: "yes"}); check("resolves", r.status === 200, r);
  r = await call("eve", "/me"); check("flat-price shares pay one credit each like any other", near(r.data.user.balance, eveCash + eveYes, 1e-6), r);
  // with three or more outcomes too: one answer pinned near 0% must not stop anyone buying another
  r = await call("bob", "/markets", {question: "Limit with outcomes?", description: "Pick one.", closes_at: closes, type: "multi", outcomes: ["A", "B", "C"]}); const lm = r.data.id;
  await call("gus", "/join", {name: "Gus"}); await call("hal", "/join", {name: "Hal"});
  r = await call("gus", `/markets/${lm}/trade`, {side: "o1", action: "buy", amount: 900});
  check("an all-in buy on one of several outcomes spends it all and stops at 99%", r.status === 200 && r.data.unspent === 0 && near(r.data.credits, 900) && near(r.data.prices[0], .99, 1e-9), r);
  for (const side of ["o1", "o2", "o3"]) {
    r = await call("hal", `/markets/${lm}/trade`, {side, action: "buy", amount: 20});
    check(`every outcome can still be bought (${side})`, r.status === 200 && r.data.shares > 0 && near(r.data.credits, 20), r);
  }
  const halB = (await call("hal", `/markets/${lm}`)).data.position.o2, halCash = (await call("hal", "/me")).data.user.balance;
  r = await call("hal", `/markets/${lm}/trade`, {side: "o2", action: "sell", amount: halB});
  check("buying an outcome under 1% and selling it straight back makes nothing", r.status === 200 && -r.data.credits <= 20 + 1e-9, r);
  r = await call("hal", "/me"); check("so the balance is no higher than before the round trip", r.data.user.balance <= halCash + 20 + 1e-9, r);

  // --- a leftover under 0.01 shares can still be sold, so it never blocks the other side
  r = await call("bob", "/markets", {question: "Dust check?", description: "", closes_at: closes}); const dust = r.data.id;
  r = await call("gus", `/markets/${dust}/trade`, {side: "no", action: "buy", amount: 5}); const gusNo = r.data.shares;
  r = await call("gus", `/markets/${dust}/trade`, {side: "no", action: "sell", amount: gusNo - .007}); check("sell all but a sliver", r.status === 200, r);
  r = await call("gus", `/markets/${dust}/trade`, {side: "yes", action: "buy", amount: 5}); check("the sliver still counts as a position", r.status === 400, r);
  r = await call("gus", `/markets/${dust}/trade`, {side: "no", action: "sell", amount: .003}); check("part of a sliver is too small to sell", r.status === 400, r);
  const sliver = (await call("gus", `/markets/${dust}`)).data.position.no;
  r = await call("gus", `/markets/${dust}/trade`, {side: "no", action: "sell", amount: sliver}); check("but all of it can be sold", r.status === 200, r);
  r = await call("gus", `/markets/${dust}/trade`, {side: "yes", action: "buy", amount: 5}); check("which frees the other side", r.status === 200, r);

  // --- one position per yes/no market
  r = await call("bob", "/markets", {question: "Hedge check?", description: "", closes_at: closes}); const hedge = r.data.id;
  r = await call("cy", `/markets/${hedge}/trade`, {side: "yes", action: "buy", amount: 10}); check("buy one side", r.status === 200, r);
  r = await call("cy", `/markets/${hedge}/trade`, {side: "no", action: "buy", amount: 10});
  check("can't buy the other side while holding one", r.status === 400 && r.data.error.includes("one position per market"), r);
  r = await call("cy", `/markets/${hedge}/trade`, {side: "yes", action: "buy", amount: 10}); check("adding to the side held is fine", r.status === 200, r);

  // --- the admin dashboard: roles, suspension, and the admin actions
  await call("mia", "/join", {name: "Mia"}); await call("ned", "/join", {name: "Ned"});
  const idFor = async (who: string) => (await call(who, "/me")).data.user.id;
  const [miaId, nedId] = [await idFor("mia"), await idFor("ned")];
  r = await call("ada", "/me"); check("an admin's role is admin", r.data.user.role === "admin" && r.data.user.suspended === false, r.data.user);
  r = await call("ned", "/admin/overview"); check("the dashboard is for staff only", r.status === 403, r);
  r = await call("ned", `/admin/users/${miaId}/role`, {role: "moderator"}); check("only an admin grants roles", r.status === 403, r);
  r = await call("ada", `/admin/users/${adaId}/role`, {role: "user"}); check("you can't change your own role", r.status === 400, r);
  r = await call("ada", `/admin/users/${miaId}/role`, {role: "owner"}); check("unknown roles are refused", r.status === 400, r);
  r = await call("ada", `/admin/users/${miaId}/role`, {role: "moderator"}); check("admin makes a moderator", r.status === 200, r);
  r = await call("mia", "/me"); check("who is told their role", r.data.user.role === "moderator" && r.data.user.is_admin === false, r.data.user);
  r = await call("mia", "/admin/users"); check("a moderator sees people but no emails", r.status === 200 && r.data.users.length > 3 && r.data.users.every((u: {email: string | null}) => u.email === null), r.data);
  r = await call("mia", `/admin/users/${nedId}/role`, {role: "moderator"}); check("a moderator can't grant roles", r.status === 403, r);
  r = await call("mia", "/admin/test-email", {}); check("or use admin-only tools", r.status === 403, r);
  // moderating comments
  r = await call("ned", "/markets", {question: "Mod target?", description: "", closes_at: closes}); const tgt = r.data.id;
  r = await call("ada", `/markets/${tgt}/comments`, {body: "rude words"});
  r = await call("mia", `/comments/${r.data.id}/delete`, {}); check("a moderator deletes anyone's comment", r.status === 200, r);
  // editing a market
  r = await call("ned", `/admin/markets/${tgt}/edit`, {question: "Hacked"}); check("only staff edit a market", r.status === 403, r);
  r = await call("mia", `/admin/markets/${tgt}/edit`, {question: "Moderated target?", description: "Clearer criteria."}); check("a moderator fixes the wording", r.status === 200, r);
  r = await call(null, `/markets/${tgt}`); check("and it shows", r.data.market.question === "Moderated target?" && r.data.market.description === "Clearer criteria.", r.data.market);
  // suspension
  r = await call("mia", `/admin/users/${adaId}/suspend`, {suspended: true}); check("a moderator can't suspend staff or the founder", r.status === 400 || r.status === 403, r);
  r = await call("mia", `/admin/users/${miaId}/suspend`, {suspended: true}); check("or themselves", r.status === 400, r);
  r = await call("mia", `/admin/users/${nedId}/suspend`, {suspended: true, reason: "spam"}); check("a moderator suspends an account", r.status === 200, r);
  r = await call("ned", `/markets/${tgt}/trade`, {side: "yes", action: "buy", amount: 10}); check("a suspended account can't trade", r.status === 403 && r.data.error.includes("suspended"), r);
  r = await call("ned", `/markets/${tgt}/comments`, {body: "let me in"}); check("or comment", r.status === 403, r);
  r = await call("ned", "/markets"); check("but can still look", r.status === 200, r);
  r = await call("mia", `/admin/users/${nedId}/suspend`, {suspended: false}); r = await call("ned", `/markets/${tgt}/trade`, {side: "yes", action: "buy", amount: 40});
  check("lifting it restores trading", r.status === 200, r);
  // cancelling
  r = await call("mia", `/admin/markets/${tgt}/cancel`, {reason: "duplicate"}); check("a moderator can't cancel a traded market", r.status === 403, r);
  r = await call("ned", "/markets", {question: "Empty one?", description: "", closes_at: closes}); const empty = r.data.id;
  r = await call("mia", `/admin/markets/${empty}/cancel`, {reason: "duplicate"}); check("but removes one nobody traded", r.status === 200 && r.data.trades === 0, r);
  r = await call(null, `/markets/${empty}`); check("which is then gone", r.status === 404, r);
  // undoing one person's trades
  r = await call("mia", `/markets/${tgt}/trade`, {side: "no", action: "buy", amount: 25});
  const mktBefore = (await call(null, `/markets/${tgt}`)).data.market, nedCashNow = (await call("ned", "/me")).data.user.balance;
  r = await call("mia", `/admin/markets/${tgt}/undo-trades`, {user_id: nedId}); check("only an admin undoes trades", r.status === 403, r);
  r = await call("ada", `/admin/markets/${tgt}/undo-trades`, {user_id: nedId}); check("admin undoes one person's trades", r.status === 200 && near(r.data.refunded, 40), r);
  r = await call("ned", "/me"); check("they get back what they put in", near(r.data.user.balance, nedCashNow + 40, 1e-6), r);
  r = await call("ned", `/markets/${tgt}`); check("their holding is gone", r.data.position.yes === 0 && r.data.trades.every((x: {name: string}) => x.name !== "Ned"), r.data.position);
  check("and the price is as if they never traded", near(r.data.market.q_yes, 0, 1e-6) && near(r.data.market.q_no, mktBefore.q_no, 1e-6) && r.data.market.p_yes < mktBefore.p_yes, r.data.market);
  // cancelling a traded market refunds everyone
  const miaCashNow = (await call("mia", "/me")).data.user.balance;
  r = await call("ada", `/admin/markets/${tgt}/cancel`, {reason: "badly worded"}); check("admin cancels a traded market", r.status === 200 && r.data.trades === 1 && near(r.data.refunded, 25), r);
  r = await call("mia", "/me"); check("and everyone is refunded", near(r.data.user.balance, miaCashNow + 25, 1e-6), r);
  r = await call("ned", "/markets", {question: "Already settled?", description: "", closes_at: closes}); const settled = r.data.id;
  await call("ada", `/markets/${settled}/resolve`, {outcome: "yes"});
  r = await call("ada", `/admin/markets/${settled}/cancel`, {reason: "too late"}); check("a resolved market can't be cancelled", r.status === 400, r);
  // undoing trades in a market with several outcomes
  r = await call("ned", "/markets", {question: "Undo with outcomes?", description: "Pick one.", closes_at: closes, type: "multi", outcomes: ["A", "B", "C"]}); const und = r.data.id;
  await call("mia", `/markets/${und}/trade`, {side: "o1", action: "buy", amount: 30});
  const evenOdds = (await call(null, `/markets/${und}`)).data.market.outcomes.map(() => 1 / 3);
  const nedBefore = (await call("ned", "/me")).data.user.balance;
  r = await call("ned", `/markets/${und}/trade`, {side: "o2", action: "buy", amount: 50});
  r = await call("ada", `/admin/markets/${und}/undo-trades`, {user_id: nedId}); check("undo works with several outcomes", r.status === 200 && near(r.data.refunded, 50), r);
  r = await call("ned", "/me"); check("and returns the credits", near(r.data.user.balance, nedBefore, 1e-6), r);
  r = await call("ada", `/admin/markets/${und}/undo-trades`, {user_id: miaId});
  r = await call(null, `/markets/${und}`); check("with everyone undone the odds are even again", r.data.market.outcomes.every((o: {price: number}, n: number) => near(o.price, evenOdds[n], 1e-9)), r.data.market.outcomes);
  r = await call("ned", "/portfolio"); check("the portfolio still loads after an undo", r.status === 200, r);
  // moderating the general chat
  r = await call("ned", "/chat/general", {message: "buy my course notes"}); const chatId = r.data.id;
  r = await call("ned", `/admin/chat/${chatId}/delete`, {}); check("only staff delete chat messages", r.status === 403, r);
  r = await call("mia", `/admin/chat/${chatId}/delete`, {}); check("a moderator deletes a chat message", r.status === 200, r);
  r = await call("mia", "/chat/general"); check("which is then gone", r.data.messages.every((m: {id: number}) => m.id !== chatId), r.data.messages);
  // the log
  r = await call("mia", "/admin/overview");
  check("every action is logged, with who did it", r.status === 200 && r.data.log.length >= 8
    && r.data.log.some((l: {actor: string; action: string}) => l.actor === "Ada" && l.action === "undid trades")
    && r.data.log.some((l: {actor: string; action: string; target: string}) => l.actor === "Mia" && l.action === "suspended" && l.target === "Ned"), r.data.log);
  r = await call("ada", `/admin/users/${miaId}/role`, {role: "user"}); r = await call("mia", "/admin/overview"); check("a removed moderator loses access", r.status === 403, r);

  // --- pages
  let page = await fetch(BASE + "/m/1").then(x => x.text());
  check("market page carries its own preview title", page.includes('property="og:title" content="Rain tomorrow?"'), page.slice(0, 600));
  page = await fetch(BASE + `/m/${pm}`).then(x => x.text());
  check("private market page gives nothing away", !page.includes("Private question"), null);
  check("bad unsubscribe link is refused", (await fetch(BASE + "/unsubscribe?t=nope")).status === 404);
}

try { await run(); } catch (e) { failed++; console.error(e instanceof Error ? e.stack : e); }
stop();
mail.close();
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
