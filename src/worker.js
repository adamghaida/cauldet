// Cauldet: a tiny in-game-credit prediction market on Cloudflare Workers + D1.
// Anyone with a link can look. To join and trade you sign in at /login, which Cloudflare Access
// guards: it makes each visitor prove they own a CMU email. There are no passwords here.
// The first person to join becomes the admin, who resolves markets.

import {cardPng} from "./card.js";

const START_BALANCE = 1000;   // credits every new account gets
const LIQUIDITY = 100;        // LMSR "b": higher = prices move less per credit
const PRICE_FLOOR = 0.01;     // no trade can push the chance of YES below 1% or above 99%
const EDGE = Math.log((1 - PRICE_FLOOR) / PRICE_FLOOR); // how far ahead one side's shares are at that limit, in units of b

class ApiError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// ---- market maker (LMSR) ----------------------------------------------------

function lmsrCost(b, q1, q2) {
  const a = q1 / b, c = q2 / b, m = Math.max(a, c);
  return b * (m + Math.log(Math.exp(a - m) + Math.exp(c - m)));
}

function priceYes(b, qYes, qNo) {
  const x = Math.max(-700, Math.min(700, (qNo - qYes) / b));
  return 1 / (1 + Math.exp(x));
}

function sharesForCredits(b, qSide, qOther, credits) {
  const m = (lmsrCost(b, qSide, qOther) + credits) / b;
  return b * (m + Math.log1p(-Math.exp(qOther / b - m))) - qSide;
}

// ---- helpers ------------------------------------------------------------------

const now = () => Date.now() / 1000;

// Dates in emails and link previews are written out on the server, so they need a fixed time zone.
const TIME_ZONE = "Asia/Qatar";
const dateText = ts => new Date(ts * 1000).toLocaleDateString("en-US", {month: "short", day: "numeric", year: "numeric", timeZone: TIME_ZONE});

// "Closes Jan 1, 2027", "Closed Jan 1, 2027" or "Resolved Dec 20, 2026".
const deadlineText = m => m.status === "resolved" ? `Resolved ${dateText(m.resolved_at)}`
  : `${m.closes_at <= now() ? "Closed" : "Closes"} ${dateText(m.closes_at)}`;

// ---- identity: verify the token Cloudflare Access attaches to every request ----

const b64url = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
const b64urlJson = s => JSON.parse(new TextDecoder().decode(b64url(s)));

let keyCache = {team: "", at: 0, keys: []};

// Signing keys are cached for an hour. `refresh` asks for a newer copy (keys rotate), at most once a minute.
async function accessKeys(team, fetchFn, refresh) {
  const age = Date.now() - keyCache.at;
  if (keyCache.team !== team || age > 3600e3 || (refresh && age > 60e3)) {
    let res;
    try { res = await fetchFn(`https://${team}/cdn-cgi/access/certs`); } catch (e) { res = null; }
    if (!res || !res.ok) throw new ApiError(503, "Sign-in is temporarily unavailable. Try again shortly.");
    keyCache = {team, at: Date.now(), keys: (await res.json()).keys || []};
  }
  return keyCache.keys;
}

// Returns the token's claims if it is a valid, unexpired Access token for this app; otherwise null.
export async function verifyAccessJwt(token, team, aud, fetchFn = fetch) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) return null;
  let header, claims, signature;
  try {
    header = b64urlJson(parts[0]); claims = b64urlJson(parts[1]); signature = b64url(parts[2]);
  } catch (e) { return null; }
  if (header.alg !== "RS256" || !header.kid) return null;
  let jwk = (await accessKeys(team, fetchFn)).find(k => k.kid === header.kid);
  if (!jwk) jwk = (await accessKeys(team, fetchFn, true)).find(k => k.kid === header.kid); // keys rotate
  if (!jwk) return null;
  const key = await crypto.subtle.importKey("jwk", jwk, {name: "RSASSA-PKCS1-v1_5", hash: "SHA-256"}, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, new TextEncoder().encode(parts[0] + "." + parts[1]));
  if (!ok) return null;
  const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!auds.includes(aud)) return null;
  if (claims.iss !== `https://${team}`) return null;
  if (typeof claims.exp !== "number" || claims.exp <= now()) return null;
  if (typeof claims.nbf === "number" && claims.nbf > now() + 60) return null;
  return claims;
}

