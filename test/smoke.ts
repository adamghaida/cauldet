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
  r = await call("cy", "/markets", {question: "  rain TOMORROW!! ", description: "", closes_at: closes});
  check("a duplicate of an open market is refused", r.status === 409 && r.data.error.includes("Rain tomorrow?"), r);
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

  // --- the 1%-99% limit: a trade moves the price only that far; the rest fills at the limit's flat price
  r = await call("bob", "/markets/1/trade", {side: "yes", action: "buy", amount: 1000});
  const curve = 100 * Math.log(50); // credits that take a fresh market from 50% to 99%
  check("all-in buy spends everything and stops the price at 99%", r.status === 200 && near(r.data.p_yes, 0.99, 1e-9) && near(r.data.credits, 1000)
    && r.data.unspent === 0 && near(r.data.shares, 100 * Math.log(99) + (1000 - curve) / 0.99, 1e-6), r);
  check("heavy buying at the limit is warned", typeof r.data.warning === "string" && r.data.warning.includes("99% limit"), r);
  r = await call("cy", "/markets/1/trade", {side: "yes", action: "buy", amount: 10});
  check("buying at 99% fills at 0.99 a share without moving the price", r.status === 200 && near(r.data.shares, 10 / 0.99) && near(r.data.p_yes, 0.99, 1e-9), r);
  check("a small limit-price buy carries no warning", r.data.warning === null, r);
  r = await call("bob", "/markets/1"); check("limit-price buys are counted for the buyer", near(r.data.limit_buys, 1000 - curve, 1e-6) && r.data.limit_buy_warn === 300, r.data.limit_buys);
  r = await call("ada", "/admin/users");
  check("admin sees who is buying at the limit", near(r.data.users.find((u: {name: string}) => u.name === "Bob").limit_buys, 1000 - curve, 1e-6)
    && near(r.data.users.find((u: {name: string}) => u.name === "Cy").limit_buys, 10) && r.data.users.find((u: {name: string}) => u.name === "Ada").limit_buys === 0, r);
  r = await call("cy", "/markets/1/trade", {side: "no", action: "buy", amount: 100});
  check("can't buy NO while holding YES: one position per market", r.status === 400 && r.data.error.includes("one position per market"), r);
  r = await call("ada", "/markets/1/trade", {side: "no", action: "buy", amount: 100}); check("the other side moves the price back", r.status === 200 && r.data.p_yes < 0.99, r);
  const adaNo = r.data.shares;
  r = await call("ada", "/markets/1/trade", {side: "yes", action: "buy", amount: 10}); check("can't buy YES while holding NO", r.status === 400, r);
  r = await call("cy", "/markets/1/trade", {side: "yes", action: "buy", amount: 600}); check("adding to the side you hold is fine, and the price returns to the limit", near(r.data.p_yes, 0.99, 1e-9), r);
  r = await call("ada", "/markets/1/trade", {side: "no", action: "sell", amount: 10});
  check("selling at the 1% end pays 0.01 a share without moving the price", r.status === 200 && near(r.data.credits, -0.1) && near(r.data.p_yes, 0.99, 1e-9) && r.data.unsold === 0, r);
  r = await call("ada", "/markets/1/trade", {side: "no", action: "sell", amount: adaNo}); check("still can't sell more than held", r.status === 400, r);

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

  // --- a question with several answers: each answer is its own YES/NO market
  r = await call("cy", "/markets", {question: "Who wins?", description: "", closes_at: closes, answers: ["Sara"]}); check("one answer isn't enough", r.status === 400, r);
  r = await call("cy", "/markets", {question: "Who wins?", description: "", closes_at: closes, answers: ["Sara", "sara"]}); check("answers must differ", r.status === 400, r);
  r = await call("cy", "/markets", {question: "Who wins?", description: "By vote count.", closes_at: closes, answers: ["Sara", "Omar", "Lina"]});
  check("create a question with answers", r.status === 200, r);
  const ev = r.data.id;
  r = await call(null, "/markets");
  const listed = r.data.markets.find((m: {id: number}) => m.id === ev);
  check("the list shows the question once, with its answers at even odds", listed && listed.multi && listed.answers.length === 3
    && listed.answers.every((a: {p_yes: number}) => near(a.p_yes, 1 / 3)) && r.data.markets.every((m: {parent_id: number | null}) => m.parent_id === null), listed);
  const [sara, omar, lina] = [...listed.answers].sort((a: {id: number}, b: {id: number}) => a.id - b.id).map((a: {id: number}) => a.id);
  r = await call("cy", `/markets/${ev}/trade`, {side: "yes", action: "buy", amount: 10}); check("the question itself can't be traded", r.status === 400, r);
  r = await call("cy", `/markets/${sara}/trade`, {side: "yes", action: "buy", amount: 50}); check("an answer trades like any market", r.status === 200 && r.data.p_yes > 1 / 3, r);
  const saraShares = r.data.shares;
  r = await call("cy", `/markets/${omar}/trade`, {side: "yes", action: "buy", amount: 20}); check("and so does another answer", r.status === 200, r);
  r = await call(null, `/markets/${sara}`);
  check("an answer's page names its question", r.data.parent.id === ev && r.data.parent.question === "Who wins?" && r.data.market.answer === "Sara"
    && r.data.market.question === "Who wins? — Sara" && near(r.data.history[0].p, 1 / 3), r.data);
  r = await call(null, `/markets/${ev}`);
  check("the question's page lists answers, likeliest first, with all their volume", r.data.market.answers[0].id === sara && near(r.data.market.volume, 70) && r.data.market.traders === 1, r.data.market);
  r = await call("ada", `/markets/${ev}/resolve`, {outcome: "yes"}); check("a question isn't resolved YES or NO", r.status === 400, r);
  r = await call("cy", `/markets/${ev}/resolve-answer`, {answer_id: sara}); check("only the admin picks the winner", r.status === 403, r);
  r = await call("ada", `/markets/${ev}/resolve-answer`, {answer_id: 1}); check("the winner must be one of its answers", r.status === 400, r);
  const cyCash = (await call("cy", "/me")).data.user.balance;
  r = await call("ada", `/markets/${ev}/resolve-answer`, {answer_id: sara}); check("admin picks the winner", r.status === 200, r);
  r = await call("cy", "/me"); check("the winning answer pays, the others don't", near(r.data.user.balance, cyCash + saraShares, 1e-6), r);
  r = await call(null, `/markets/${ev}`);
  check("every answer is settled", r.data.market.status === "resolved" && r.data.market.answers[0].outcome === "yes"
    && r.data.market.answers.slice(1).every((a: {outcome: string}) => a.outcome === "no"), r.data.market);
  r = await call("cy", `/markets/${lina}/trade`, {side: "yes", action: "buy", amount: 10}); check("no trading on a settled answer", r.status === 400, r);
  r = await call("bob", "/markets", {question: "Secret pick?", description: "", closes_at: closes, group_id: gid, answers: ["A", "B"]});
  const hidden = r.data.id;
  r = await call("ada", `/markets/${hidden + 1}`); check("a private group's answers stay hidden", r.status === 404, r);
  let evPage = await fetch(BASE + `/m/${ev}`).then(x => x.text());
  check("a question's link preview names the winner", evPage.includes("3 answers · Sara won"), evPage.slice(0, 900));

  // --- sub-markets under a yes/no market
  r = await call("cy", "/markets", {question: "Will it snow?", description: "", closes_at: closes}); const snow = r.data.id;
  r = await call("bob", `/markets/${snow}/answers`, {answer: "Yes, over 10cm"}); check("others can't add a sub-market", r.status === 403, r);
  r = await call("ada", `/markets/${snow}/answers`, {answer: "Yes, over 10cm"}); check("not even the admin: only the creator", r.status === 403, r);
  r = await call("ada", `/markets/${snow}`); check("so only the creator is offered it", r.data.can_add === false && r.data.can_resolve === true, r.data.can_add);
  r = await call("cy", `/markets/${snow}/answers`, {answer: "Yes, over 10cm"}); check("the creator adds a sub-market", r.status === 200, r);
  const deep = r.data.id;
  r = await call("cy", `/markets/${snow}/answers`, {answer: "yes, over 10CM"}); check("no duplicate sub-markets", r.status === 400, r);
  r = await call("cy", `/markets/${deep}/answers`, {answer: "deeper"}); check("a sub-market has no sub-markets", r.status === 400, r);
  r = await call("cy", `/markets/${snow}/trade`, {side: "yes", action: "buy", amount: 20}); check("the main market still trades", r.status === 200, r);
  r = await call("bob", `/markets/${deep}/trade`, {side: "no", action: "buy", amount: 30}); check("a sub-market trades and starts at 50%", r.status === 200 && r.data.p_yes < 0.5, r);
  const deepNo = r.data.shares;
  r = await call(null, `/markets/${snow}`);
  check("the market lists its sub-markets and keeps its own odds", !r.data.market.multi && r.data.market.answers.length === 1 && r.data.market.answers[0].answer === "Yes, over 10cm"
    && r.data.market.p_yes > 0.5 && r.data.market.traders === 2, r.data.market);
  r = await call(null, "/markets"); check("a sub-market isn't listed on its own", r.data.markets.every((m: {id: number}) => m.id !== deep)
    && r.data.markets.find((m: {id: number}) => m.id === snow).answers.length === 1, r);
  r = await call(null, `/markets/${deep}`); check("a sub-market names its market", r.data.parent.id === snow && near(r.data.history[0].p, 0.5), r.data.parent);
  const bobBefore = (await call("bob", "/me")).data.user.balance;
  r = await call("ada", `/markets/${snow}/resolve`, {outcome: "no"}); check("resolving the market NO", r.status === 200, r);
  r = await call(null, `/markets/${deep}`); check("resolves its sub-markets NO too", r.data.market.status === "resolved" && r.data.market.outcome === "no", r.data.market);
  r = await call("bob", "/me"); check("and pays their NO holders", near(r.data.user.balance, bobBefore + deepNo, 1e-6), r);

  // --- comments
  r = await call(null, "/markets/1/comments", {body: "hi"}); check("visitor can't comment", r.status === 401, r);
  r = await call("cy", "/markets/1/comments", {body: "   "}); check("blank comment refused", r.status === 400, r);
  r = await call("cy", "/markets/1/comments", {body: "The forecast says rain."}); check("comment posts", r.status === 200, r);
  const cid = r.data.id;
  r = await call(null, "/markets/1");
  check("visitor reads comments, with what the author holds", r.data.comments.length === 1 && r.data.comments[0].body === "The forecast says rain."
    && r.data.comments[0].holds === "yes" && r.data.comments[0].can_delete === false && !JSON.stringify(r.data.comments).includes("@"), r.data.comments);
  r = await call("bob", `/comments/${cid}/delete`, {}); check("others can't delete a comment", r.status === 403, r);
  r = await call("cy", "/markets/1"); check("author may delete", r.data.comments[0].can_delete === true, r.data.comments);
  r = await call("ada", `/comments/${cid}/delete`, {}); check("admin deletes a comment", r.status === 200, r);
  r = await call("ada", "/markets/1/comments", {body: "x"}); const own = r.data.id;
  r = await call("ada", `/comments/${own}/delete`, {}); check("author deletes own comment", r.status === 200, r);
  r = await call(null, "/markets/1"); check("deleted comments are gone", r.data.comments.length === 0, r.data.comments);
  r = await call("ada", `/markets/${pm}/comments`, {body: "x"}); check("no commenting on a market you can't see", r.status === 404, r);
  r = await call("cy", `/markets/${pm}/comments`, {body: "members only"}); check("member comments in a private group", r.status === 200, r);
  const gc = r.data.id;
  r = await call("ada", `/comments/${gc}/delete`, {}); check("outsider admin can't reach a private comment", r.status === 404, r);
  r = await call("bob", `/comments/${gc}/delete`, {}); check("group owner deletes a comment", r.status === 200, r);
  for (let i = 0; i < 10; i++) await call("bob", "/markets/1/comments", {body: "spam " + i});
  r = await call("bob", "/markets/1/comments", {body: "one too many"}); check("comment flood is stopped", r.status === 429, r);

  // --- admin page and settings
  r = await call("bob", "/admin/users"); check("People page is admin-only", r.status === 403, r);
  r = await call("ada", "/admin/users"); check("admin sees everyone's email", r.status === 200 && r.data.users.length === 3 && r.data.users.every((u: {email: string}) => u.email.includes("@")), r);
  r = await call(null, "/leaderboard"); check("no emails on public pages", !JSON.stringify(r.data).includes("@"), r);
  r = await call("bob", "/settings", {notify: false}); check("emails can be switched off", r.status === 200 && r.data.user.notify === false, r);

  // --- pages
  let page = await fetch(BASE + "/m/1").then(x => x.text());
  check("market page carries its own preview title", page.includes('property="og:title" content="Rain tomorrow?"'), page.slice(0, 600));
  page = await fetch(BASE + `/m/${pm}`).then(x => x.text());
  check("private market page gives nothing away", !page.includes("Private question"), null);
  for (const path of ["/leaderboard", "/groups/new", "/new/1", "/settings", "/g/1", "/i/abcdefghijklmnop"]) {
    const res = await fetch(BASE + path);
    check(`${path} serves the page`, res.status === 200 && (await res.text()).includes('src="/app.js"'), res.status);
  }
  check("an unknown address is not found", (await fetch(BASE + "/nonsense")).status === 404);
  const signIn = await fetch(BASE + "/login?next=%2Fm%2F1", {redirect: "manual"});
  check("sign-in returns to the page it came from", signIn.status === 302 && signIn.headers.get("Location") === "/m/1", signIn.headers.get("Location"));
  const sneaky = await fetch(BASE + "/login?next=%2F%2Fevil.example", {redirect: "manual"});
  check("sign-in won't redirect off the site", sneaky.headers.get("Location") === "/", sneaky.headers.get("Location"));
  check("bad unsubscribe link is refused", (await fetch(BASE + "/unsubscribe?t=nope")).status === 404);
}

try { await run(); } catch (e) { failed++; console.error(e instanceof Error ? e.stack : e); }
stop();
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