// No "+" in the name part: plus-addressing would let one inbox open many accounts,
// each with a fresh starting balance.
function emailAllowed(email, domain) {
  const escaped = domain.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^[a-z0-9._-]+@([a-z0-9-]+\\.)*${escaped}$`).test(email);
}

const SESSION_COOKIE = "cauldet_session";

function cookie(request, name) {
  for (const part of (request.headers.get("Cookie") || "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return "";
}

// The Access token for this request: Cloudflare attaches it as a header on /login (the one
// guarded path), and /login hands it to the browser as a cookie for every other path.
const accessToken = request => request.headers.get("Cf-Access-Jwt-Assertion") || cookie(request, SESSION_COOKIE);

// The verified CMU email of whoever is making this request, or null for a visitor who isn't signed in.
async function identify(request, env, domain) {
  let email;
  if (env.DEV_EMAIL) {
    // Local development only: DEV_EMAIL lives in .dev.vars, which `wrangler deploy` never uploads.
    // Never set it on the deployed Worker; it switches the CMU sign-in check off.
    // Send "X-Dev-Email: anon" to act as a signed-out visitor.
    email = request.headers.get("X-Dev-Email") || env.DEV_EMAIL;
    if (email === "anon") return null;
  } else {
    if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return null;
    const token = accessToken(request);
    const claims = token && await verifyAccessJwt(token, env.ACCESS_TEAM_DOMAIN, env.ACCESS_AUD);
    if (!claims || typeof claims.email !== "string") return null;
    email = claims.email;
  }
  email = email.trim().toLowerCase();
  return emailAllowed(email, domain) ? email : null;
}

const userJson = u => ({id: u.id, name: u.name, email: u.email, balance: u.balance, is_admin: !!u.is_admin,
                        notify: u.notify !== 0});

const marketJson = m => ({
  id: m.id, question: m.question, description: m.description, creator: m.creator,
  status: m.status, outcome: m.outcome, closes_at: m.closes_at, created: m.created, b: m.b,
  q_yes: m.q_yes, q_no: m.q_no, p_yes: priceYes(m.b, m.q_yes, m.q_no),
  volume: m.volume, traders: m.traders,
  group: m.group_id ? {id: m.group_id, name: m.group_name, is_private: !!m.group_private} : null,
});

const MARKET_SELECT = `
SELECT m.*, u.name AS creator,
       g.name AS group_name, g.is_private AS group_private, g.owner_id AS group_owner,
       COALESCE((SELECT SUM(ABS(credits)) FROM trades t WHERE t.market_id = m.id), 0) AS volume,
       (SELECT COUNT(DISTINCT user_id) FROM trades t WHERE t.market_id = m.id) AS traders
FROM markets m JOIN users u ON u.id = m.creator_id LEFT JOIN groups g ON g.id = m.group_id`;

// True for markets this person may see: campus-wide ones, ones in public groups,
// and ones in private groups they belong to. Takes one bound value, the user id.
const VISIBLE = `(m.group_id IS NULL OR g.is_private = 0 OR EXISTS
  (SELECT 1 FROM group_members gm WHERE gm.group_id = m.group_id AND gm.user_id = ?))`;

const uidOf = ctx => ctx.user ? ctx.user.id : -1;

// A market the person can't see looks the same as one that doesn't exist.
async function getMarket(db, id, uid) {
  const m = await db.prepare(MARKET_SELECT + " WHERE m.id = ? AND " + VISIBLE).bind(id, uid).first();
  if (!m) throw new ApiError(404, "No such market.");
  return m;
}

function textField(data, key, lo, hi, label) {
  let v = data[key];
  if (typeof v !== "string") throw new ApiError(400, `${label} is required.`);
  v = v.trim();
  if (v.length < lo || v.length > hi) throw new ApiError(400, `${label} must be ${lo}-${hi} characters.`);
  return v;
}

function numberField(data, key, label) {
  const v = data[key];
  if (typeof v !== "number" || !Number.isFinite(v)) throw new ApiError(400, `${label} must be a number.`);
  return v;
}

// Fails the surrounding batch unless the market is still open at the version we read.
const guard = (db, id, version) => db.prepare(
  `INSERT INTO guard (ok) SELECT NULL WHERE NOT EXISTS
     (SELECT 1 FROM markets WHERE id = ? AND version = ? AND status = 'open')`).bind(id, version);

// Runs `attempt` again if another write changed the market in between.
async function withRetry(attempt) {
  for (let i = 0; ; i++) {
    try {
      return await attempt();
    } catch (e) {
      const msg = String(e && e.message);
      if (msg.includes("guard.ok")) {
        if (i < 5) continue;
        throw new ApiError(409, "This market is busy. Try again.");
      }
      if (msg.includes("CHECK constraint")) throw new ApiError(400, "You don't have enough for that trade.");
      throw e;
    }
  }
}

// ---- endpoints ------------------------------------------------------------------

async function join(ctx, data) {
  if (ctx.user) throw new ApiError(409, "You already have an account.");
  const name = textField(data, "name", 2, 40, "Display name");
  try {
    await ctx.db.prepare(
      `INSERT INTO users (email, name, balance, is_admin, created, unsub_token)
       VALUES (?, ?, ?, (SELECT COUNT(*) = 0 FROM users), ?, lower(hex(randomblob(16))))`)
      .bind(ctx.email, name, START_BALANCE, now()).run();
  } catch (e) {
    if (String(e.message).includes("UNIQUE")) throw new ApiError(409, "You already have an account.");
    throw e;
  }
  const u = await ctx.db.prepare("SELECT * FROM users WHERE email = ?").bind(ctx.email).first();
  return {user: userJson(u)};
}

async function me(ctx) {
  return {user: ctx.user ? userJson(ctx.user) : null, email: ctx.email};
}

async function listMarkets(ctx) {
  const {results} = await ctx.db.prepare(MARKET_SELECT + " WHERE " + VISIBLE +
    " ORDER BY m.status = 'open' DESC, m.created DESC").bind(uidOf(ctx)).all();
  return {markets: results.map(marketJson)};
}

async function marketDetail(ctx, id) {
  const m = await getMarket(ctx.db, id, uidOf(ctx));
  const [hist, recent, pos] = await ctx.db.batch([
    ctx.db.prepare(`SELECT ts, p FROM (SELECT id, ts, p_yes_after AS p FROM trades WHERE market_id = ?
                    ORDER BY id DESC LIMIT 1000) ORDER BY id`).bind(id), // the chart shows the latest 1,000 trades
    ctx.db.prepare(`SELECT u.name, t.side, t.shares, t.credits, t.ts FROM trades t
                    JOIN users u ON u.id = t.user_id WHERE t.market_id = ? ORDER BY t.id DESC LIMIT 20`).bind(id),
    ctx.db.prepare("SELECT yes, no FROM positions WHERE user_id = ? AND market_id = ?").bind(ctx.user ? ctx.user.id : -1, id),
  ]);
  return {
    market: marketJson(m),
    can_resolve: !!ctx.user && (!!ctx.user.is_admin || m.group_owner === ctx.user.id),
    history: [{ts: m.created, p: 0.5}, ...hist.results],
    trades: recent.results,
    position: pos.results[0] || {yes: 0, no: 0},
  };
}

async function createMarket(ctx, data) {
  const question = typeof data.question === "string" ? data.question.trim() : "";
  if (!question) throw new ApiError(400, "Question is required.");
  const description = textField(data, "description", 0, 2000, "Resolution criteria");
  const closesAt = numberField(data, "closes_at", "Closing time");
  if (closesAt <= now()) throw new ApiError(400, "Closing time must be in the future.");
  if (closesAt > now() + 10 * 365 * 86400) throw new ApiError(400, "Closing time is too far away.");
  let groupId = null;
  if (data.group_id != null) {
    groupId = numberField(data, "group_id", "Group");
    const member = Number.isSafeInteger(groupId) && await ctx.db.prepare(
      "SELECT 1 FROM group_members WHERE group_id = ? AND user_id = ?").bind(groupId, ctx.user.id).first();
    if (!member) throw new ApiError(403, "Join that group before adding a market to it.");
  }
  const res = await ctx.db.prepare(
    "INSERT INTO markets (question, description, creator_id, b, closes_at, created, group_id) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(question, description, ctx.user.id, LIQUIDITY, closesAt, now(), groupId).run();
  ctx.later(notifyNewMarket(ctx.env, ctx.db, res.meta.last_row_id));
  if (!ctx.env.DEV_EMAIL) ctx.later(prepareCard(ctx.env, res.meta.last_row_id)); // not in local development: it starts a browser
  return {id: res.meta.last_row_id};
}

async function trade(ctx, id, data) {
  const {db} = ctx, uid = ctx.user.id;
  const side = data.side, action = data.action;
  if (!["yes", "no"].includes(side) || !["buy", "sell"].includes(action)) throw new ApiError(400, "Bad trade.");
  const amount = numberField(data, "amount", action === "buy" ? "Amount" : "Shares");

  return withRetry(async () => {
    const m = await getMarket(db, id, uid);
    if (m.status !== "open") throw new ApiError(400, "This market is resolved.");
    if (m.closes_at <= now()) throw new ApiError(400, "Trading has closed on this market.");
    const [userRow, pos] = await db.batch([
      db.prepare("SELECT balance FROM users WHERE id = ?").bind(uid),
      db.prepare("SELECT yes, no FROM positions WHERE user_id = ? AND market_id = ?").bind(uid, id),
    ]);
    const balance = userRow.results[0].balance;
    const held = pos.results[0] ? pos.results[0][side] : 0;
    let [qSide, qOther] = side === "yes" ? [m.q_yes, m.q_no] : [m.q_no, m.q_yes];

    let deltaShares, deltaBalance;
    if (action === "buy") {
      if (amount < 1) throw new ApiError(400, "Minimum buy is 1 credit.");
      if (amount > balance + 1e-9) throw new ApiError(400, "You don't have that many credits.");
      // Markets are thin, so one person could otherwise slam a price to 0% or 100% with a single buy.
      // A buy that is too big fills as far as the 99% line; the rest of the credits stay with the buyer.
      const fits = lmsrCost(m.b, qOther + EDGE * m.b, qOther) - lmsrCost(m.b, qSide, qOther);
      if (fits < 0.01) throw new ApiError(400, `${side.toUpperCase()} is already at 99%, so there's nothing left to buy.`);
      const credits = Math.min(amount, balance, fits);
      deltaShares = sharesForCredits(m.b, qSide, qOther, credits);
      deltaBalance = -credits;
    } else {
      if (amount < 0.01) throw new ApiError(400, "Enter how many shares to sell (at least 0.01).");
      if (amount > held + 1e-6) throw new ApiError(400, `You only hold ${held.toFixed(2)} ${side.toUpperCase()} shares.`);
      // The same 1%-99% limit as buying: selling one side pushes the other side's price up.
      const other = side === "yes" ? "NO" : "YES";
      const fits = qSide - (qOther - EDGE * m.b);
      if (fits < 0.01) throw new ApiError(400, `${other} is already at 99%, so ${side.toUpperCase()} can't be sold right now.`);
      const shares = Math.min(amount, held, fits);
      deltaBalance = lmsrCost(m.b, qSide, qOther) - lmsrCost(m.b, qSide - shares, qOther);
      deltaShares = -shares;
    }
    qSide += deltaShares;
    const [qYes, qNo] = side === "yes" ? [qSide, qOther] : [qOther, qSide];
    const pAfter = priceYes(m.b, qYes, qNo);

    // One atomic batch: it all applies, or (stale market / not enough funds) none of it does.
    await db.batch([
      guard(db, id, m.version),
      db.prepare("UPDATE markets SET q_yes = ?, q_no = ?, version = version + 1 WHERE id = ?").bind(qYes, qNo, id),
      db.prepare("UPDATE users SET balance = balance + ? WHERE id = ?").bind(deltaBalance, uid),
      db.prepare("INSERT OR IGNORE INTO positions (user_id, market_id) VALUES (?, ?)").bind(uid, id),
      db.prepare(`UPDATE positions SET ${side} = ${side} + ? WHERE user_id = ? AND market_id = ?`).bind(deltaShares, uid, id),
      db.prepare("INSERT INTO trades (user_id, market_id, side, shares, credits, p_yes_after, ts) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .bind(uid, id, side, deltaShares, -deltaBalance, pAfter, now()),
    ]);
    return {shares: deltaShares, credits: -deltaBalance, p_yes: pAfter,
            unspent: action === "buy" ? Math.max(0, amount + deltaBalance) : 0,
            unsold: action === "sell" ? Math.max(0, amount + deltaShares) : 0};
  });
}

async function resolve(ctx, id, data) {
  const {db} = ctx;
  const outcome = data.outcome;
  if (!["yes", "no"].includes(outcome)) throw new ApiError(400, "Outcome must be yes or no.");
  return withRetry(async () => {
    const m = await getMarket(db, id, ctx.user.id);
    // The admin resolves campus-wide markets; a group's owner can also resolve that group's markets.
    if (!ctx.user.is_admin && m.group_owner !== ctx.user.id) {
      throw new ApiError(403, m.group_id ? "Only the group's owner or the admin can resolve this." : "Only the admin can resolve markets.");
    }
    if (m.status !== "open") throw new ApiError(400, "Already resolved.");
    // Each winning share pays 1 credit; losing shares pay nothing.
    await db.batch([
      guard(db, id, m.version),
      db.prepare(`UPDATE users SET balance = balance + (
                    SELECT ${outcome} FROM positions p WHERE p.user_id = users.id AND p.market_id = ?)
                  WHERE id IN (SELECT user_id FROM positions WHERE market_id = ?)`).bind(id, id),
      db.prepare("UPDATE markets SET status = 'resolved', outcome = ?, resolved_at = ?, version = version + 1 WHERE id = ?")
        .bind(outcome, now(), id),
    ]);
    ctx.later(notifyResolved(ctx.env, ctx.db, id));
    return {ok: true};
  });
}

async function portfolio(ctx) {
  const {results} = await ctx.db.prepare(
    `SELECT p.yes, p.no, m.id, m.question, m.status, m.outcome, m.b, m.q_yes, m.q_no
     FROM positions p JOIN markets m ON m.id = p.market_id
     WHERE p.user_id = ? AND (p.yes > 0.005 OR p.no > 0.005) ORDER BY m.status, m.id DESC`).bind(ctx.user.id).all();
  return {positions: results.map(r => {
    const p = priceYes(r.b, r.q_yes, r.q_no);
    const value = r.status === "open" ? r.yes * p + r.no * (1 - p) : r[r.outcome];
    return {market_id: r.id, question: r.question, status: r.status, outcome: r.outcome,
            yes: r.yes, no: r.no, p_yes: p, value};
  })};
}

// Everyone ranked by cash plus open positions at current prices.
async function ranking(db) {
  const [pos, users] = await db.batch([
    db.prepare(`SELECT p.user_id, p.yes, p.no, m.b, m.q_yes, m.q_no FROM positions p
                JOIN markets m ON m.id = p.market_id WHERE m.status = 'open'`),
    db.prepare("SELECT id, name, balance FROM users"),
  ]);
  const holdings = {};
  for (const r of pos.results) {
    const p = priceYes(r.b, r.q_yes, r.q_no);
    holdings[r.user_id] = (holdings[r.user_id] || 0) + r.yes * p + r.no * (1 - p);
  }
  const board = users.results.map(r => ({id: r.id, name: r.name, balance: r.balance,
                                         net_worth: r.balance + (holdings[r.id] || 0)}));
  return board.sort((a, b) => b.net_worth - a.net_worth);
}

async function leaderboard(ctx) {
  return {leaderboard: await ranking(ctx.db), start_balance: START_BALANCE};
}

// ---- email notifications ------------------------------------------------------------
// Sent through Resend (resend.com). Needs the RESEND_API_KEY secret plus MAIL_FROM and SITE_URL;
// without them nothing is sent and everything else works as usual.

const esc = s => String(s).replace(/[&<>"']/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c]));
const oneLine = s => String(s).replace(/\s+/g, " ").trim();
const mailReady = env => !!(env.RESEND_API_KEY && env.MAIL_FROM && env.SITE_URL);
const site = env => String(env.SITE_URL).replace(/\/+$/, "");

// messages: [{to, token, subject, heading, lines: [text], link, linkText}], one per person,
// because each carries that person's own unsubscribe link.
async function sendEmails(env, messages) {
  if (!mailReady(env)) return {sent: 0, error: "Email isn't set up yet."};
  let sent = 0;
  for (let i = 0; i < messages.length; i += 100) { // Resend takes up to 100 emails per request
    const batch = messages.slice(i, i + 100).map(m => {
      const unsub = `${site(env)}/unsubscribe?t=${m.token}`;
      const foot = "You get these because you have a Cauldet account. Credits are in-game points with no cash value.";
      return {
        from: env.MAIL_FROM, to: [m.to], subject: oneLine(m.subject).slice(0, 150),
        text: [m.heading, "", ...m.lines, "", `${m.linkText}: ${m.link}`, "", foot, `Unsubscribe: ${unsub}`].join("\n"),
        html: `<div style="font-family:Helvetica,Arial,sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#0a0a0a">
<p style="font-size:14px;margin:0 0 24px"><span style="color:#c41230">&#9679;</span> <b>cauldet</b></p>
<h1 style="font-size:24px;line-height:1.25;font-weight:500;margin:0 0 16px">${esc(m.heading)}</h1>
${m.lines.map(l => `<p style="font-size:15px;line-height:1.5;margin:0 0 12px">${esc(l)}</p>`).join("\n")}
<p style="margin:24px 0"><a href="${esc(m.link)}" style="background:#c41230;color:#fff;text-decoration:none;padding:12px 20px;font-size:15px;display:inline-block">${esc(m.linkText)}</a></p>
<p style="font-size:12px;line-height:1.5;color:#5c5c5c;border-top:1px solid #e4e4e4;padding-top:16px;margin:32px 0 0">${foot}
<a href="${esc(unsub)}" style="color:#5c5c5c">Unsubscribe</a></p></div>`,
        headers: {"List-Unsubscribe": `<${unsub}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click"},
      };
    });
    const res = await fetch((env.RESEND_API_URL || "https://api.resend.com") + "/emails/batch", {
      method: "POST", headers: {Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json",
                                "User-Agent": "cauldet"}, // Resend rejects requests with no User-Agent
      body: JSON.stringify(batch)});
    if (!res.ok) return {sent, error: `Resend answered ${res.status}: ${(await res.text()).slice(0, 300)}`};
    sent += batch.length;
  }
  return {sent};
}

// A new market emails everyone it's for (a group's members, or the whole campus), except its creator.
async function notifyNewMarket(env, db, id) {
  if (!mailReady(env)) return;
  const m = await db.prepare(MARKET_SELECT + " WHERE m.id = ?").bind(id).first();
  if (!m) return;
  // Someone creating markets in bulk shouldn't be able to flood inboxes: only their first three an hour send email.
  const recent = await db.prepare("SELECT COUNT(*) AS n FROM markets WHERE creator_id = ? AND created > ?")
    .bind(m.creator_id, now() - 3600).first();
  if (recent.n > 3) return;
  const {results} = await db.prepare(m.group_id
    ? `SELECT u.email, u.unsub_token FROM users u JOIN group_members gm ON gm.user_id = u.id
       WHERE gm.group_id = ?1 AND u.notify = 1 AND u.unsub_token IS NOT NULL AND u.id != ?2`
    : `SELECT u.email, u.unsub_token FROM users u
       WHERE ?1 IS NULL AND u.notify = 1 AND u.unsub_token IS NOT NULL AND u.id != ?2`).bind(m.group_id, m.creator_id).all();
  const lines = [`${m.creator} opened a new market${m.group_id ? ` in ${m.group_name}` : ""}. It starts at 50% and trading closes ${dateText(m.closes_at)}.`];
  if (m.description) lines.push(oneLine(m.description).slice(0, 300));
  const out = await sendEmails(env, results.map(u => ({
    to: u.email, token: u.unsub_token, subject: `New market: ${m.question}`,
    heading: m.question, lines, link: `${site(env)}/m/${id}`, linkText: "See the market"})));
  if (out.error) console.error("new-market email:", out.error);
}

// A resolution emails everyone who held shares in the market, with what they were paid.
async function notifyResolved(env, db, id) {
  if (!mailReady(env)) return;
  const m = await db.prepare(MARKET_SELECT + " WHERE m.id = ?").bind(id).first();
  if (!m || m.status !== "resolved") return;
  const {results} = await db.prepare(
    `SELECT u.email, u.unsub_token, p.yes, p.no FROM positions p JOIN users u ON u.id = p.user_id
     WHERE p.market_id = ? AND (p.yes > 0.005 OR p.no > 0.005) AND u.notify = 1 AND u.unsub_token IS NOT NULL`).bind(id).all();
  const OUT = m.outcome.toUpperCase();
  const out = await sendEmails(env, results.map(u => {
    const paid = Math.round(u[m.outcome]);
    const held = [u.yes > 0.005 && `${Math.round(u.yes)} YES`, u.no > 0.005 && `${Math.round(u.no)} NO`].filter(Boolean).join(" and ");
    return {to: u.email, token: u.unsub_token, subject: `Resolved ${OUT}: ${m.question}`,
      heading: `Resolved ${OUT}: ${m.question}`,
      lines: [`You held ${held} shares. ` + (paid > 0 ? `You were paid ${paid.toLocaleString("en-US")} credits.` : "They paid nothing this time.")],
      link: `${site(env)}/m/${id}`, linkText: "See the market"};
  }));
  if (out.error) console.error("resolution email:", out.error);
}

async function saveSettings(ctx, data) {
  if (typeof data.notify !== "boolean") throw new ApiError(400, "Bad setting.");
  await ctx.db.prepare("UPDATE users SET notify = ? WHERE id = ?").bind(data.notify ? 1 : 0, ctx.user.id).run();
  return {user: userJson({...ctx.user, notify: data.notify ? 1 : 0})};
}

// Admin only: send yourself one email, and get back exactly what the mail service said.
async function adminTestEmail(ctx) {
  if (!ctx.user.is_admin) throw new ApiError(403, "Only the admin can do this.");
  let token = ctx.user.unsub_token;
  if (!token) {
    await ctx.db.prepare("UPDATE users SET unsub_token = lower(hex(randomblob(16))) WHERE id = ?").bind(ctx.user.id).run();
    token = (await ctx.db.prepare("SELECT unsub_token FROM users WHERE id = ?").bind(ctx.user.id).first()).unsub_token;
  }
  const out = await sendEmails(ctx.env, [{to: ctx.user.email, token, subject: "Cauldet test email",
    heading: "Email is working", lines: ["This is a test from the People page. New markets and resolutions will arrive like this."],
    link: `${ctx.env.SITE_URL ? site(ctx.env) : ""}/#/`, linkText: "Open Cauldet"}]);
  if (out.error) throw new ApiError(502, out.error);
  return {ok: true, to: ctx.user.email};
}

// The page behind an email's unsubscribe link. Looking at it changes nothing (mail scanners
// open links); pressing the button, or a mail app's own one-click unsubscribe, does.
async function unsubscribe(request, env, url) {
  const token = url.searchParams.get("t") || "";
  const page = (title, body, status = 200) => new Response(
    `<!DOCTYPE html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Cauldet</title><body style="font-family:Helvetica,Arial,sans-serif;max-width:420px;margin:15vh auto;padding:0 24px;color:#0a0a0a">
<p style="font-size:14px"><span style="color:#c41230">&#9679;</span> <b>cauldet</b></p><h1 style="font-weight:500">${title}</h1>${body}</body></html>`,
    {status, headers: {"Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store"}});
  const user = /^[a-f0-9]{32}$/.test(token)
    && await env.DB.prepare("SELECT id, notify FROM users WHERE unsub_token = ?").bind(token).first();
  if (!user) return page("That link doesn't work", "<p>You can turn emails off from Settings on Cauldet instead.</p>", 404);
  if (request.method === "POST") {
    await env.DB.prepare("UPDATE users SET notify = 0 WHERE id = ?").bind(user.id).run();
    return page("You're unsubscribed", `<p>Cauldet won't email you again. You can turn emails back on from Settings.</p><p><a href="/" style="color:#c41230">Back to Cauldet</a></p>`);
  }
  if (!user.notify) return page("You're unsubscribed", `<p>Cauldet isn't emailing you.</p><p><a href="/" style="color:#c41230">Back to Cauldet</a></p>`);
  return page("Stop Cauldet emails?", `<p>No more emails about new markets or results.</p>
<form method="POST"><button style="font:inherit;background:#c41230;color:#fff;border:0;padding:12px 20px;cursor:pointer">Unsubscribe</button></form>`);
}

// Admin only: every account with its email. Emails are shown to nobody else.
async function adminUsers(ctx) {
  if (!ctx.user.is_admin) throw new ApiError(403, "Only the admin can see this.");
  const [{results}, board] = [await ctx.db.prepare(
    `SELECT u.id, u.name, u.email, u.is_admin, u.created, u.notify,
            (SELECT COUNT(*) FROM trades t WHERE t.user_id = u.id) AS trades,
            (SELECT MAX(ts) FROM trades t WHERE t.user_id = u.id) AS last_trade,
            (SELECT COUNT(*) FROM group_members gm WHERE gm.user_id = u.id) AS groups
     FROM users u ORDER BY u.created`).all(), await ranking(ctx.db)];
  const worth = new Map(board.map(r => [r.id, r]));
  return {mail_ready: mailReady(ctx.env), users: results.map(u => ({...u, is_admin: !!u.is_admin, notify: u.notify !== 0,
    balance: worth.get(u.id).balance, net_worth: worth.get(u.id).net_worth}))};
}

// ---- groups -------------------------------------------------------------------

const GROUP_SELECT = `
SELECT g.id, g.name, g.description, g.is_private, g.owner_id, g.invite_code, u.name AS owner,
       (SELECT COUNT(*) FROM group_members gm WHERE gm.group_id = g.id) AS members,
       (SELECT COUNT(*) FROM markets m WHERE m.group_id = g.id) AS markets,
       EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.user_id = ?) AS is_member
FROM groups g JOIN users u ON u.id = g.owner_id`;

// The invite code goes only to members: it is what lets someone into a private group.
const groupJson = (g, uid) => ({
  id: g.id, name: g.name, description: g.description, is_private: !!g.is_private, owner: g.owner,
  members: g.members, markets: g.markets, is_member: !!g.is_member, is_owner: g.owner_id === uid,
  invite_code: g.is_member ? g.invite_code : undefined,
});

function inviteCode() {
  const letters = "abcdefghjkmnpqrstuvwxyz"; // letters only, so a code never looks like an id
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), n => letters[n % letters.length]).join("");
}

// A private group looks the same to outsiders as one that doesn't exist.
async function getGroup(ctx, id) {
  const g = await ctx.db.prepare(GROUP_SELECT + " WHERE g.id = ?").bind(uidOf(ctx), id).first();
  if (!g || (g.is_private && !g.is_member)) throw new ApiError(404, "No such group.");
  return g;
}

async function listGroups(ctx) {
  const uid = uidOf(ctx);
  const {results} = await ctx.db.prepare(GROUP_SELECT + ` WHERE g.is_private = 0 OR EXISTS
      (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.user_id = ?)
    ORDER BY is_member DESC, members DESC, g.id DESC`).bind(uid, uid).all();
  return {groups: results.map(g => groupJson(g, uid))};
}

async function createGroup(ctx, data) {
  const name = textField(data, "name", 2, 60, "Group name");
  const description = textField(data, "description", 0, 500, "Description");
  const isPrivate = data.is_private === true ? 1 : 0;
  const code = inviteCode(), uid = ctx.user.id;
  // One batch: the group and its owner's membership appear together or not at all.
  await ctx.db.batch([
    ctx.db.prepare("INSERT INTO groups (name, description, owner_id, is_private, invite_code, created) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(name, description, uid, isPrivate, code, now()),
    ctx.db.prepare("INSERT INTO group_members (group_id, user_id, joined) SELECT id, ?, ? FROM groups WHERE invite_code = ?")
      .bind(uid, now(), code),
  ]);
  const g = await ctx.db.prepare("SELECT id FROM groups WHERE invite_code = ?").bind(code).first();
  return {id: g.id};
}

async function groupDetail(ctx, id) {
  const g = await getGroup(ctx, id), uid = uidOf(ctx);
  const [mk, mem] = await ctx.db.batch([
    ctx.db.prepare(MARKET_SELECT + " WHERE m.group_id = ? ORDER BY m.status = 'open' DESC, m.created DESC").bind(id),
    ctx.db.prepare("SELECT user_id FROM group_members WHERE group_id = ?").bind(id),
  ]);
  const ids = new Set(mem.results.map(r => r.user_id));
  return {
    group: groupJson(g, uid),
    markets: mk.results.map(marketJson),
    leaderboard: (await ranking(ctx.db)).filter(r => ids.has(r.id)),
    start_balance: START_BALANCE,
  };
}

const addMember = (ctx, groupId) => ctx.db.prepare(
  "INSERT OR IGNORE INTO group_members (group_id, user_id, joined) VALUES (?, ?, ?)").bind(groupId, ctx.user.id, now()).run();

// Public groups: anyone with an account can join. Private groups need the invite link.
async function joinGroup(ctx, id) {
  const g = await getGroup(ctx, id);
  if (g.is_private && !g.is_member) throw new ApiError(403, "This group is invite-only.");
  await addMember(ctx, id);
  return {id};
}

async function invitePreview(ctx, code) {
  const g = await ctx.db.prepare(GROUP_SELECT + " WHERE g.invite_code = ?").bind(uidOf(ctx), code).first();
  if (!g) throw new ApiError(404, "That invite link doesn't work.");
  return {group: {id: g.id, name: g.name, description: g.description, owner: g.owner,
                  members: g.members, is_private: !!g.is_private, is_member: !!g.is_member}};
}

async function acceptInvite(ctx, code) {
  const g = await ctx.db.prepare("SELECT id FROM groups WHERE invite_code = ?").bind(code).first();
  if (!g) throw new ApiError(404, "That invite link doesn't work.");
  await addMember(ctx, g.id);
  return {id: g.id};
}

async function leaveGroup(ctx, id) {
  const g = await getGroup(ctx, id);
  if (g.owner_id === ctx.user.id) throw new ApiError(400, "You own this group, so you can't leave it.");
  await ctx.db.prepare("DELETE FROM group_members WHERE group_id = ? AND user_id = ?").bind(id, ctx.user.id).run();
  return {ok: true};
}

// Who may call a route: anyone (reading is public), someone signed in with a CMU email,
// or someone who has also picked a display name.
const PUBLIC = 0, SIGNED_IN = 1, ACCOUNT = 2;
const ROUTES = [ // method, path pattern, handler, who
  ["GET", /^\/api\/me$/, me, PUBLIC],
  ["POST", /^\/api\/join$/, join, SIGNED_IN],
  ["GET", /^\/api\/markets$/, listMarkets, PUBLIC],
  ["POST", /^\/api\/markets$/, createMarket, ACCOUNT],
  ["GET", /^\/api\/markets\/(\d+)$/, marketDetail, PUBLIC],
  ["POST", /^\/api\/markets\/(\d+)\/trade$/, trade, ACCOUNT],
  ["POST", /^\/api\/markets\/(\d+)\/resolve$/, resolve, ACCOUNT],
  ["GET", /^\/api\/portfolio$/, portfolio, ACCOUNT],
  ["GET", /^\/api\/leaderboard$/, leaderboard, PUBLIC],
  ["GET", /^\/api\/admin\/users$/, adminUsers, ACCOUNT],
  ["POST", /^\/api\/admin\/test-email$/, adminTestEmail, ACCOUNT],
  ["POST", /^\/api\/settings$/, saveSettings, ACCOUNT],
  ["GET", /^\/api\/groups$/, listGroups, PUBLIC],
  ["POST", /^\/api\/groups$/, createGroup, ACCOUNT],
  ["GET", /^\/api\/groups\/(\d+)$/, groupDetail, PUBLIC],
  ["POST", /^\/api\/groups\/(\d+)\/join$/, joinGroup, ACCOUNT],
  ["POST", /^\/api\/groups\/(\d+)\/leave$/, leaveGroup, ACCOUNT],
  ["GET", /^\/api\/invites\/([a-z]{16})$/, invitePreview, PUBLIC],
  ["POST", /^\/api\/invites\/([a-z]{16})\/join$/, acceptInvite, ACCOUNT],
];

async function handle(request, env, exec) {
  const url = new URL(request.url);
  // `later` runs something (an email send) after the response has gone out, without failing the request.
  const later = p => { const q = p.catch(e => console.error(e && e.stack || e)); if (exec && exec.waitUntil) exec.waitUntil(q); };
  const ctx = {env, later, db: env.DB, domain: (env.ALLOWED_DOMAIN || "cmu.edu").toLowerCase(), email: null, user: null};
  const json = (code, obj) => {
    const headers = {"Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"};
    return new Response(JSON.stringify(obj), {status: code, headers});
  };
  try {
    let route, match;
    for (const r of ROUTES) {
      match = url.pathname.match(r[1]);
      if (r[0] === request.method && match) { route = r; break; }
    }
    if (!route) throw new ApiError(404, "Not found.");

    let data;
    if (request.method === "POST") {
      // Cross-site request forgery: another site can make a signed-in browser send a form-style POST,
      // but not one whose type is exactly application/json, and browsers label where a request came from.
      const type = (request.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
      if (type !== "application/json") throw new ApiError(415, "Send JSON.");
      const from = request.headers.get("Sec-Fetch-Site");
      if (from && from !== "same-origin") throw new ApiError(403, "Requests must come from this site.");
      if (Number(request.headers.get("Content-Length")) > 65536) throw new ApiError(413, "Too large.");
      const text = await request.text();
      if (text.length > 65536) throw new ApiError(413, "Too large.");
      try { data = JSON.parse(text || "{}"); } catch (e) { throw new ApiError(400, "Bad JSON."); }
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new ApiError(400, "Bad JSON.");
    }

    try {
      ctx.email = await identify(request, env, ctx.domain);
    } catch (e) { // sign-in check unavailable: reading still works, signed out
      if (route[3] !== PUBLIC) throw e;
    }
    if (route[3] !== PUBLIC && !ctx.email) throw new ApiError(401, `Sign in with your @${ctx.domain} email first.`);
    if (ctx.email) ctx.user = await ctx.db.prepare("SELECT * FROM users WHERE email = ?").bind(ctx.email).first();
    if (route[3] === ACCOUNT && !ctx.user) throw new ApiError(403, "Pick a display name first.");

    const args = match.slice(1).map(a => /^\d+$/.test(a) ? Number(a) : a); // ids are numbers, invite codes are letters
    if (!args.every(a => typeof a === "string" || Number.isSafeInteger(a))) throw new ApiError(404, "Not found.");
    return json(200, await route[2](ctx, ...args, data));
  } catch (e) {
    if (e instanceof ApiError) return json(e.code, {error: e.message});
    console.error(e && e.stack || e);
    return json(500, {error: "Server error."});
  }
}

// /login is the one path Cloudflare Access guards. By the time a request reaches here the visitor
// has proved their email, so keep their Access token in a cookie and send them back to the page.
async function login(request, env, url) {
  const next = url.searchParams.get("next") || "";
  const back = "/#" + (/^\/[a-z0-9/]{0,40}$/.test(next) ? next : "/");
  const headers = new Headers({Location: back, "Cache-Control": "no-store"});
  if (!env.DEV_EMAIL) {
    const domain = (env.ALLOWED_DOMAIN || "cmu.edu").toLowerCase();
    const token = request.headers.get("Cf-Access-Jwt-Assertion");
    const claims = token && env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD
      && await verifyAccessJwt(token, env.ACCESS_TEAM_DOMAIN, env.ACCESS_AUD);
    if (!claims || typeof claims.email !== "string" || !emailAllowed(claims.email.trim().toLowerCase(), domain)) {
      return new Response(`Sign-in didn't work. Use your @${domain} email.`, {status: 403});
    }
    const life = Math.max(0, Math.floor(claims.exp - now()));
    headers.append("Set-Cookie", `${SESSION_COOKIE}=${token}; Path=/; Max-Age=${life}; HttpOnly; Secure; SameSite=Lax`);
  }
  return new Response(null, {status: 302, headers});
}

function logout(env) {
  const headers = new Headers({Location: env.DEV_EMAIL ? "/" : "/cdn-cgi/access/logout", "Cache-Control": "no-store"});
  headers.append("Set-Cookie", `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
  return new Response(null, {status: 302, headers});
}

// ---- link previews ------------------------------------------------------------------
// Chat apps don't run the page; they read its <meta> tags. So /m/3, /g/2 and /i/<code> serve the
// normal page with tags describing that market, group or invite, and /og/... serves the picture,
// photographed from a small web page by Cloudflare's hosted browser (card.js is the fallback).
// Only what a signed-out visitor could see anyway is described: nothing from private groups.

const chance = p => (p < 0.01 ? "<1" : p > 0.99 ? ">99" : Math.round(p * 100)) + "%";

async function publicMarket(db, id) {
  return Number.isSafeInteger(id) ? db.prepare(MARKET_SELECT + " WHERE m.id = ? AND " + VISIBLE).bind(id, -1).first() : null;
}

async function previewFor(env, path) {
  const m = path.match(/^\/(m|g)\/(\d{1,15})$/), inv = path.match(/^\/i\/([a-z]{16})$/);
  if (m && m[1] === "m") {
    const mk = await publicMarket(env.DB, Number(m[2]));
    if (!mk) return null;
    const odds = mk.status === "resolved" ? `Resolved ${mk.outcome.toUpperCase()}` : `${chance(priceYes(mk.b, mk.q_yes, mk.q_no))} chance of YES`;
    const when = mk.status === "resolved" ? "" : ` · ${deadlineText(mk)}`;
    return {title: mk.question, description: `${odds}${when} · ${mk.traders} trader${mk.traders === 1 ? "" : "s"} · Cauldet, the CMU prediction market`,
            image: `/og/m/${mk.id}.png`};
  }
  if (m) {
    const g = await env.DB.prepare("SELECT name, description FROM groups WHERE id = ? AND is_private = 0").bind(Number(m[2])).first();
    return g && {title: `${g.name} on Cauldet`, description: oneLine(g.description) || "A group on Cauldet, the CMU prediction market."};
  }
  if (inv) {
    const g = await env.DB.prepare("SELECT name FROM groups WHERE invite_code = ?").bind(inv[1]).first();
    return g && {title: `Join ${g.name} on Cauldet`, description: "You're invited to a group on Cauldet, the CMU prediction market."};
  }
  return null;
}

// The single page, with its preview tags filled in for this address.
async function page(request, env, url) {
  const res = await env.ASSETS.fetch(new Request(new URL("/", url), {headers: request.headers}));
  let pv = null;
  try { pv = await previewFor(env, url.pathname); } catch (e) { console.error(e && e.stack || e); }
  const image = url.origin + (pv && pv.image || "/og/home.png");
  let rw = new HTMLRewriter().on("head", {element(el) {
    el.append(`<meta property="og:image" content="${esc(image)}"><meta property="og:image:width" content="1200">` +
      `<meta property="og:image:height" content="630"><meta property="og:url" content="${esc(url.origin + url.pathname)}">` +
      `<meta name="twitter:card" content="summary_large_image">`, {html: true});
  }});
  if (pv) {
    const set = value => ({element(el) { el.setAttribute("content", value); }});
    rw = rw.on("title", {element(el) { el.setInnerContent(`${pv.title} · Cauldet`); }})
      .on('meta[property="og:title"]', set(pv.title))
      .on('meta[property="og:description"]', set(pv.description))
      .on('meta[name="description"]', set(pv.description));
  }
  return rw.transform(res);
}

// The preview picture as a small web page, in the site's own style. Cloudflare's hosted browser
// photographs it at 1200x630.
function cardHtml(card) {
  const head = `<!DOCTYPE html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Hanken+Grotesk:wght@300;500;600&display=block">
<style>
  * { box-sizing: border-box; margin: 0; }
  body { width: 1200px; height: 630px; background: #fff; color: #0a0a0a; padding: 64px 72px;
         font-family: "Hanken Grotesk", "Helvetica Neue", Arial, sans-serif; display: flex; flex-direction: column; }
  .logo { display: flex; align-items: center; gap: 14px; font-size: 30px; font-weight: 600; letter-spacing: -0.02em; }
  .logo i { width: 18px; height: 18px; border-radius: 50%; background: #c41230; }
  .q { margin-top: 40px; font-size: 58px; line-height: 1.12; font-weight: 500; letter-spacing: -0.03em;
       display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
  .q.long { font-size: 46px; }
  .row { margin-top: auto; display: flex; align-items: baseline; gap: 24px; }
  .big { font-size: 190px; line-height: 0.85; font-weight: 300; letter-spacing: -0.05em; }
  .label { font-size: 28px; color: #5c5c5c; }
  .when { margin-left: auto; font-size: 28px; font-weight: 500; white-space: nowrap; }
  .meter { margin-top: 36px; height: 4px; background: #e4e4e4; }
  .meter i { display: block; height: 100%; background: #c41230; }
  .home { margin-top: auto; font-size: 150px; line-height: 0.95; font-weight: 500; letter-spacing: -0.05em; }
  .rule { margin-top: 44px; height: 4px; background: #c41230; }
</style></head><body><div class="logo"><i></i>cauldet</div>`;
  if (card.question == null) {
    return head + `<div class="home">cmu prediction<br>market</div><div class="rule"></div></body></html>`;
  }
  const share = card.outcome ? (card.outcome === "yes" ? 1 : 0) : card.p;
  return head + `<div class="q${card.question.length > 90 ? " long" : ""}">${esc(card.question)}</div>
<div class="row"><div class="big">${esc(card.outcome ? card.outcome.toUpperCase() : chance(card.p))}</div>
<div class="label">${card.outcome ? "resolved" : "chance of YES"}</div><div class="when">${esc(card.when)}</div></div>
<div class="meter"><i style="width:${(share * 100).toFixed(1)}%"></i></div></body></html>`;
}

// What a market's (or the site's) picture should currently show; null if it has no public picture.
async function cardFor(env, id) {
  if (id === 0) return {card: {}, sig: "home-2"};
  const mk = await publicMarket(env.DB, id);
  if (!mk) return null;
  const card = {question: mk.question, p: priceYes(mk.b, mk.q_yes, mk.q_no), outcome: mk.status === "resolved" ? mk.outcome : null,
                when: deadlineText(mk)};
  return {card, sig: JSON.stringify([3, card.question, card.outcome || chance(card.p), card.when])};
}

// Photographs the card with the hosted browser and keeps the picture. Throws if the browser
// isn't available (not set up, or over the day's allowance).
async function renderCard(env, id, want) {
  if (!env.BROWSER) throw new Error("No browser binding.");
  // The browser opens the card as a real page (/card/...) and waits for the network to go quiet,
  // so the typeface has loaded before the photo. Local development hands it the HTML directly.
  const what = env.DEV_EMAIL ? {html: cardHtml(want.card)} : {url: `${site(env)}/card/${id}`};
  const res = await env.BROWSER.quickAction("screenshot", {
    ...what, viewport: {width: 1200, height: 630}, gotoOptions: {waitUntil: "networkidle0"}});
  if (!res.ok) throw new Error(`Browser answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const png = await res.arrayBuffer();
  await env.DB.prepare("INSERT OR REPLACE INTO cards (id, sig, png, made) VALUES (?, ?, ?, ?)").bind(id, want.sig, png, now()).run();
  return png;
}

// Draws a market's picture ahead of time, so it's ready when the link is first shared.
async function prepareCard(env, id) {
  const want = await cardFor(env, id);
  if (want) await renderCard(env, id, want);
}

// The card as a page, for the hosted browser to photograph.
async function cardPage(env, path) {
  const m = path.match(/^\/card\/(\d{1,15})$/);
  const want = m && await cardFor(env, Number(m[1]));
  if (!want) return new Response("Not found", {status: 404});
  return new Response(cardHtml(want.card), {headers: {"Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store"}});
}

async function previewImage(env, path, exec) {
  const m = path.match(/^\/og\/m\/(\d{1,15})\.png$/);
  if (!m && path !== "/og/home.png") return new Response("Not found", {status: 404});
  const id = m ? Number(m[1]) : 0;
  const want = await cardFor(env, id);
  if (!want) return new Response("Not found", {status: 404});
  // Prices move, so apps may keep a market's picture for five minutes only.
  const send = (png, age) => new Response(png, {headers: {"Content-Type": "image/png", "Cache-Control": `public, max-age=${age}`}});
  const fresh = m ? 300 : 86400;
  const kept = await env.DB.prepare("SELECT sig, png FROM cards WHERE id = ?").bind(id).first();
  const quietly = p => p.catch(e => console.error("card:", e && e.message || e));
  if (kept) {
    // Out of date? Send the one we have straight away and redraw it for next time.
    if (kept.sig !== want.sig && exec) exec.waitUntil(quietly(renderCard(env, id, want)));
    return send(new Uint8Array(kept.png), kept.sig === want.sig ? fresh : 60);
  }
  try {
    return send(await renderCard(env, id, want), fresh);
  } catch (e) { // no browser right now: fall back to the plain hand-drawn picture, and don't keep it
    console.error("card:", e && e.message || e);
    return send(await cardPng(want.card), 60);
  }
}

export default {
  async fetch(request, env, exec) {
    const url = new URL(request.url);
    if (url.hostname === "polycmu.adam.cm") { // the site's old address
      url.hostname = "cauldet.adam.cm"; url.protocol = "https:";
      return Response.redirect(url.toString(), 301);
    }
    if (url.protocol === "http:" && !env.DEV_EMAIL) {
      url.protocol = "https:";
      return Response.redirect(url.toString(), 301);
    }
    if (url.pathname.startsWith("/api/")) return handle(request, env, exec);
    if (url.pathname === "/unsubscribe") return unsubscribe(request, env, url);
    if (url.pathname === "/login") {
      try { return await login(request, env, url); }
      catch (e) { return new Response("Sign-in is temporarily unavailable. Try again shortly.", {status: 503}); }
    }
    if (url.pathname === "/logout") return logout(env);
    if (url.pathname.startsWith("/og/")) return previewImage(env, url.pathname, exec);
    if (url.pathname.startsWith("/card/")) return cardPage(env, url.pathname);
    if (url.pathname === "/" || /^\/(m|g|i)\/[a-z0-9]+$/.test(url.pathname)) return page(request, env, url);
    return env.ASSETS.fetch(request);
  },
};
