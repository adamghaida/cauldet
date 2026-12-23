// Cauldet: a tiny in-game-credit prediction market on Cloudflare Workers + D1.
// Anyone with a link can look. To join and trade you sign in at /login, which Cloudflare Access
// guards: it makes each visitor prove they own a CMU email. There are no passwords here.
// Admin access comes from the configured Andrew IDs.

import {applyExecutions, positionKey, type Basis, type Execution} from "./portfolio.ts";
import {cardPng, type Card} from "./card.ts";
import {binaryOutcomes, buyFill, MAX_OUTCOMES, PRICE_FLOOR, prices, sellFill, type Outcome} from "../shared/lmsr.ts";

// Buying at the limit's flat price is nearly risk-free, so it is counted. Past this many credits of it
// in a week the buyer is warned, and the admin's People page shows the figure.
const LIMIT_BUY_WARN = 300, LIMIT_BUY_WINDOW = 7 * 86400;
const LIMIT_BUYS = `COALESCE((SELECT SUM(flat) FROM trades t WHERE t.user_id = ? AND t.ts > ?), 0)`;
const limitWarning = (total: number): string | null => total > LIMIT_BUY_WARN
  ? `You've put ${Math.round(total).toLocaleString("en-US")} credits this week into bets at the 99% limit. They pay about 1% and move no price, so they're watched: Cauldet is for calling outcomes people disagree on.`
  : null;

const START_BALANCE = 1000;   // credits every new account gets
const START_REPUTATION = 10;
const LIQUIDITY = 100;        // LMSR "b": higher = prices move less per credit

class ApiError extends Error {
  code: number;
  constructor(code: number, message: string) { super(message); this.code = code; }
}

// ---- shapes -----------------------------------------------------------------------

/** A row of `users`. */
interface UserRow {
  id: number; email: string; name: string; balance: number; is_admin: number; created: number;
  notify: number; anonymous_mode: number; unsub_token: string | null;
  /** What they may do on the admin dashboard. An admin (the first account, anyone made one there, or a configured Andrew ID) always has role "admin". */
  role: Role;
  /** 1 = may look but not trade, post or create. */
  suspended: number;
}
type Role = "user" | "moderator" | "admin";

/** A row of `markets`, plus what MARKET_SELECT joins on. */
interface MarketRow {
  id: number; question: string; description: string; creator_id: number; b: number; q_yes: number; q_no: number;
  outcomes_json: string | null;
  multi: number; parent_id: number | null; answer: string | null;
  status: "open" | "resolved" | "void"; outcome: string | null; void_reason: string | null; closes_at: number; created: number; resolved_at: number | null;
  version: number; group_id: number | null;
  creator: string; group_name: string | null; group_private: number | null; group_owner: number | null;
  volume: number; traders: number;
}

/** What GROUP_SELECT returns. */
type GroupMode = "public" | "private" | "invite";
interface GroupRow {
  id: number; name: string; description: string; is_private: number; owner_id: number; invite_code: string;
  owner: string; members: number; markets: number; is_member: number;
  mode: GroupMode; invite_active: number; access_version: number;
}

interface Ranked { id: number; name: string; balance: number; net_worth: number; }

/** The parsed JSON body of a POST. Every field is checked before use. */
type Body = Record<string, unknown>;

/** What every endpoint is handed: who is asking, and what it can reach. */
interface Ctx {
  env: Env;
  db: D1Database;
  domain: string;
  /** The verified email, or null for a signed-out visitor. */
  email: string | null;
  /** Their account, once they've picked a display name. */
  user: UserRow | null;
  /** Runs something (an email send) after the response has gone out, without failing the request. */
  later(work: Promise<unknown>): void;
}

const errorText = (e: unknown): string => e instanceof Error ? e.stack || e.message : String(e);
const messageOf = (e: unknown): string => e instanceof Error ? e.message : String(e);

// For endpoints that need an account: the router has already checked there is one.
function account(ctx: Ctx): UserRow {
  if (!ctx.user) throw new ApiError(403, "Pick a display name first.");
  return ctx.user;
}

// ---- market maker (LMSR) ----------------------------------------------------

const options = (m: Pick<MarketRow, "outcomes_json" | "q_yes" | "q_no">): Outcome[] =>
  m.outcomes_json ? JSON.parse(m.outcomes_json) as Outcome[] : binaryOutcomes(m.q_yes, m.q_no);
const outcomeName = (m: MarketRow, id: string | null): string => options(m).find(o => o.id === id)?.name ?? "";
const priceYes = (b: number, yes: number, no: number): number => prices(b, binaryOutcomes(yes, no))[0]!;
type MarketPosition = {outcome_id: string; shares: number};
function positionsFor(db: D1Database, market: MarketRow, uid: number) {
  return market.outcomes_json
    ? db.prepare("SELECT outcome_id, shares FROM outcome_positions WHERE market_id = ? AND user_id = ?").bind(market.id, uid)
    : db.prepare(`SELECT 'yes' AS outcome_id, yes AS shares FROM positions WHERE market_id = ?1 AND user_id = ?2
        UNION ALL SELECT 'no', no FROM positions WHERE market_id = ?1 AND user_id = ?2`).bind(market.id, uid);
}

// ---- helpers ------------------------------------------------------------------

const now = () => Date.now() / 1000;

// Dates in emails and link previews are written out on the server, so they need a fixed time zone.
const TIME_ZONE = "Asia/Qatar";
const dateText = (ts: number): string => new Date(ts * 1000).toLocaleDateString("en-US", {month: "short", day: "numeric", year: "numeric", timeZone: TIME_ZONE});

// "Closes Jan 1, 2027", "Closed Jan 1, 2027" or "Resolved Dec 20, 2026".
const deadlineText = (m: MarketRow): string => m.status !== "open" ? `${m.status === "void" ? "Voided" : "Resolved"} ${dateText(m.resolved_at ?? m.closes_at)}`
  : `${m.closes_at <= now() ? "Closed" : "Closes"} ${dateText(m.closes_at)}`;

// ---- identity: verify the token Cloudflare Access attaches to every request ----

type Jwk = JsonWebKey & {kid?: string};
type FetchFn = (url: string) => Promise<Response>;

/** The parts of an Access token's payload that are checked. */
interface Claims { aud?: string | string[]; iss?: string; exp?: number; nbf?: number; email?: unknown; }

const b64url = (s: string): Uint8Array => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
const b64urlJson = (s: string): unknown => JSON.parse(new TextDecoder().decode(b64url(s)));

let keyCache: {team: string; at: number; keys: Jwk[]} = {team: "", at: 0, keys: []};

// Signing keys are cached for an hour. `refresh` asks for a newer copy (keys rotate), at most once a minute.
async function accessKeys(team: string, fetchFn: FetchFn, refresh = false): Promise<Jwk[]> {
  const age = Date.now() - keyCache.at;
  if (keyCache.team !== team || age > 3600e3 || (refresh && age > 60e3)) {
    let res: Response | null;
    try { res = await fetchFn(`https://${team}/cdn-cgi/access/certs`); } catch (e) { res = null; }
    if (!res || !res.ok) throw new ApiError(503, "Sign-in is temporarily unavailable. Try again shortly.");
    keyCache = {team, at: Date.now(), keys: (await res.json<{keys?: Jwk[]}>()).keys || []};
  }
  return keyCache.keys;
}

// Returns the token's claims if it is a valid, unexpired Access token for this app; otherwise null.
export async function verifyAccessJwt(token: string, team: string, aud: string,
                                      fetchFn: FetchFn = url => fetch(url)): Promise<(Claims & {exp: number}) | null> {
  const [head, payload, sig, extra] = String(token || "").split(".");
  if (!head || !payload || !sig || extra !== undefined) return null;
  let header: {alg?: string; kid?: string}, claims: Claims, signature: Uint8Array;
  try {
    header = b64urlJson(head) as typeof header; claims = b64urlJson(payload) as Claims; signature = b64url(sig);
  } catch (e) { return null; }
  if (!header || !claims || header.alg !== "RS256" || !header.kid) return null;
  let jwk = (await accessKeys(team, fetchFn)).find(k => k.kid === header.kid);
  if (!jwk) jwk = (await accessKeys(team, fetchFn, true)).find(k => k.kid === header.kid); // keys rotate
  if (!jwk) return null;
  const key = await crypto.subtle.importKey("jwk", jwk, {name: "RSASSA-PKCS1-v1_5", hash: "SHA-256"}, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, new TextEncoder().encode(head + "." + payload));
  if (!ok) return null;
  const auds: unknown[] = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!auds.includes(aud)) return null;
  if (claims.iss !== `https://${team}`) return null;
  if (typeof claims.exp !== "number" || claims.exp <= now()) return null;
  if (typeof claims.nbf === "number" && claims.nbf > now() + 60) return null;
  return {...claims, exp: claims.exp};
}

// No "+" in the name part: plus-addressing would let one inbox open many accounts,
// each with a fresh starting balance.
function emailAllowed(email: string, domain: string): boolean {
  const escaped = domain.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^[a-z0-9._-]+@([a-z0-9-]+\\.)*${escaped}$`).test(email);
}

const SESSION_COOKIE = "cauldet_session";

function cookie(request: Request, name: string): string {
  for (const part of (request.headers.get("Cookie") || "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return "";
}

// The Access token for this request: Cloudflare attaches it as a header on /login (the one
// guarded path), and /login hands it to the browser as a cookie for every other path.
const accessToken = (request: Request): string => request.headers.get("Cf-Access-Jwt-Assertion") || cookie(request, SESSION_COOKIE);

// The verified CMU email of whoever is making this request, or null for a visitor who isn't signed in.
async function identify(request: Request, env: Env, domain: string): Promise<string | null> {
  let email: string;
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

const userJson = (u: UserRow) => ({id: u.id, name: u.name, email: u.email, balance: u.balance, is_admin: !!u.is_admin,
                        role: u.role, suspended: !!u.suspended, notify: u.notify !== 0, anonymous_mode: u.anonymous_mode !== 0});

// An admin is the first account ever made, or anyone whose Andrew ID is listed in ADMIN_ANDREW_IDS.
// The list adds admins; it never takes the first account's access away, so leaving it unset
// can't lock everyone out.
const isAdmin = (env: Env, u: {is_admin: number; email: string}): boolean => !!u.is_admin || isConfiguredAdmin(env, u.email);

function isConfiguredAdmin(env: Env, email: string | null): boolean {
  const id = email?.match(/^([^@]+)@andrew\.cmu\.edu$/)?.[1];
  return !!id && (env.ADMIN_ANDREW_IDS ?? "").toLowerCase().split(/[\s,]+/).includes(id);
}

function marketJson(m: MarketRow) {
  const outcomes = options(m);
  const values = prices(m.b, outcomes);
  return {
    id: m.id, question: m.question, description: m.description, creator: m.creator,
    status: m.status, outcome: m.outcome, closes_at: m.closes_at, created: m.created, b: m.b,
    resolved_at: m.resolved_at, void_reason: m.void_reason,
    type: m.outcomes_json ? "multi" : "binary",
    linked_answers: !!m.multi, parent_id: m.parent_id,
    outcomes: outcomes.map((o, i) => ({...o, price: values[i]!})),
    q_yes: m.q_yes, q_no: m.q_no, p_yes: m.outcomes_json ? null : values[0],
    volume: m.volume, traders: m.traders,
    group: m.group_id ? {id: m.group_id, name: m.group_name, is_private: !!m.group_private} : null,
  };
}

const MARKET_SELECT = `
SELECT m.*, u.name AS creator,
       g.name AS group_name, g.is_private AS group_private, g.owner_id AS group_owner,
       COALESCE((SELECT SUM(ABS(credits)) FROM trades t WHERE t.market_id = m.id AND (t.peer = 0 OR t.shares > 0)), 0) AS volume,
       (SELECT COUNT(DISTINCT user_id) FROM trades t WHERE t.market_id = m.id) AS traders
FROM markets m JOIN users u ON u.id = m.creator_id LEFT JOIN groups g ON g.id = m.group_id`;

// True for markets this person may see: campus-wide ones, ones in public groups,
// and ones in private groups they belong to. Takes one bound value, the user id.
const visibleTo = (user: "?" | "?2") => `(m.group_id IS NULL OR g.is_private = 0 OR EXISTS
  (SELECT 1 FROM group_members gm WHERE gm.group_id = m.group_id AND gm.user_id = ${user}))`;
const VISIBLE = visibleTo("?");
const PUBLIC_SETTLEMENT = `m.status <> 'open' AND (m.group_id IS NULL OR g.is_private = 0)`;
const CAN_RATE = `m.status = 'resolved' AND ${visibleTo("?2")} AND ?2 <> m.creator_id AND EXISTS
  (SELECT 1 FROM trades WHERE user_id = ?2 AND market_id = m.id)`;

function creditGuard(db: D1Database, uid: number, credits: number) {
  return db.prepare("INSERT INTO guard (ok) SELECT NULL FROM users WHERE id = ? AND balance + 1e-9 < ?")
    .bind(uid, credits);
}

const uidOf = (ctx: Ctx): number => ctx.user ? ctx.user.id : -1;

// A market the person can't see looks the same as one that doesn't exist.
const visibleMarket = (db: D1Database, id: number, uid: number) =>
  db.prepare(MARKET_SELECT + " WHERE m.id = ? AND " + VISIBLE).bind(id, uid);

async function getMarket(db: D1Database, id: number, uid: number): Promise<MarketRow> {
  const m = await visibleMarket(db, id, uid).first<MarketRow>();
  if (!m) throw new ApiError(404, "No such market.");
  return m;
}

function textField(data: Body, key: string, lo: number, hi: number, label: string): string {
  const raw = data[key];
  if (typeof raw !== "string") throw new ApiError(400, `${label} is required.`);
  const v = raw.trim();
  if (v.length < lo || v.length > hi) throw new ApiError(400, `${label} must be ${lo}-${hi} characters.`);
  return v;
}

function numberField(data: Body, key: string, label: string): number {
  const v = data[key];
  if (typeof v !== "number" || !Number.isFinite(v)) throw new ApiError(400, `${label} must be a number.`);
  return v;
}

// Fails the surrounding batch unless the market is still open at the version we read.
const guard = (db: D1Database, id: number, version: number, uid: number, trading = false): D1PreparedStatement =>
  db.prepare(`INSERT INTO guard (ok) SELECT NULL WHERE NOT EXISTS
    (SELECT 1 FROM markets m LEFT JOIN groups g ON g.id = m.group_id
     WHERE m.id = ? AND m.version = ? AND m.status = 'open' AND (NOT ? OR m.closes_at > unixepoch('subsec')) AND ${VISIBLE})`)
    .bind(id, version, Number(trading), uid);

// Runs `attempt` again if another write changed the market in between.
async function withRetry<T>(attempt: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await attempt();
    } catch (e) {
      const msg = messageOf(e);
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

async function join(ctx: Ctx, data: Body) {
  if (ctx.user) throw new ApiError(409, "You already have an account.");
  const name = textField(data, "name", 2, 40, "Display name");
  try {
    await ctx.db.prepare(
      `INSERT INTO users (email, name, balance, is_admin, role, created, unsub_token)
       VALUES (?1, ?2, ?3, MAX((SELECT COUNT(*) = 0 FROM users), ?4),
               CASE WHEN ?4 OR (SELECT COUNT(*) = 0 FROM users) THEN 'admin' ELSE 'user' END, ?5, lower(hex(randomblob(16))))`)
      .bind(ctx.email, name, START_BALANCE, Number(isConfiguredAdmin(ctx.env, ctx.email)), now()).run();
  } catch (e) {
    if (messageOf(e).includes("UNIQUE")) throw new ApiError(409, "You already have an account.");
    throw e;
  }
  const u = await ctx.db.prepare("SELECT * FROM users WHERE email = ?").bind(ctx.email).first<UserRow>();
  if (!u) throw new Error("The new account wasn't saved.");
  return {user: userJson(u)};
}

async function me(ctx: Ctx) {
  const avatar = ctx.user && await ctx.db.prepare("SELECT avatar IS NOT NULL AS present FROM profiles WHERE user_id = ?")
    .bind(ctx.user.id).first<number>("present");
  return {user: ctx.user ? userJson(ctx.user) : null,
    email: ctx.email, has_avatar: !!avatar};
}

async function listMarkets(ctx: Ctx) {
  const {results} = await ctx.db.prepare(MARKET_SELECT + " WHERE m.parent_id IS NULL AND " + VISIBLE +
    " ORDER BY m.status = 'open' DESC, m.created DESC").bind(uidOf(ctx)).all<MarketRow>();
  return {markets: results.map(marketJson)};
}

async function marketDetail(ctx: Ctx, id: number) {
  const uid = uidOf(ctx), db = ctx.db;
  const [record, hist, recent, pos, balance, vote] = await db.batch<MarketRow & Record<string, unknown>>([
    visibleMarket(db, id, uid),
    db.prepare(`SELECT ts, p, prices_json FROM (SELECT id, ts, p_yes_after AS p, prices_after_json AS prices_json FROM trades WHERE market_id = ? AND peer = 0
               ORDER BY id DESC LIMIT 1001) ORDER BY id`).bind(id),
    db.prepare(`SELECT CASE WHEN t.anonymous = 1 THEN NULL ELSE u.name END AS name,
               t.anonymous, t.side, t.shares, t.credits, t.ts FROM trades t
               JOIN users u ON u.id = t.user_id WHERE t.market_id = ? ORDER BY t.id DESC LIMIT 20`).bind(id),
    db.prepare(`SELECT outcome_id, shares FROM (${POSITION_SELECT}) WHERE market_id = ? AND user_id = ?`).bind(id, uid),
    db.prepare("SELECT balance FROM users WHERE id = ?").bind(uid),
    db.prepare(`SELECT v.truthful, CASE WHEN r.reviewed IS NOT NULL THEN 'reviewed' WHEN r.id IS NOT NULL THEN 'pending' END AS report_status
      FROM markets m LEFT JOIN groups g ON g.id = m.group_id
      LEFT JOIN reputation_votes v ON v.market_id = m.id AND v.voter_id = ?2
      LEFT JOIN settlement_reports r ON r.market_id = m.id AND r.reporter_id = ?2
      WHERE m.id = ?1 AND ${CAN_RATE}`).bind(id, uid),
  ]);
  const m = record!.results[0];
  if (!m) throw new ApiError(404, "No such market.");
  const [children, parent, comments] = await db.batch<MarketRow & {body: string; name: string | null; own: number; ts: number}>([
    db.prepare(MARKET_SELECT + " WHERE m.parent_id = ? AND " + VISIBLE + " ORDER BY m.id").bind(id, uid),
    visibleMarket(db, m.parent_id ?? -1, uid),
    db.prepare(`SELECT * FROM (
      SELECT c.id, c.body, c.created AS ts, c.user_id = ?1 AS own,
        CASE WHEN u.anonymous_mode = 0 THEN u.name END AS name
      FROM comments c JOIN users u ON u.id = c.user_id
      WHERE c.market_id = ?2 ORDER BY c.id DESC LIMIT 200
    ) ORDER BY id`).bind(uid, id),
  ]);
  const market = marketJson(m);
  const moderator = !!ctx.user && (ctx.user.role !== "user" || m.group_owner === uid);
  const held = Object.fromEntries(pos!.results.map(row => [String(row.outcome_id), Number(row.shares)]));
  return {
    market,
    children: children!.results.map(child => ({id: child.id, name: child.answer ?? child.question,
      price: priceYes(child.b, child.q_yes, child.q_no), status: child.status, outcome: child.outcome})),
    parent: parent!.results[0] ? {id: parent!.results[0].id, question: parent!.results[0].question} : null,
    can_add_submarket: m.parent_id === null && !m.multi && !m.outcomes_json && m.status === "open"
      && m.closes_at > now() && m.creator_id === uid,
    comments: comments!.results.map(c => ({id: c.id, body: c.body, ts: c.ts, name: c.name,
      can_delete: moderator || !!c.own})),
    can_resolve: !!ctx.user && (!!ctx.user.is_admin || m.group_owner === ctx.user.id),
    history: [
      ...(hist!.results.length <= 1000 ? [{ts: m.created, p: m.outcomes_json ? null : .5,
        prices: market.outcomes.map(() => 1 / market.outcomes.length)}] : []),
      ...hist!.results.slice(-1000).map(row => ({
        ts: row.ts, p: m.outcomes_json ? null : row.p,
        prices: typeof row.prices_json === "string" ? JSON.parse(row.prices_json) : [Number(row.p), 1 - Number(row.p)],
      })),
    ],
    trades: recent!.results,
    reputation_vote: vote!.results[0] ?? null,
    position: {yes: 0, no: 0, ...held},
    available_balance: balance!.results[0]?.balance ?? null,

  };
}

async function createMarket(ctx: Ctx, data: Body) {
  const user = account(ctx);
  const question = textField(data, "question", 1, 300, "Question");
  if (data.type !== undefined && data.type !== "binary" && data.type !== "multi") throw new ApiError(400, "Bad market type.");
  const multi = data.type === "multi";
  const description = textField(data, "description", multi ? 1 : 0, 2000, "Resolution criteria");
  let choices: Outcome[] | null = null;
  if (multi) {
    if (!Array.isArray(data.outcomes) || data.outcomes.length < 3 || data.outcomes.length > MAX_OUTCOMES) {
      throw new ApiError(400, `Choose 3–${MAX_OUTCOMES} outcomes.`);
    }
    choices = data.outcomes.map((value: unknown, i) => ({
      id: `o${i + 1}`, name: textField({value}, "value", 1, 60, "Outcome name"), quantity: 0,
    }));
    if (new Set(choices.map(o => o.name.normalize("NFKC").toLowerCase())).size !== choices.length) {
      throw new ApiError(400, "Outcome names must be distinct.");
    }
  }
  const closesAt = numberField(data, "closes_at", "Closing time");
  if (closesAt <= now()) throw new ApiError(400, "Closing time must be in the future.");
  if (closesAt > now() + 10 * 365 * 86400) throw new ApiError(400, "Closing time is too far away.");
  let groupId: number | null = null;
  if (data.group_id != null) {
    groupId = numberField(data, "group_id", "Group");
    const member = Number.isSafeInteger(groupId) && await ctx.db.prepare(
      "SELECT 1 FROM group_members WHERE group_id = ? AND user_id = ?").bind(groupId, user.id).first();
    if (!member) throw new ApiError(403, "Join that group before adding a market to it.");
  }
  const {results: existing} = await ctx.db.prepare(
    "SELECT question FROM markets WHERE status = 'open' AND parent_id IS NULL AND group_id IS ?")
    .bind(groupId).all<{question: string}>();
  const normalized = plainQuestion(question);
  if (existing.some(row => plainQuestion(row.question) === normalized)) {
    throw new ApiError(409, "There is already an open market asking this question.");
  }
  const res = await ctx.db.prepare(
    `INSERT INTO markets (question, description, creator_id, b, closes_at, created, group_id, outcomes_json)
      SELECT ?, ?, ?3, ?, ?, ?, ?7, ? WHERE ?7 IS NULL OR EXISTS
        (SELECT 1 FROM group_members WHERE group_id = ?7 AND user_id = ?3)`)
    .bind(question, description, user.id, LIQUIDITY, closesAt, now(), groupId, choices ? JSON.stringify(choices) : null).run();
  if (!res.meta.changes) throw new ApiError(403, "Join that group before adding a market to it.");
  ctx.later(notifyNewMarket(ctx.env, ctx.db, res.meta.last_row_id));
  if (!ctx.env.DEV_EMAIL) ctx.later(prepareCard(ctx.env, res.meta.last_row_id)); // not in local development: it starts a browser
  return {id: res.meta.last_row_id};
}

const plainQuestion = (q: string) => q.normalize("NFKD").replace(/\p{M}/gu, "")
  .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

async function addSubmarket(ctx: Ctx, id: number, data: Body) {
  const {db} = ctx, uid = account(ctx).id;
  const answer = textField(data, "question", 1, 160, "Sub-market question");
  const description = textField(data, "description", 1, 2000, "Resolution criteria");
  return withRetry(async () => {
    const m = await getMarket(db, id, uid);
    if (m.creator_id !== uid) throw new ApiError(403, "Only the creator can add a sub-market.");
    if (m.multi || m.outcomes_json || m.parent_id !== null || m.status !== "open") {
      throw new ApiError(400, "Sub-markets require an open Yes/No market.");
    }
    if (m.closes_at <= now()) throw new ApiError(400, "Trading has closed on this market.");
    const {results} = await db.prepare("SELECT answer FROM markets WHERE parent_id = ?").bind(id).all<{answer: string}>();
    if (results.length >= MAX_OUTCOMES || results.some(row => plainQuestion(row.answer) === plainQuestion(answer))) {
      throw new ApiError(409, "This sub-market already exists or the maximum has been reached.");
    }
    const [, inserted] = await db.batch([
      guard(db, id, m.version, uid, true),
      db.prepare(`INSERT INTO markets (question, description, creator_id, b, closes_at, created, group_id, parent_id, answer)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(m.question + " — " + answer, description, uid, LIQUIDITY, m.closes_at, now(), m.group_id, id, answer),
      db.prepare("UPDATE markets SET version = version + 1 WHERE id = ?").bind(id),
    ]);
    return {id: inserted!.meta.last_row_id};
  });
}

async function addComment(ctx: Ctx, id: number, data: Body) {
  const {db} = ctx, uid = account(ctx).id;
  const body = textField(data, "body", 1, 1000, "Comment");
  await getMarket(db, id, uid);
  const result = await db.prepare(`INSERT INTO comments (market_id, user_id, body, created)
    SELECT m.id, ?2, ?3, ?4 FROM markets m LEFT JOIN groups g ON g.id = m.group_id
    WHERE m.id = ?1 AND ${visibleTo("?2")} AND
    (SELECT COUNT(*) FROM comments WHERE user_id = ?2 AND created > ?4 - 600) < 10`)
    .bind(id, uid, body, now()).run();
  if (!result.meta.changes) throw new ApiError(429, "Couldn't post the comment. Check access or try again later.");
  return {id: result.meta.last_row_id};
}

async function deleteComment(ctx: Ctx, id: number) {
  const {db} = ctx, user = account(ctx);
  const gone = await db.prepare(`DELETE FROM comments WHERE id = ?1 AND EXISTS (
    SELECT 1 FROM markets m LEFT JOIN groups g ON g.id = m.group_id WHERE m.id = comments.market_id
    AND ${visibleTo("?2")} AND (comments.user_id = ?2 OR g.owner_id = ?2 OR ?3)
  ) RETURNING user_id, market_id, body`).bind(id, user.id, Number(user.role !== "user")).first<{user_id: number; market_id: number; body: string}>();
  if (!gone) throw new ApiError(404, "Comment unavailable.");
  if (gone.user_id !== user.id && user.role !== "user") await record(ctx, "deleted a comment", `comment ${id} in market ${gone.market_id}`, gone.body.slice(0, 200));
  return {ok: true};
}

async function trade(ctx: Ctx, id: number, data: Body) {
  const {db} = ctx, uid = account(ctx).id;
  if (data.anonymous !== undefined && typeof data.anonymous !== "boolean") throw new ApiError(400, "Bad anonymity setting.");
  const anonymous = data.anonymous ?? !!account(ctx).anonymous_mode;
  const side = data.side, action = data.action;
  if (typeof side !== "string" || (action !== "buy" && action !== "sell")) throw new ApiError(400, "Bad trade.");
  const amount = numberField(data, "amount", action === "buy" ? "Amount" : "Shares");

  const fill = await withRetry(async () => {
    const m = await getMarket(db, id, uid);
    if (m.multi || m.status !== "open") throw new ApiError(400, "Trading is unavailable on this market.");
    if (m.closes_at <= now()) throw new ApiError(400, "Trading has closed on this market.");
    const outcomes = options(m), index = outcomes.findIndex(o => o.id === side);
    const choice = outcomes[index];
    if (!choice) throw new ApiError(400, "Unknown outcome.");
    const values = prices(m.b, outcomes);
    const [userRow, pos] = await db.batch<{balance: number} & MarketPosition>([
      db.prepare("SELECT balance FROM users WHERE id = ?").bind(uid), positionsFor(db, m, uid),
      ]);
    const balance = userRow!.results[0]?.balance ?? 0;
    const held = pos!.results.find(row => row.outcome_id === side)?.shares ?? 0;
    // One position per yes/no market: holding YES and NO at once is a hedge, not a call. Sell one side to take the other.
    const opposite = !m.outcomes_json && action === "buy" ? pos!.results.find(row => row.outcome_id !== side && row.shares > 0.005) : undefined;
    if (opposite) {
      throw new ApiError(400, `You hold ${opposite.outcome_id.toUpperCase()} in this market. Sell it before buying ${side.toUpperCase()}: one position per market.`);
    }

    // shares and credits are what the trader gets and pays (negative when selling). `moved` is the part
    // that goes through the market maker and so moves the price; the rest filled at the limit's flat price.
    let shares: number, credits: number, moved: number, flat = 0;
    if (action === "buy") {
      if (amount < 1) throw new ApiError(400, "Minimum buy is 1 credit.");
      if (amount > balance + 1e-9) throw new ApiError(400, "You don't have that many credits.");
      const fill = buyFill(m.b, values, index, Math.min(amount, balance));
      ({shares, credits, moved, flat} = fill);
    } else {
      // At least 0.01 shares, unless it is everything they hold: a smaller leftover must stay sellable,
      // or it would block them from buying the other side.
      if (amount < .01 && amount < held - 1e-9) throw new ApiError(400, "Enter how many shares to sell (at least 0.01).");
      if (amount > held + 1e-6) throw new ApiError(400, `You only have available ${held.toFixed(2)} ${choice.name} shares.`);
      const fill = sellFill(m.b, values, index, Math.min(amount, held));
      shares = -fill.shares; credits = -fill.credits; moved = -fill.moved;
    }
    const after = await executeFill(db, m, uid, side, shares, credits, anonymous, outcomes, index, moved, flat);
    const limitBuys = flat > 0 ? await db.prepare(`SELECT ${LIMIT_BUYS} AS n`).bind(uid, now() - LIMIT_BUY_WINDOW).first<number>("n") ?? 0 : 0;
    return {warning: limitWarning(limitBuys), shares, credits, p_yes: m.outcomes_json ? null : after[0]!, prices: after,
      unspent: action === "buy" ? Math.max(0, amount - credits) : 0,
      unsold: action === "sell" ? Math.max(0, amount + shares) : 0};
  });
  return {...fill, balance: await db.prepare("SELECT balance FROM users WHERE id = ?").bind(uid).first<number>("balance") ?? 0};
}

async function executeFill(db: D1Database, m: MarketRow, uid: number, side: string, shares: number,
                           credits: number, anonymous: boolean, outcomes: Outcome[], index: number, moved = shares, flat = 0) {
  const id = m.id;
  outcomes[index]!.quantity += moved; // only the part that went through the market maker moves the price
  const after = prices(m.b, outcomes);
  const marketWrite = m.outcomes_json
    ? db.prepare("UPDATE markets SET outcomes_json = ?, version = version + 1 WHERE id = ?").bind(JSON.stringify(outcomes), id)
    : db.prepare("UPDATE markets SET q_yes = ?, q_no = ?, version = version + 1 WHERE id = ?")
      .bind(outcomes[0]!.quantity, outcomes[1]!.quantity, id);
  await db.batch([
    guard(db, id, m.version, uid, true),
    ...executionWrites(db, m, uid, side, shares, credits, anonymous, after, now(), flat, moved),
    marketWrite,
  ]);
  return after;
}

function executionWrites(db: D1Database, m: MarketRow, uid: number, side: string, shares: number, credits: number,
                         anonymous: boolean, pricesAfter: number[], ts: number, flat = 0, moved = shares) {
  const id = m.id;
  const positionWrites = m.outcomes_json ? [
    db.prepare(`INSERT INTO outcome_positions (user_id, market_id, outcome_id, shares)
      VALUES (?, ?, ?, MAX(0, ?)) ON CONFLICT(user_id, market_id, outcome_id)
      DO UPDATE SET shares = shares + ?`).bind(uid, id, side, shares, shares),
  ] : [
    db.prepare("INSERT OR IGNORE INTO positions (user_id, market_id) VALUES (?, ?)").bind(uid, id),
    db.prepare(`UPDATE positions SET ${side === "yes" ? "yes" : "no"} = ${side === "yes" ? "yes" : "no"} + ?
      WHERE user_id = ? AND market_id = ?`).bind(shares, uid, id),
  ];
  return [
    ...(credits > 0 ? [creditGuard(db, uid, credits)] : []),
    db.prepare("UPDATE users SET balance = balance - ? WHERE id = ?").bind(credits, uid),
    ...positionWrites,
    db.prepare(`INSERT INTO trades (user_id, market_id, side, shares, credits, p_yes_after, ts, anonymous, prices_after_json, flat, moved)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(uid, id, side, shares, credits, m.outcomes_json ? 0 : pricesAfter[0]!, ts, Number(anonymous),
        m.outcomes_json ? JSON.stringify(pricesAfter) : null, flat, moved),
  ];
}

async function resolve(ctx: Ctx, id: number, data: Body) {
  const {db} = ctx, user = account(ctx);
  const outcome = data.outcome;
  if (typeof outcome !== "string") throw new ApiError(400, "Choose a winning outcome.");
  return withRetry(async () => {
    const m = await getMarket(db, id, user.id);
    // The admin resolves campus-wide markets; a group's owner can also resolve that group's markets.
    if (!user.is_admin && m.group_owner !== user.id) {
      throw new ApiError(403, m.group_id ? "Only the group's owner or the admin can resolve this." : "Only the admin can resolve markets.");
    }
    if (m.status !== "open") throw new ApiError(400, "Already resolved.");
    if (!m.multi && !options(m).some(o => o.id === outcome)) throw new ApiError(400, "Unknown outcome.");
    const children = m.multi || outcome === "no"
      ? (await db.prepare("SELECT id, version, status, outcome FROM markets WHERE parent_id = ?").bind(id)
        .all<Pick<MarketRow, "id" | "version" | "status" | "outcome">>()).results : [];
    const open = children.filter(child => child.status === "open");
    if (m.multi && (!children.some(child => String(child.id) === outcome && (child.status === "open" || child.outcome === "yes"))
        || children.some(child => child.outcome === "yes" && String(child.id) !== outcome))) {
      throw new ApiError(400, "Choose a valid winning answer.");
    }
    const affected = [{id, version: m.version, winner: m.multi ? null : outcome}, ...open.map(child => ({
      id: child.id, version: child.version, winner: m.multi && String(child.id) === outcome ? "yes" : "no",
    }))];
    const ts = now();
    await db.batch(affected.flatMap(row => [
      guard(db, row.id, row.version, user.id),
      db.prepare(`WITH amounts AS (
        SELECT user_id, SUM(shares) AS credits FROM (${POSITION_SELECT})
        WHERE market_id = ?1 AND outcome_id = ?2 GROUP BY user_id
      ) UPDATE users SET balance = balance + (SELECT credits FROM amounts WHERE user_id = users.id)
        WHERE id IN (SELECT user_id FROM amounts)`).bind(row.id, row.winner),
      db.prepare("UPDATE markets SET status = 'resolved', outcome = ?, resolved_at = ?, version = version + 1 WHERE id = ?")
        .bind(row.winner, ts, row.id),
    ]));
    for (const row of affected) if (row.winner) ctx.later(notifyResolved(ctx.env, db, row.id));
    return {ok: true};
  });
}

const POSITION_SELECT = `SELECT p.user_id, p.market_id, 'yes' AS outcome_id, p.yes AS shares FROM positions p WHERE p.yes > 0
  UNION ALL SELECT p.user_id, p.market_id, 'no', p.no FROM positions p WHERE p.no > 0
  UNION ALL SELECT user_id, market_id, outcome_id, shares FROM outcome_positions WHERE shares > 0`;
const PAYOUT = `p.shares * CASE WHEN m.status = 'void' THEN 1.0 / COALESCE(json_array_length(m.outcomes_json), 2)
  WHEN p.outcome_id = m.outcome THEN 1 ELSE 0 END`;
type Held = MarketPosition & Pick<MarketRow, "id" | "question" | "status" | "outcome" | "b" | "q_yes" | "q_no" | "outcomes_json">
  & {user_id: number};

function valuePosition(row: Held) {
  const choices = options(row);
  const index = choices.findIndex(o => o.id === row.outcome_id);
  const price = prices(row.b, choices)[index]!;
  return {market_id: row.id, question: row.question, status: row.status, outcome: row.outcome,
    outcome_id: row.outcome_id, outcome_name: choices[index]!.name, shares: row.shares, price,
    value: row.shares * (row.status === "open" ? price : row.status === "void" ? 1 / choices.length : Number(row.outcome === row.outcome_id)),
    yes: row.outcome_id === "yes" ? row.shares : 0, no: row.outcome_id === "no" ? row.shares : 0,
    p_yes: row.outcomes_json ? null : priceYes(row.b, row.q_yes, row.q_no)};
}

type PortfolioSnapshot = {ts: number; value: number; pnl: number};
async function portfolio(ctx: Ctx) {
  const uid = account(ctx).id, db = ctx.db;
  const [cash, positions, checkpoint, executions, recent, saved] = await db.batch<
    Held & Execution & PortfolioSnapshot & {balance: number; visible: number; last_trade: number;
    realized_sales: number; positions_json: string; label: string | null; outcome_name: string | null; event: string}
  >([
    db.prepare("SELECT balance FROM users WHERE id = ?").bind(uid),
    db.prepare(`SELECT p.*, m.id, m.question, m.status, m.outcome, m.b, m.q_yes, m.q_no, m.outcomes_json,
        ${VISIBLE} AS visible
      FROM (${POSITION_SELECT}) p JOIN markets m ON m.id = p.market_id LEFT JOIN groups g ON g.id = m.group_id
      WHERE p.user_id = ? ORDER BY m.status, m.id DESC, p.outcome_id`).bind(uid, uid),
    db.prepare("SELECT * FROM portfolio_basis WHERE user_id = ?").bind(uid),
    db.prepare(`SELECT id, market_id, side, shares, credits FROM trades WHERE user_id = ?1
      AND id > COALESCE((SELECT last_trade FROM portfolio_basis WHERE user_id = ?1), 0) ORDER BY id`).bind(uid),
    db.prepare(`SELECT * FROM (
      SELECT t.ts, CASE WHEN t.shares > 0 THEN 'Buy' ELSE 'Sell' END AS event, t.shares, -t.credits AS credits,
        CASE WHEN ${VISIBLE} THEN m.question END AS label,
        CASE WHEN ${VISIBLE} THEN CASE WHEN m.outcomes_json IS NULL THEN t.side
          ELSE (SELECT json_extract(value, '$.name') FROM json_each(m.outcomes_json) WHERE json_extract(value, '$.id') = t.side)
        END END AS outcome_name
      FROM trades t JOIN markets m ON m.id = t.market_id LEFT JOIN groups g ON g.id = m.group_id WHERE t.user_id = ?
      UNION ALL
      SELECT m.resolved_at, CASE WHEN m.status = 'void' THEN 'Void settlement' ELSE 'Settlement' END, NULL, SUM(${PAYOUT}),
        CASE WHEN ${VISIBLE} THEN m.question END, NULL
      FROM (${POSITION_SELECT}) p JOIN markets m ON m.id = p.market_id LEFT JOIN groups g ON g.id = m.group_id
      WHERE p.user_id = ? AND m.status <> 'open' GROUP BY m.id
      ) ORDER BY ts DESC LIMIT 50`).bind(uid, uid, uid, uid, uid),
    db.prepare("SELECT ts, value, pnl FROM portfolio_snapshots WHERE user_id = ? ORDER BY day").bind(uid),
  ]);
  const ts = now();
  const old = checkpoint!.results[0];
  const basis = applyExecutions(old ? {
    lastTrade: old.last_trade, realizedSales: old.realized_sales,
    positions: JSON.parse(old.positions_json) as Basis["positions"],
  } : {lastTrade: 0, realizedSales: 0, positions: {}}, executions!.results);

  let realized = basis.realizedSales, unrealized = 0, holdings = 0;
  const valued = positions!.results.map(row => {
    const position = valuePosition(row);
    const cost = basis.positions[positionKey(row.id, row.outcome_id)]?.cost ?? 0;
    if (row.status !== "open") realized += position.value - cost;
    else {
      holdings += position.value;
      unrealized += position.value - cost;
    }
    const data = {...position, cost, pnl: position.value - cost};
    return row.visible ? data : {...data, market_id: null, question: "Restricted market",
      outcome_name: "Restricted outcome", outcome_id: "", outcome: null};
  });
  const balance = cash!.results[0]!.balance, value = balance + holdings, pnl = realized + unrealized;
  const snapshot = {ts, value, pnl};
  const day = Math.floor(ts / 86400);
  const writes = [db.prepare(`INSERT INTO portfolio_snapshots (user_id, day, ts, value, pnl) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(user_id, day) DO UPDATE SET ts = excluded.ts, value = excluded.value, pnl = excluded.pnl
    WHERE excluded.ts >= portfolio_snapshots.ts`).bind(uid, day, ts, value, pnl)];
  if (!old || executions!.results.length) writes.push(db.prepare(`INSERT INTO portfolio_basis
    (user_id, last_trade, realized_sales, positions_json) VALUES (?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET last_trade = excluded.last_trade, realized_sales = excluded.realized_sales,
    positions_json = excluded.positions_json WHERE excluded.last_trade > portfolio_basis.last_trade`)
    .bind(uid, basis.lastTrade, basis.realizedSales, JSON.stringify(basis.positions)));
  await db.batch(writes);

  return {positions: valued, balance, holdings, value, realized, unrealized, pnl,
    return_percent: 100 * pnl / START_BALANCE, starting_credit: START_BALANCE,
    other_credits: value - START_BALANCE - pnl, transactions: recent!.results,
    history: [...saved!.results.filter(point => Math.floor(point.ts / 86400) !== day), snapshot]};
}

async function ranking(db: D1Database, includeAnonymous = false): Promise<Ranked[]> {
  const [pos, users] = await db.batch<Held & Ranked>([
    db.prepare(`SELECT p.*, m.id, m.status, m.b, m.q_yes, m.q_no, m.outcomes_json
       FROM (${POSITION_SELECT}) p JOIN markets m ON m.id = p.market_id LEFT JOIN groups g ON g.id = m.group_id
       WHERE m.status = 'open' AND (? OR m.group_id IS NULL OR g.is_private = 0)`).bind(Number(includeAnonymous)),
    includeAnonymous ? db.prepare("SELECT id, name, balance FROM users") : db.prepare(`
      WITH private_cost AS (
        SELECT t.user_id, SUM(t.credits) AS credits FROM trades t JOIN markets m ON m.id = t.market_id
        JOIN groups g ON g.id = m.group_id WHERE g.is_private = 1 GROUP BY t.user_id
      ), private_payout AS (
        SELECT p.user_id, SUM(${PAYOUT}) AS paid FROM (${POSITION_SELECT}) p JOIN markets m ON m.id = p.market_id
        JOIN groups g ON g.id = m.group_id WHERE g.is_private = 1 AND m.status <> 'open' GROUP BY p.user_id
      )
      SELECT u.id, u.name, u.balance + COALESCE(c.credits, 0) - COALESCE(w.paid, 0) AS balance
      FROM users u LEFT JOIN private_cost c ON c.user_id = u.id LEFT JOIN private_payout w ON w.user_id = u.id
      WHERE u.anonymous_mode = 0`),
  ]);
  const holdings = new Map<number, number>();
  for (const row of pos!.results) holdings.set(row.user_id, (holdings.get(row.user_id) ?? 0) + valuePosition(row).value);
  return users!.results.map(r => ({id: r.id, name: r.name, balance: r.balance,
    net_worth: r.balance + (holdings.get(r.id) ?? 0)})).sort((a, b) => b.net_worth - a.net_worth);
}

async function leaderboard(ctx: Ctx) {
  return {leaderboard: await ranking(ctx.db), start_balance: START_BALANCE};
}

// ---- email notifications ------------------------------------------------------------
// Sent through Resend (resend.com). Needs the RESEND_API_KEY secret plus MAIL_FROM and SITE_URL;
// without them nothing is sent and everything else works as usual.

const ESCAPES: Record<string, string> = {"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"};
const esc = (s: unknown): string => String(s).replace(/[&<>"']/g, c => ESCAPES[c] ?? c);
const oneLine = (s: unknown): string => String(s).replace(/\s+/g, " ").trim();
const mailReady = (env: Env): boolean => !!(env.RESEND_API_KEY && env.MAIL_FROM && env.SITE_URL);
const site = (env: Env): string => String(env.SITE_URL).replace(/\/+$/, "");

/** One email to one person; `token` is the secret in their unsubscribe link. */
interface Message { to: string; token: string; subject: string; heading: string; lines: string[]; link: string; linkText: string; }

// One message per person, because each carries that person's own unsubscribe link.
async function sendEmails(env: Env, messages: Message[]): Promise<{sent: number; error?: string}> {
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
async function notifyNewMarket(env: Env, db: D1Database, id: number): Promise<void> {
  if (!mailReady(env)) return;
  const m = await db.prepare(MARKET_SELECT + " WHERE m.id = ?").bind(id).first<MarketRow>();
  if (!m) return;
  // Someone creating markets in bulk shouldn't be able to flood inboxes: only their first three an hour send email.
  const recent = await db.prepare("SELECT COUNT(*) AS n FROM markets WHERE creator_id = ? AND created > ?")
    .bind(m.creator_id, now() - 3600).first<{n: number}>();
  if (recent && recent.n > 3) return;
  const {results} = await db.prepare(m.group_id
    ? `SELECT u.email, u.unsub_token FROM users u JOIN group_members gm ON gm.user_id = u.id
       WHERE gm.group_id = ?1 AND u.notify = 1 AND u.unsub_token IS NOT NULL AND u.id != ?2`
    : `SELECT u.email, u.unsub_token FROM users u
       WHERE ?1 IS NULL AND u.notify = 1 AND u.unsub_token IS NOT NULL AND u.id != ?2`)
    .bind(m.group_id, m.creator_id).all<{email: string; unsub_token: string}>();
  const lines = [`${m.creator} opened a new market${m.group_id ? ` in ${m.group_name}` : ""}. Trading closes ${dateText(m.closes_at)}.`];
  if (m.description) lines.push(oneLine(m.description).slice(0, 300));
  const out = await sendEmails(env, results.map(u => ({
    to: u.email, token: u.unsub_token, subject: `New market: ${m.question}`,
    heading: m.question, lines, link: `${site(env)}/m/${id}`, linkText: "See the market"})));
  if (out.error) console.error("new-market email:", out.error);
}

// A resolution emails everyone who held shares in the market, with what they were paid.
async function notifyResolved(env: Env, db: D1Database, id: number): Promise<void> {
  if (!mailReady(env)) return;
  const m = await db.prepare(MARKET_SELECT + " WHERE m.id = ?").bind(id).first<MarketRow>();
  if (!m || m.status === "open") return;
  const {results} = await db.prepare(`SELECT u.email, u.unsub_token, SUM(${PAYOUT}) AS paid
    FROM (${POSITION_SELECT}) p JOIN users u ON u.id = p.user_id JOIN markets m ON m.id = p.market_id
    WHERE p.market_id = ? AND u.notify = 1 AND u.unsub_token IS NOT NULL GROUP BY u.id`)
    .bind(id).all<{email: string; unsub_token: string; paid: number}>();
  const result = m.status === "void" ? "Voided" : "Resolved " + outcomeName(m, m.outcome);
  const out = await sendEmails(env, results.map(u => ({
    to: u.email, token: u.unsub_token, subject: `${result}: ${m.question}`,
    heading: `${result}: ${m.question}`,
    lines: [`Your payout was ${u.paid.toLocaleString("en-US", {maximumFractionDigits: 2})} credits.`],
    link: `${site(env)}/m/${id}`, linkText: "See the market",
  })));
  if (out.error) console.error("resolution email:", out.error);
}

async function saveSettings(ctx: Ctx, data: Body) {
  const user = account(ctx);
  const {notify, anonymous_mode} = data;
  if ((notify === undefined && anonymous_mode === undefined)
      || (notify !== undefined && typeof notify !== "boolean")
      || (anonymous_mode !== undefined && typeof anonymous_mode !== "boolean")) throw new ApiError(400, "Bad setting.");
  const updated = await ctx.db.prepare(`UPDATE users SET notify = COALESCE(?, notify),
    anonymous_mode = COALESCE(?, anonymous_mode) WHERE id = ? RETURNING *`)
    .bind(notify === undefined ? null : Number(notify), anonymous_mode === undefined ? null : Number(anonymous_mode), user.id)
    .first<UserRow>();
  if (!updated) throw new ApiError(404, "No such account.");
  return {user: userJson(updated)};
}

const PROFILE_VISIBLE = "u.id = ? AND (u.anonymous_mode = 0 OR u.id = ?)";
interface Profile {
  id: number; name: string; bio: string; class_year: number | null; major: string; has_avatar: number;
}
type ProfilePerson = Pick<Profile, "id" | "name">;

async function getProfile(ctx: Ctx, id: number) {
  const uid = uidOf(ctx);
  const [record, connections, reputation, reportable] = await ctx.db.batch<
    Profile & {direction: "follower" | "following"; positive: number; total: number; question: string; reviewed: number | null;
      reported: number | null}>([
    ctx.db.prepare(`SELECT u.id, u.name, COALESCE(p.bio, '') AS bio, p.class_year,
      COALESCE(p.major, '') AS major, p.avatar IS NOT NULL AS has_avatar
    FROM users u LEFT JOIN profiles p ON p.user_id = u.id WHERE ${PROFILE_VISIBLE}`)
      .bind(id, uid),
    ctx.db.prepare(`SELECT u.id, u.name, c.direction FROM (
      SELECT follower_id AS user_id, 'follower' AS direction FROM follows WHERE followed_id = ?1
      UNION ALL
      SELECT followed_id, 'following' FROM follows WHERE follower_id = ?1
    ) c JOIN users u ON u.id = c.user_id
    WHERE u.anonymous_mode = 0 OR u.id = ?2
    ORDER BY u.name COLLATE NOCASE, u.id`).bind(id, uid),
    ctx.db.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(v.truthful), 0) AS positive FROM reputation_votes v
      JOIN markets m ON m.id = v.market_id LEFT JOIN groups g ON g.id = m.group_id
      WHERE m.creator_id = ? AND ${PUBLIC_SETTLEMENT}`).bind(id),
    ctx.db.prepare(`SELECT m.id, m.question, r.created AS reported, r.reviewed
      FROM markets m LEFT JOIN groups g ON g.id = m.group_id LEFT JOIN reputation_reports r ON r.market_id = m.id
      WHERE m.creator_id = ?1 AND m.creator_id = ?2 AND ${PUBLIC_SETTLEMENT}
      AND EXISTS (SELECT 1 FROM reputation_votes WHERE market_id = m.id AND truthful = 0)
      ORDER BY m.resolved_at DESC, m.id DESC`).bind(id, uid),
  ]);
  const profile = record!.results[0];
  if (!profile) throw new ApiError(404, "Profile unavailable.");
  const followers: ProfilePerson[] = [], following: ProfilePerson[] = [];
  for (const row of connections!.results) {
    (row.direction === "follower" ? followers : following).push({id: row.id, name: row.name});
  }
  const {positive, total} = reputation!.results[0]!;
  return {profile: {...profile, has_avatar: !!profile.has_avatar}, followers, following,
    reputation: {positive, total, starting: START_REPUTATION, score: START_REPUTATION + positive - (total - positive)},
    reportable_markets: reportable!.results,
    is_following: followers.some(person => person.id === uid)};
}

async function rateSettlement(ctx: Ctx, id: number, data: Body) {
  const uid = account(ctx).id;
  if (typeof data.truthful !== "boolean") throw new ApiError(400, "Choose how you would rate the settlement.");
  const result = await ctx.db.prepare(`INSERT INTO reputation_votes (market_id, voter_id, truthful)
    SELECT m.id, ?2, ?3 FROM markets m LEFT JOIN groups g ON g.id = m.group_id WHERE m.id = ?1 AND ${CAN_RATE}
    ON CONFLICT (market_id, voter_id) DO NOTHING`).bind(id, uid, Number(data.truthful)).run();
  if (!result.meta.changes) throw new ApiError(409, "This market is unavailable for voting or you have already voted.");
  return {truthful: Number(data.truthful)};
}

async function reportSettlement(ctx: Ctx, id: number, data: Body) {
  const uid = account(ctx).id, reason = textField(data, "reason", 10, 1000, "Explanation"), ts = now();
  if (typeof data.email_admin !== "boolean") throw new ApiError(400, "Choose whether to email the admin.");
  const saved = await ctx.db.prepare(`INSERT INTO settlement_reports (market_id, reporter_id, reason, created, email_requested)
    SELECT m.id, ?2, ?3, ?4, (?5 AND NOT EXISTS (
      SELECT 1 FROM settlement_reports WHERE market_id = m.id AND email_requested = 1 AND created > ?4 - 3600
    ))
    FROM markets m LEFT JOIN groups g ON g.id = m.group_id
    WHERE m.id = ?1 AND ${CAN_RATE} AND EXISTS (
      SELECT 1 FROM reputation_votes WHERE market_id = m.id AND voter_id = ?2 AND truthful = 0
    )
    ON CONFLICT (market_id, reporter_id) DO NOTHING RETURNING email_requested`)
    .bind(id, uid, reason, ts, Number(data.email_admin && mailReady(ctx.env))).first<number>("email_requested");
  if (saved === null) throw new ApiError(409, "Vote inaccurate before reporting. Each trader can submit one report per market.");
  if (!data.email_admin) return {email: "not_requested"};
  if (!mailReady(ctx.env)) return {email: "unavailable"};
  if (!saved) return {email: "recently_requested"};
  try {
    const {results} = await ctx.db.prepare("SELECT email, unsub_token, is_admin FROM users WHERE notify = 1 AND unsub_token IS NOT NULL")
      .all<{email: string; unsub_token: string; is_admin: number}>();
    const result = await sendEmails(ctx.env, results.filter(admin => isAdmin(ctx.env, admin)).map(admin => ({
      to: admin.email, token: admin.unsub_token, subject: "Cauldet settlement report",
      heading: "A trader requested a settlement review", lines: [],
      link: `${site(ctx.env)}/#/admin`, linkText: "Open the admin review queue",
    })));
    if (result.sent > 0) return {email: "sent"};
  } catch (e) {
    console.error("settlement report email:", errorText(e));
  }
  return {email: "unavailable"};
}

async function settlementReports(ctx: Ctx) {
  if (!account(ctx).is_admin) throw new ApiError(403, "Only the admin can see this.");
  const {results} = await ctx.db.prepare(`SELECT r.id, r.market_id, r.reason, r.created, m.question, m.description,
    m.outcome, m.outcomes_json, m.q_yes, m.q_no, u.name
    FROM settlement_reports r JOIN markets m ON m.id = r.market_id JOIN users u ON u.id = r.reporter_id
    WHERE r.reviewed IS NULL ORDER BY r.created, r.id`).all<MarketRow & {market_id: number; reason: string; name: string}>();
  return {reports: results.map(r => ({id: r.id, market_id: r.market_id, reason: r.reason, created: r.created,
    question: r.question, criteria: r.description, outcome: outcomeName(r, r.outcome), name: r.name}))};
}

async function reviewSettlementReport(ctx: Ctx, id: number) {
  if (!account(ctx).is_admin) throw new ApiError(403, "Only the admin can review reports.");
  const result = await ctx.db.prepare("UPDATE settlement_reports SET reviewed = ? WHERE id = ? AND reviewed IS NULL").bind(now(), id).run();
  if (!result.meta.changes) throw new ApiError(404, "No open report found.");
  return {ok: true};
}

async function reportReputation(ctx: Ctx, id: number, data: Body) {
  const reason = textField(data, "reason", 10, 1000, "Report");
  const saved = await ctx.db.prepare(`INSERT INTO reputation_reports (market_id, reason, created)
    SELECT m.id, ?, ? FROM markets m LEFT JOIN groups g ON g.id = m.group_id
    WHERE m.id = ? AND m.creator_id = ? AND ${PUBLIC_SETTLEMENT}
    AND EXISTS (SELECT 1 FROM reputation_votes WHERE market_id = m.id AND truthful = 0)
    ON CONFLICT (market_id) DO NOTHING`).bind(reason, now(), id, account(ctx).id).run();
  if (!saved.meta.changes) throw new ApiError(409, "This market is unavailable for reporting or already has a report.");
  return {ok: true};
}

async function reputationReports(ctx: Ctx) {
  if (!account(ctx).is_admin) throw new ApiError(403, "Only the admin can see this.");
  const {results} = await ctx.db.prepare(`SELECT m.id, m.question, u.name, r.reason, r.created,
    (SELECT COUNT(*) FROM reputation_votes WHERE market_id = m.id AND truthful = 0) AS negative_votes
    FROM reputation_reports r JOIN markets m ON m.id = r.market_id JOIN users u ON u.id = m.creator_id
    LEFT JOIN groups g ON g.id = m.group_id
    WHERE r.reviewed IS NULL AND ${PUBLIC_SETTLEMENT}
    ORDER BY r.created, m.id`).all();
  return {reports: results};
}

async function reviewReputationReport(ctx: Ctx, id: number) {
  if (!account(ctx).is_admin) throw new ApiError(403, "Only the admin can review reports.");
  const updated = await ctx.db.prepare(`UPDATE reputation_reports SET reviewed = ? WHERE market_id = ? AND reviewed IS NULL
    AND EXISTS (SELECT 1 FROM markets m LEFT JOIN groups g ON g.id = m.group_id
      WHERE m.id = reputation_reports.market_id AND ${PUBLIC_SETTLEMENT})`).bind(now(), id).run();
  if (!updated.meta.changes) throw new ApiError(404, "No open report found.");
  return {ok: true};
}

async function setFollow(ctx: Ctx, id: number, data: Body) {
  const uid = account(ctx).id;
  if (typeof data.following !== "boolean") throw new ApiError(400, "Choose whether to follow this person.");
  if (id === uid) throw new ApiError(400, "You can't follow yourself.");
  if (data.following) {
    const followed = await ctx.db.prepare(`INSERT INTO follows (follower_id, followed_id)
      SELECT ?, id FROM users WHERE id = ? AND anonymous_mode = 0
      ON CONFLICT (follower_id, followed_id) DO UPDATE SET followed_id = excluded.followed_id
      RETURNING followed_id`).bind(uid, id).first();
    if (!followed) throw new ApiError(404, "Profile unavailable.");
  } else {
    await ctx.db.prepare("DELETE FROM follows WHERE follower_id = ? AND followed_id = ?").bind(uid, id).run();
  }
  return getProfile(ctx, id);
}

async function peopleActivity(ctx: Ctx, scope: "recent" | "following") {
  const uid = uidOf(ctx);
  const {results} = await ctx.db.prepare(`WITH activity AS (
    SELECT id AS event_id, user_id, market_id, side, shares, ts, 'trade' AS kind FROM trades WHERE anonymous = 0
    UNION ALL
    SELECT id, creator_id, id, NULL, NULL, created, 'market' FROM markets
  )
  SELECT a.kind, a.ts, a.shares, u.id AS user_id, u.name, p.avatar IS NOT NULL AS has_avatar,
    m.id AS market_id, m.question, m.outcomes_json, m.q_yes, m.q_no, a.side
  FROM activity a JOIN users u ON u.id = a.user_id JOIN markets m ON m.id = a.market_id
  LEFT JOIN groups g ON g.id = m.group_id LEFT JOIN profiles p ON p.user_id = u.id
  WHERE u.anonymous_mode = 0 AND ${VISIBLE}
    AND (NOT ? OR EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = ? AND f.followed_id = u.id))
  ORDER BY a.ts DESC, a.event_id DESC, a.kind LIMIT 50`).bind(uid, Number(scope === "following"), uid)
    .all<MarketRow & {kind: "trade" | "market"; ts: number; shares: number | null; user_id: number; name: string;
      has_avatar: number; market_id: number; side: string | null}>();
  return {activity: results.map(row => ({
    kind: row.kind, ts: row.ts, market_id: row.market_id, question: row.question,
    person: {id: row.user_id, name: row.name, has_avatar: !!row.has_avatar},
    shares: row.shares, outcome: row.kind === "trade" ? outcomeName(row, row.side) : null,
  }))};
}

const CHAT_ACCESS = `(?1 IS NULL OR EXISTS (
  SELECT 1 FROM group_members WHERE group_id = ?1 AND user_id = ?2
))`;

async function chatMessages(ctx: Ctx, room: "general" | number) {
  const group = room === "general" ? null : room, uid = account(ctx).id;
  const [access, messages] = await ctx.db.batch([
    ctx.db.prepare(`SELECT 1 WHERE ${CHAT_ACCESS}`).bind(group, uid),
    ctx.db.prepare(`SELECT c.id, c.message, c.ts, c.user_id = ?2 AS own,
      CASE WHEN u.anonymous_mode = 0 THEN u.name END AS name
      FROM chat_messages c JOIN users u ON u.id = c.user_id
      WHERE c.group_id IS ?1 AND ${CHAT_ACCESS} ORDER BY c.id DESC LIMIT 50`).bind(group, uid),
  ]);
  if (!access!.results.length) throw new ApiError(404, "Chat room unavailable.");
  return {messages: messages!.results.reverse()};
}

async function sendChatMessage(ctx: Ctx, room: "general" | number, data: Body) {
  const group = room === "general" ? null : room, uid = account(ctx).id;
  const message = textField(data, "message", 1, 1000, "Message");
  const sent = await ctx.db.prepare(`INSERT INTO chat_messages (group_id, user_id, message, ts)
    SELECT ?1, ?2, ?3, ?4 WHERE ${CHAT_ACCESS}`).bind(group, uid, message, now()).run();
  if (!sent.meta.changes) throw new ApiError(404, "Chat room unavailable.");
  return {id: sent.meta.last_row_id};
}

async function getAvatar(ctx: Ctx, id: number): Promise<Response> {
  const avatar = await ctx.db.prepare(`SELECT p.avatar FROM users u JOIN profiles p ON p.user_id = u.id WHERE ${PROFILE_VISIBLE}`)
    .bind(id, uidOf(ctx)).first<number[]>("avatar");
  if (!avatar) throw new ApiError(404, "Profile photo unavailable.");
  return new Response(new Uint8Array(avatar), {headers: {
    "Content-Type": "image/jpeg", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
  }});
}

function profilePhoto(value: unknown): Uint8Array {
  const invalid = new ApiError(400, "Upload a JPEG profile photo no larger than 256 × 256 pixels and 45 KB.");
  if (typeof value !== "string" || value.length > 60_000) throw invalid;
  let bytes: Uint8Array;
  try { bytes = Uint8Array.from(atob(value), c => c.charCodeAt(0)); }
  catch { throw invalid; }
  if (bytes[0] !== 255 || bytes[1] !== 216 || bytes.at(-2) !== 255 || bytes.at(-1) !== 217) throw invalid;

  // Check the frame size before the image can be served to other users.
  let hasFrame = false;
  for (let offset = 2; offset + 3 < bytes.length;) {
    if (bytes[offset++] !== 255) break;
    while (bytes[offset] === 255) offset++;
    const marker = bytes[offset++];
    const length = (bytes[offset]! << 8) + bytes[offset + 1]!;
    if (length < 2 || offset + length > bytes.length - 2) break;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (length < 8) break;
      const height = (bytes[offset + 3]! << 8) + bytes[offset + 4]!;
      const width = (bytes[offset + 5]! << 8) + bytes[offset + 6]!;
      if (!width || !height || Math.max(width, height) > 256) break;
      hasFrame = true;
    }
    if (marker === 0xda) {
      if (hasFrame) return bytes;
      break;
    }
    offset += length;
  }
  throw invalid;
}

async function saveProfile(ctx: Ctx, data: Body) {
  const {id, name} = account(ctx);
  const bio = data.bio === undefined ? null : textField(data, "bio", 0, 400, "Bio");
  const major = data.major === undefined ? null : textField(data, "major", 0, 80, "Major");
  const year = data.class_year ?? null;
  if (year !== null && (typeof year !== "number" || !Number.isInteger(year) || year < 1900 || year > 2200)) {
    throw new ApiError(400, "Enter a class year from 1900 to 2200.");
  }
  const avatar = data.avatar == null ? null : profilePhoto(data.avatar);
  const saved = await ctx.db.prepare(`INSERT INTO profiles (user_id, bio, major, class_year, avatar)
    VALUES (?1, COALESCE(?2, ''), COALESCE(?3, ''), ?4, ?5)
    ON CONFLICT(user_id) DO UPDATE SET bio = COALESCE(?2, bio), major = COALESCE(?3, major),
      class_year = CASE WHEN ?6 THEN excluded.class_year ELSE profiles.class_year END,
      avatar = CASE WHEN ?7 THEN excluded.avatar ELSE profiles.avatar END
    RETURNING bio, major, class_year, avatar IS NOT NULL AS has_avatar`)
    .bind(id, bio, major, year, avatar, Number(data.class_year !== undefined), Number(data.avatar !== undefined))
    .first<Omit<Profile, "id" | "name">>();
  if (!saved) throw new Error("The profile wasn't saved.");
  return {profile: {id, name, ...saved, has_avatar: !!saved.has_avatar}};
}

// Admin only: send yourself one email, and get back exactly what the mail service said.
async function adminTestEmail(ctx: Ctx) {
  const user = account(ctx);
  if (!user.is_admin) throw new ApiError(403, "Only the admin can do this.");
  let token = user.unsub_token;
  if (!token) {
    await ctx.db.prepare("UPDATE users SET unsub_token = lower(hex(randomblob(16))) WHERE id = ?").bind(user.id).run();
    token = await ctx.db.prepare("SELECT unsub_token FROM users WHERE id = ?").bind(user.id).first<string>("unsub_token");
  }
  if (!token) throw new Error("No unsubscribe token.");
  const out = await sendEmails(ctx.env, [{to: user.email, token, subject: "Cauldet test email",
    heading: "Email is working", lines: ["This is a test from the People page. New markets and resolutions will arrive like this."],
    link: `${ctx.env.SITE_URL ? site(ctx.env) : ""}/#/`, linkText: "Open Cauldet"}]);
  if (out.error) throw new ApiError(502, out.error);
  return {ok: true, to: user.email};
}

// The page behind an email's unsubscribe link. Looking at it changes nothing (mail scanners
// open links); pressing the button, or a mail app's own one-click unsubscribe, does.
async function unsubscribe(request: Request, env: Env, url: URL): Promise<Response> {
  const token = url.searchParams.get("t") || "";
  const page = (title: string, body: string, status = 200) => new Response(
    `<!DOCTYPE html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} - Cauldet</title><body style="font-family:Helvetica,Arial,sans-serif;max-width:420px;margin:15vh auto;padding:0 24px;color:#0a0a0a">
<p style="font-size:14px"><span style="color:#c41230">&#9679;</span> <b>cauldet</b></p><h1 style="font-weight:500">${title}</h1>${body}</body></html>`,
    {status, headers: {"Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store"}});
  const user = /^[a-f0-9]{32}$/.test(token)
    && await env.DB.prepare("SELECT id, notify FROM users WHERE unsub_token = ?").bind(token).first<{id: number; notify: number}>();
  if (!user) return page("That link doesn't work", "<p>You can turn emails off from Settings on Cauldet instead.</p>", 404);
  if (request.method === "POST") {
    await env.DB.prepare("UPDATE users SET notify = 0 WHERE id = ?").bind(user.id).run();
    return page("You're unsubscribed", `<p>Cauldet won't email you again. You can turn emails back on from Settings.</p><p><a href="/" style="color:#c41230">Back to Cauldet</a></p>`);
  }
  if (!user.notify) return page("You're unsubscribed", `<p>Cauldet isn't emailing you.</p><p><a href="/" style="color:#c41230">Back to Cauldet</a></p>`);
  return page("Stop Cauldet emails?", `<p>No more emails about new markets or results.</p>
<form method="POST"><button style="font:inherit;background:#c41230;color:#fff;border:0;padding:12px 20px;cursor:pointer">Unsubscribe</button></form>`);
}

// ---- admin dashboard ------------------------------------------------------------------
// Two staff roles. A moderator keeps the place tidy: deletes comments, fixes a market's wording,
// removes markets nobody has traded, suspends accounts. An admin can also do whatever moves credits
// or power: cancel a traded market, undo someone's trades, resolve, change roles, see emails.
// Every action is written to admin_log.

function staff(ctx: Ctx): UserRow {
  const user = account(ctx);
  if (user.role === "user") throw new ApiError(403, "Only moderators and admins can do this.");
  return user;
}
function adminOnly(ctx: Ctx): UserRow {
  const user = account(ctx);
  if (user.role !== "admin") throw new ApiError(403, "Only an admin can do this.");
  return user;
}

const record = (ctx: Ctx, action: string, target: string, detail = "") => ctx.db.prepare(
  "INSERT INTO admin_log (actor_id, action, target, detail, created) VALUES (?, ?, ?, ?, ?)")
  .bind(account(ctx).id, action, target, detail, now()).run();

// The first account ever made. Its role and standing can't be changed from the dashboard.
const founderId = (db: D1Database) => db.prepare("SELECT MIN(id) AS id FROM users").first<number>("id");

// Staff: everyone, with what staff need to judge an account. Emails go to admins only.
async function adminUsers(ctx: Ctx) {
  const me = staff(ctx);
  type Row = Pick<UserRow, "id" | "name" | "email" | "is_admin" | "created" | "notify" | "role" | "suspended"> & {trades: number; last_trade: number | null; groups: number; limit_buys: number};
  const [{results}, board, founder] = [await ctx.db.prepare(
    `SELECT u.id, u.name, u.email, u.is_admin, u.role, u.suspended, u.created, u.notify,
            (SELECT COUNT(*) FROM trades t WHERE t.user_id = u.id) AS trades,
            (SELECT MAX(ts) FROM trades t WHERE t.user_id = u.id) AS last_trade,
            (SELECT COUNT(*) FROM group_members gm WHERE gm.user_id = u.id) AS groups,
            COALESCE((SELECT SUM(flat) FROM trades t WHERE t.user_id = u.id AND t.ts > ?), 0) AS limit_buys
     FROM users u ORDER BY u.created`).bind(now() - LIMIT_BUY_WINDOW).all<Row>(), await ranking(ctx.db, true), await founderId(ctx.db)];
  const worth = new Map(board.map(r => [r.id, r]));
  return {mail_ready: mailReady(ctx.env), limit_buy_warn: LIMIT_BUY_WARN, my_role: me.role, users: results.map(u => ({
    ...u, email: me.role === "admin" ? u.email : null, is_admin: isAdmin(ctx.env, u), role: isAdmin(ctx.env, u) ? "admin" as const : u.role === "admin" ? "user" as const : u.role,
    is_configured: isConfiguredAdmin(ctx.env, u.email), suspended: !!u.suspended, notify: u.notify !== 0,
    is_founder: u.id === founder, is_me: u.id === me.id,
    balance: worth.get(u.id)?.balance ?? 0, net_worth: worth.get(u.id)?.net_worth ?? 0}))};
}

// Staff: the numbers, every market with who has traded it, recent comments, and the action log.
async function adminOverview(ctx: Ctx) {
  const me = staff(ctx), db = ctx.db;
  const [counts, markets, traders, comments, log, chat] = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT (SELECT COUNT(*) FROM users) AS users, (SELECT COUNT(*) FROM users WHERE suspended = 1) AS suspended,
      (SELECT COUNT(*) FROM markets WHERE status = 'open' AND multi = 0) AS open_markets,
      (SELECT COUNT(*) FROM markets WHERE status <> 'open' AND multi = 0) AS resolved_markets,
      (SELECT COUNT(*) FROM trades) AS trades, (SELECT COUNT(*) FROM comments) AS comments,
      (SELECT COALESCE(SUM(balance), 0) FROM users) AS credits`),
    db.prepare(`SELECT m.id, m.question, m.description, m.status, m.outcome, m.closes_at, m.created, m.multi, m.parent_id, m.answer,
      m.outcomes_json IS NOT NULL AS several,
      u.name AS creator, g.name AS group_name,
      (SELECT COUNT(*) FROM trades t WHERE t.market_id = m.id) AS trades,
      COALESCE((SELECT SUM(ABS(credits)) FROM trades t WHERE t.market_id = m.id), 0) AS volume
      FROM markets m JOIN users u ON u.id = m.creator_id LEFT JOIN groups g ON g.id = m.group_id
      ORDER BY COALESCE(m.parent_id, m.id) DESC, m.parent_id IS NOT NULL, m.id`),
    db.prepare(`SELECT t.market_id, t.user_id, u.name, COUNT(*) AS trades, SUM(t.credits) AS spent
      FROM trades t JOIN users u ON u.id = t.user_id GROUP BY t.market_id, t.user_id ORDER BY t.market_id, spent DESC`),
    db.prepare(`SELECT c.id, c.market_id, m.question, c.user_id, u.name, c.body, c.created AS ts
      FROM comments c JOIN users u ON u.id = c.user_id JOIN markets m ON m.id = c.market_id ORDER BY c.id DESC LIMIT 50`),
    db.prepare(`SELECT l.id, u.name AS actor, l.action, l.target, l.detail, l.created AS ts
      FROM admin_log l JOIN users u ON u.id = l.actor_id ORDER BY l.id DESC LIMIT 100`),
    // The general chat room only: a group's own chat stays between its members.
    db.prepare(`SELECT c.id, c.user_id, u.name, c.message AS body, c.ts FROM chat_messages c JOIN users u ON u.id = c.user_id
      WHERE c.group_id IS NULL ORDER BY c.id DESC LIMIT 50`),
  ]);
  return {my_role: me.role, counts: counts!.results[0], markets: markets!.results, traders: traders!.results,
    comments: comments!.results, log: log!.results, chat: chat!.results};
}

// Admin: make someone a moderator or an admin, or back to an ordinary account.
async function setRole(ctx: Ctx, id: number, data: Body) {
  const me = adminOnly(ctx), role = data.role;
  if (role !== "user" && role !== "moderator" && role !== "admin") throw new ApiError(400, "Role must be user, moderator or admin.");
  if (id === me.id) throw new ApiError(400, "You can't change your own role. Ask another admin.");
  if (id === await founderId(ctx.db)) throw new ApiError(400, "The founding account's role can't be changed.");
  const target = await ctx.db.prepare("SELECT email FROM users WHERE id = ?").bind(id).first<string>("email");
  if (target == null) throw new ApiError(404, "No such person.");
  if (isConfiguredAdmin(ctx.env, target)) throw new ApiError(400, "This person is an admin through the ADMIN_ANDREW_IDS setting, which can only be changed there.");
  const who = await ctx.db.prepare("UPDATE users SET role = ?, is_admin = ? WHERE id = ? RETURNING name").bind(role, role === "admin" ? 1 : 0, id).first<string>("name");
  if (who == null) throw new ApiError(404, "No such person.");
  await record(ctx, `made ${role === "user" ? "an ordinary account" : role === "admin" ? "an admin" : "a moderator"}`, who);
  return {role};
}

// Staff: stop an account trading, posting and creating (it can still look), or lift that.
// A moderator can't suspend staff; nobody can suspend themselves or the founding account.
async function setSuspended(ctx: Ctx, id: number, data: Body) {
  const me = staff(ctx);
  if (typeof data.suspended !== "boolean") throw new ApiError(400, "Bad request.");
  const row = await ctx.db.prepare("SELECT name, role, is_admin, email FROM users WHERE id = ?").bind(id).first<{name: string; role: Role; is_admin: number; email: string}>();
  if (!row) throw new ApiError(404, "No such person.");
  const who = {name: row.name, role: isAdmin(ctx.env, row) ? "admin" as Role : row.role};
  if (id === me.id) throw new ApiError(400, "You can't suspend yourself.");
  if (id === await founderId(ctx.db)) throw new ApiError(400, "The founding account can't be suspended.");
  if (me.role !== "admin" && who.role !== "user") throw new ApiError(403, "Only an admin can suspend a moderator or admin.");
  await ctx.db.prepare("UPDATE users SET suspended = ? WHERE id = ?").bind(data.suspended ? 1 : 0, id).run();
  await record(ctx, data.suspended ? "suspended" : "lifted the suspension of", who.name, typeof data.reason === "string" ? data.reason.slice(0, 300) : "");
  return {suspended: data.suspended};
}

// Staff: fix a market's wording or closing time. For an answer or sub-market, `answer` is its own text.
async function editMarket(ctx: Ctx, id: number, data: Body) {
  staff(ctx);
  const db = ctx.db;
  const m = await db.prepare("SELECT id, question, description, closes_at, parent_id, answer FROM markets WHERE id = ?").bind(id)
    .first<Pick<MarketRow, "id" | "question" | "description" | "closes_at" | "parent_id" | "answer">>();
  if (!m) throw new ApiError(404, "No such market.");
  const description = data.description === undefined ? m.description : textField(data, "description", 0, 2000, "Resolution criteria");
  const writes: D1PreparedStatement[] = [];
  let what = m.question;
  if (m.parent_id != null) { // an answer or sub-market: its question is "Parent — Answer"
    const answer = data.answer === undefined ? m.answer ?? "" : textField(data, "answer", 1, 60, "Name");
    const parent = await db.prepare("SELECT question FROM markets WHERE id = ?").bind(m.parent_id).first<string>("question");
    what = `${parent} — ${answer}`;
    writes.push(db.prepare("UPDATE markets SET answer = ?, question = ?, description = ? WHERE id = ?").bind(answer, what, description, id));
  } else {
    const question = data.question === undefined ? m.question : textField(data, "question", 1, 500, "Question");
    const closesAt = data.closes_at === undefined ? m.closes_at : numberField(data, "closes_at", "Closing time");
    what = question;
    writes.push(db.prepare("UPDATE markets SET question = ?, description = ?, closes_at = ? WHERE id = ?").bind(question, description, closesAt, id),
      db.prepare("UPDATE markets SET question = ? || ' — ' || answer, closes_at = ? WHERE parent_id = ?").bind(question, closesAt, id));
  }
  // Its link-preview picture is out of date now.
  writes.push(db.prepare("DELETE FROM cards WHERE id = ?1 OR id IN (SELECT id FROM markets WHERE parent_id = ?1)").bind(id));
  await db.batch(writes);
  await record(ctx, "edited a market", `market ${id}`, m.question === what ? "wording or closing time" : `"${m.question}" → "${what}"`);
  return {ok: true};
}

// Removes an open market as if it never ran: everyone gets back exactly what they put in, and the
// market, anything under it, its trades, holdings and comments are deleted. Staff may do this to a
// market nobody has traded (a duplicate, spam); once credits have moved it takes an admin.
async function cancelMarket(ctx: Ctx, id: number, data: Body) {
  const me = staff(ctx), db = ctx.db;
  const reason = textField(data, "reason", 3, 300, "Reason");
  const IDS = "(SELECT id FROM markets WHERE id = ?1 OR parent_id = ?1)";
  const m = await db.prepare(`SELECT question, (SELECT COUNT(*) FROM markets WHERE id IN ${IDS} AND status <> 'open') AS settled,
      (SELECT COUNT(*) FROM trades WHERE market_id IN ${IDS}) AS trades,
      (SELECT COALESCE(SUM(credits), 0) FROM trades WHERE market_id IN ${IDS}) AS refunded
    FROM markets WHERE id = ?1`).bind(id).first<{question: string; settled: number; trades: number; refunded: number}>();
  if (!m) throw new ApiError(404, "No such market.");
  if (m.settled) throw new ApiError(400, "Part of this market is already resolved and paid out, so it can't be cancelled.");
  if (m.trades > 0 && me.role !== "admin") throw new ApiError(403, "This market has trades. Only an admin can cancel it and refund them.");
  // The refund is worked out inside the batch, from the trades as they stand at that moment.
  await db.batch([
    db.prepare(`UPDATE users SET balance = balance + (SELECT SUM(t.credits) FROM trades t WHERE t.user_id = users.id AND t.market_id IN ${IDS})
      WHERE id IN (SELECT user_id FROM trades WHERE market_id IN ${IDS})`).bind(id),
    // Their saved cost basis was worked out from these trades, so it is rebuilt next time they look.
    db.prepare(`DELETE FROM portfolio_basis WHERE user_id IN (SELECT user_id FROM trades WHERE market_id IN ${IDS})`).bind(id),
    ...["positions", "outcome_positions", "trades", "comments", "limit_orders", "reputation_votes", "reputation_reports", "settlement_reports"]
      .map(table => db.prepare(`DELETE FROM ${table} WHERE market_id IN ${IDS}`).bind(id)),
    db.prepare(`DELETE FROM cards WHERE id IN ${IDS}`).bind(id),
    db.prepare("DELETE FROM markets WHERE id = ?1 OR parent_id = ?1").bind(id),
  ]);
  await record(ctx, "cancelled a market", `"${m.question}"`, `${reason} (${m.trades} trades, ${Math.round(m.refunded)} credits refunded)`);
  return {ok: true, trades: m.trades, refunded: m.refunded};
}

// Fails the surrounding batch unless the market is still open at the version we read. (The ordinary
// guard also checks the actor can see the market, which staff acting on a private group may not.)
const staffGuard = (db: D1Database, id: number, version: number) => db.prepare(
  "INSERT INTO guard (ok) SELECT NULL WHERE NOT EXISTS (SELECT 1 FROM markets WHERE id = ? AND version = ? AND status = 'open')").bind(id, version);

// Admin: undo everything one person did in an open market. They get back what they put in, their
// holding and trades are removed, and their effect on the price is taken out.
async function undoTrades(ctx: Ctx, id: number, data: Body) {
  adminOnly(ctx);
  const db = ctx.db, uid = numberField(data, "user_id", "Person");
  return withRetry(async () => {
    const m = await db.prepare("SELECT question, status, version, q_yes, q_no, outcomes_json FROM markets WHERE id = ?").bind(id)
      .first<Pick<MarketRow, "question" | "status" | "version" | "q_yes" | "q_no" | "outcomes_json">>();
    if (!m) throw new ApiError(404, "No such market.");
    if (m.status !== "open") throw new ApiError(400, "This market is resolved and paid out, so trades can't be undone.");
    const [who, sides] = await db.batch<Record<string, unknown>>([
      db.prepare(`SELECT u.name, COUNT(t.id) AS trades, COALESCE(SUM(t.credits), 0) AS refunded FROM users u
        LEFT JOIN trades t ON t.user_id = u.id AND t.market_id = ?1 WHERE u.id = ?2`).bind(id, uid),
      // The shares of each trade that went through the market maker. Older trades didn't record it.
      db.prepare(`SELECT side, SUM(COALESCE(moved, shares - flat / ${1 - PRICE_FLOOR})) AS moved FROM trades
        WHERE market_id = ? AND user_id = ? GROUP BY side`).bind(id, uid),
    ]);
    const t = who!.results[0] as {name: string; trades: number; refunded: number} | undefined;
    if (!t) throw new ApiError(404, "No such person.");
    if (!t.trades) throw new ApiError(400, `${t.name} has no trades in this market.`);
    const moved = new Map(sides!.results.map(r => [String(r.side), Number(r.moved)]));
    const outcomes = options(m).map(o => ({...o, quantity: o.quantity - (moved.get(o.id) ?? 0)}));
    await db.batch([
      staffGuard(db, id, m.version),
      m.outcomes_json
        ? db.prepare("UPDATE markets SET outcomes_json = ?, version = version + 1 WHERE id = ?").bind(JSON.stringify(outcomes), id)
        : db.prepare("UPDATE markets SET q_yes = ?, q_no = ?, version = version + 1 WHERE id = ?").bind(outcomes[0]!.quantity, outcomes[1]!.quantity, id),
      db.prepare("UPDATE users SET balance = balance + (SELECT COALESCE(SUM(credits), 0) FROM trades WHERE market_id = ?1 AND user_id = ?2) WHERE id = ?2").bind(id, uid),
      db.prepare("DELETE FROM positions WHERE market_id = ? AND user_id = ?").bind(id, uid),
      db.prepare("DELETE FROM outcome_positions WHERE market_id = ? AND user_id = ?").bind(id, uid),
      db.prepare("DELETE FROM trades WHERE market_id = ? AND user_id = ?").bind(id, uid),
      db.prepare("DELETE FROM portfolio_basis WHERE user_id = ?").bind(uid), // rebuilt from their remaining trades
      db.prepare("DELETE FROM cards WHERE id = ?").bind(id),
    ]);
    await record(ctx, "undid trades", `${t.name} in "${m.question}"`, `${t.trades} trades, ${Math.round(t.refunded)} credits returned`);
    return {ok: true, trades: t.trades, refunded: t.refunded};
  });
}

// Staff: remove a message from the general chat room.
async function deleteChatMessage(ctx: Ctx, id: number) {
  staff(ctx);
  const gone = await ctx.db.prepare("DELETE FROM chat_messages WHERE id = ? AND group_id IS NULL RETURNING message").bind(id).first<string>("message");
  if (gone == null) throw new ApiError(404, "No such message.");
  await record(ctx, "deleted a chat message", `message ${id}`, gone.slice(0, 200));
  return {ok: true};
}


// ---- groups -------------------------------------------------------------------

const GROUP_SELECT = `
SELECT g.*, u.name AS owner,
       (SELECT COUNT(*) FROM group_members gm WHERE gm.group_id = g.id) AS members,
       (SELECT COUNT(*) FROM markets m WHERE m.group_id = g.id) AS markets,
       EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.user_id = ?) AS is_member
FROM groups g JOIN users u ON u.id = g.owner_id`;

const groupJson = (g: GroupRow, uid: number) => ({
  id: g.id, name: g.name, description: g.description, is_private: !!g.is_private, owner: g.owner,
  members: g.members, markets: g.markets, is_member: !!g.is_member, is_owner: g.owner_id === uid, mode: g.mode,
  invite_code: g.owner_id === uid && g.invite_active ? g.invite_code : undefined,
});

const randomHex = (bytes: number): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(bytes)), octet => octet.toString(16).padStart(2, "0")).join("");
const inviteCode = () => "t" + randomHex(24);

const groupRecord = (ctx: Ctx, id: number) => ctx.db.prepare(GROUP_SELECT + " WHERE g.id = ?").bind(uidOf(ctx), id);

async function getGroup(ctx: Ctx, id: number): Promise<GroupRow> {
  const g = await groupRecord(ctx, id).first<GroupRow>();
  if (!g || (g.is_private && !g.is_member)) throw new ApiError(404, "No such group.");
  return g;
}

async function ownedGroup(ctx: Ctx, id: number): Promise<GroupRow> {
  const g = await getGroup(ctx, id);
  if (g.owner_id !== account(ctx).id) throw new ApiError(403, "Only the group owner can manage access.");
  return g;
}

function groupMode(value: unknown): GroupMode {
  if (value !== "public" && value !== "private" && value !== "invite") {
    throw new ApiError(400, "Choose a group access mode.");
  }
  return value;
}

async function listGroups(ctx: Ctx) {
  const uid = uidOf(ctx);
  const {results} = await ctx.db.prepare(GROUP_SELECT + ` WHERE g.is_private = 0 OR EXISTS
      (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.user_id = ?)
    ORDER BY is_member DESC, members DESC, g.id DESC`).bind(uid, uid).all<GroupRow>();
  return {groups: results.map(g => groupJson(g, uid))};
}

async function createGroup(ctx: Ctx, data: Body) {
  const name = textField(data, "name", 2, 60, "Group name");
  const description = textField(data, "description", 0, 500, "Description");
  const mode = groupMode(data.mode ?? (data.is_private === true ? "invite" : "public"));
  const code = inviteCode(), uid = account(ctx).id;
  const [created] = await ctx.db.batch([
    ctx.db.prepare(`INSERT INTO groups (name, description, owner_id, is_private, invite_code, created, mode, invite_active)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bind(name, description, uid, Number(mode !== "public"), code, now(),
        mode, Number(mode === "invite")),
    ctx.db.prepare("INSERT INTO group_members (group_id, user_id, joined) SELECT id, ?, ? FROM groups WHERE invite_code = ?")
      .bind(uid, now(), code),
  ]);
  return {id: created!.meta.last_row_id};
}

async function groupDetail(ctx: Ctx, id: number) {
  const uid = uidOf(ctx);
  const [group, markets, members, requests] = await ctx.db.batch<MarketRow & GroupRow & {user_id: number; name: string}>([
    groupRecord(ctx, id),
    ctx.db.prepare(MARKET_SELECT + " WHERE m.group_id = ? AND " + VISIBLE +
      " ORDER BY m.status = 'open' DESC, m.created DESC").bind(id, uid),
    ctx.db.prepare(`SELECT u.id AS user_id, u.name FROM group_members gm JOIN users u ON u.id = gm.user_id
      WHERE gm.group_id = ? ORDER BY u.name`).bind(id),
    ctx.db.prepare(`SELECT u.id AS user_id, u.name FROM group_requests r JOIN users u ON u.id = r.user_id
      WHERE r.group_id = ? ORDER BY r.requested`).bind(id),
  ]);
  const g = group!.results[0];
  if (!g) throw new ApiError(404, "No such group.");
  if (g.is_private && !g.is_member) {
    if (!ctx.user || g.mode !== "private") throw new ApiError(404, "No such group.");
    return {restricted: {mode: g.mode, pending: requests!.results.some(r => r.user_id === uid)}};
  }
  const ids = new Set(members!.results.map(r => r.user_id));
  return {
    group: groupJson(g, uid),
    markets: markets!.results.map(marketJson),
    leaderboard: (await ranking(ctx.db)).filter(r => ids.has(r.id)),
    start_balance: START_BALANCE,
    members: g.owner_id === uid ? members!.results : undefined,
    requests: g.owner_id === uid && g.mode === "private" ? requests!.results : undefined,
  };
}

async function joinGroup(ctx: Ctx, id: number) {
  const uid = account(ctx).id, db = ctx.db;
  const g = await groupRecord(ctx, id).first<GroupRow>();
  if (!g || (!g.is_member && g.mode === "invite")) throw new ApiError(404, "No such group.");
  if (g.is_member) return {id};
  if (g.mode === "private") {
    const saved = await db.prepare(`INSERT INTO group_requests (group_id, user_id, requested)
      SELECT id, ?, ? FROM groups WHERE id = ? AND mode = 'private'
      ON CONFLICT(group_id, user_id) DO UPDATE SET requested = group_requests.requested`).bind(uid, now(), id).run();
    if (!saved.meta.changes) throw new ApiError(409, "Group access changed. Try again.");
    return {id, pending: true};
  }
  if (g.mode !== "public") throw new ApiError(404, "No such group.");
  const joined = await db.prepare(`INSERT INTO group_members (group_id, user_id, joined)
    SELECT id, ?, ? FROM groups WHERE id = ? AND access_version = ? AND mode = 'public'
    ON CONFLICT(group_id, user_id) DO UPDATE SET joined = group_members.joined`).bind(uid, now(), id, g.access_version).run();
  if (!joined.meta.changes) throw new ApiError(409, "Group access changed. Try again.");
  return {id};
}

async function settingsGroup(ctx: Ctx, id: number, data: Body) {
  const g = await ownedGroup(ctx, id);
  const mode = groupMode(data.mode);
  const {db} = ctx;
  const [updated] = await db.batch([
    db.prepare(`UPDATE groups SET mode = ?, is_private = ?, access_version = access_version + 1,
      invite_active = CASE WHEN mode = ? THEN invite_active ELSE 0 END WHERE id = ? AND access_version = ?`)
      .bind(mode, Number(mode !== "public"), mode, id, g.access_version),
    db.prepare("DELETE FROM group_requests WHERE group_id = ? AND EXISTS (SELECT 1 FROM groups WHERE id = ? AND mode <> 'private')").bind(id, id),
  ]);
  if (!updated!.meta.changes) throw new ApiError(409, "Group access changed. Try again.");
  return {ok: true};
}

async function setInvite(ctx: Ctx, id: number, data: Body) {
  await ownedGroup(ctx, id);
  if (typeof data.active !== "boolean") throw new ApiError(400, "Bad invitation setting.");
  const changed = await ctx.db.prepare(`UPDATE groups SET invite_code = ?, invite_active = ?, access_version = access_version + 1
    WHERE id = ? AND mode IN ('public', 'invite')`).bind(inviteCode(), Number(data.active), id).run();
  if (!changed.meta.changes) throw new ApiError(409, "Use invite-only or public access to issue an invitation.");
  return {ok: true};
}

async function manageMember(ctx: Ctx, id: number, memberId: number, data: Body) {
  const g = await ownedGroup(ctx, id);
  if (memberId === g.owner_id) throw new ApiError(400, "The owner must remain a member.");
  const db = ctx.db;
  if (data.action === "remove") {
    await db.prepare("DELETE FROM group_members WHERE group_id = ? AND user_id = ?").bind(id, memberId).run();
  } else if (data.action === "approve" || data.action === "reject") {
    await db.batch([
      db.prepare(`INSERT OR IGNORE INTO group_members (group_id, user_id, joined)
        SELECT r.group_id, r.user_id, ? FROM group_requests r JOIN groups g ON g.id = r.group_id
        WHERE r.group_id = ? AND r.user_id = ? AND g.mode = 'private' AND ? = 'approve'`)
        .bind(now(), id, memberId, data.action),
      db.prepare("DELETE FROM group_requests WHERE group_id = ? AND user_id = ?").bind(id, memberId),
    ]);
  } else throw new ApiError(400, "Bad membership action.");
  return {ok: true};
}

async function invitePreview(ctx: Ctx, code: string) {
  const g = await ctx.db.prepare(GROUP_SELECT + " WHERE g.invite_code = ? AND g.invite_active = 1 AND g.mode IN ('public', 'invite')")
    .bind(uidOf(ctx), code).first<GroupRow>();
  if (!g) throw new ApiError(404, "That invite link doesn't work.");
  return {group: {id: g.id, name: g.is_private && !g.is_member ? null : g.name,
    is_private: !!g.is_private, is_member: !!g.is_member}};
}

async function acceptInvite(ctx: Ctx, code: string) {
  const joined = await ctx.db.prepare(`INSERT INTO group_members (group_id, user_id, joined)
    SELECT id, ?, ? FROM groups WHERE invite_code = ? AND invite_active = 1 AND mode IN ('public', 'invite')
    ON CONFLICT(group_id, user_id) DO UPDATE SET joined = group_members.joined RETURNING group_id`)
    .bind(account(ctx).id, now(), code).first<{group_id: number}>();
  if (!joined) throw new ApiError(404, "That invite link doesn't work.");
  return {id: joined.group_id};
}

async function leaveGroup(ctx: Ctx, id: number) {
  const g = await getGroup(ctx, id), user = account(ctx);
  if (g.owner_id === user.id) throw new ApiError(400, "You own this group, so you can't leave it.");
  await ctx.db.prepare("DELETE FROM group_members WHERE group_id = ? AND user_id = ?").bind(id, user.id).run();
  return {ok: true};
}

// Who may call a route: anyone (reading is public), someone signed in with a CMU email,
// or someone who has also picked a display name.
const PUBLIC = 0, SIGNED_IN = 1, ACCOUNT = 2;
// A handler gets the context, then the ids or codes captured from the path, then (for a POST) the body.
// Which of those it takes depends on its route, so the arguments are checked there, not by the compiler.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Handler = (ctx: Ctx, ...args: any[]) => Promise<unknown>;
type Route = [method: "GET" | "POST", path: RegExp, handler: Handler, who: 0 | 1 | 2];
const ROUTES: Route[] = [ // method, path pattern, handler, who
  ["GET", /^\/api\/me$/, me, PUBLIC],
  ["POST", /^\/api\/join$/, join, SIGNED_IN],
  ["GET", /^\/api\/markets$/, listMarkets, PUBLIC],
  ["POST", /^\/api\/markets$/, createMarket, ACCOUNT],
  ["GET", /^\/api\/markets\/(\d+)$/, marketDetail, PUBLIC],
  ["POST", /^\/api\/markets\/(\d+)\/trade$/, trade, ACCOUNT],
  ["POST", /^\/api\/markets\/(\d+)\/resolve$/, resolve, ACCOUNT],
  ["POST", /^\/api\/markets\/(\d+)\/submarkets$/, addSubmarket, ACCOUNT],
  ["POST", /^\/api\/markets\/(\d+)\/comments$/, addComment, ACCOUNT],
  ["POST", /^\/api\/comments\/(\d+)\/delete$/, deleteComment, ACCOUNT],
  ["POST", /^\/api\/markets\/(\d+)\/reputation-vote$/, rateSettlement, ACCOUNT],
  ["POST", /^\/api\/markets\/(\d+)\/settlement-report$/, reportSettlement, ACCOUNT],
  ["POST", /^\/api\/markets\/(\d+)\/reputation-report$/, reportReputation, ACCOUNT],
  ["GET", /^\/api\/portfolio$/, portfolio, ACCOUNT],
  ["GET", /^\/api\/leaderboard$/, leaderboard, PUBLIC],
  ["GET", /^\/api\/admin\/users$/, adminUsers, ACCOUNT],
  ["GET", /^\/api\/admin\/overview$/, adminOverview, ACCOUNT],
  ["POST", /^\/api\/admin\/users\/(\d+)\/role$/, setRole, ACCOUNT],
  ["POST", /^\/api\/admin\/users\/(\d+)\/suspend$/, setSuspended, ACCOUNT],
  ["POST", /^\/api\/admin\/markets\/(\d+)\/edit$/, editMarket, ACCOUNT],
  ["POST", /^\/api\/admin\/markets\/(\d+)\/cancel$/, cancelMarket, ACCOUNT],
  ["POST", /^\/api\/admin\/markets\/(\d+)\/undo-trades$/, undoTrades, ACCOUNT],
  ["POST", /^\/api\/admin\/chat\/(\d+)\/delete$/, deleteChatMessage, ACCOUNT],
  ["GET", /^\/api\/admin\/settlement-reports$/, settlementReports, ACCOUNT],
  ["POST", /^\/api\/admin\/settlement-reports\/(\d+)\/review$/, reviewSettlementReport, ACCOUNT],
  ["GET", /^\/api\/admin\/reputation-reports$/, reputationReports, ACCOUNT],
  ["POST", /^\/api\/admin\/reputation-reports\/(\d+)\/review$/, reviewReputationReport, ACCOUNT],
  ["POST", /^\/api\/admin\/test-email$/, adminTestEmail, ACCOUNT],
  ["POST", /^\/api\/settings$/, saveSettings, ACCOUNT],
  ["POST", /^\/api\/profile$/, saveProfile, ACCOUNT],
  ["GET", /^\/api\/profiles\/(\d+)$/, getProfile, PUBLIC],
  ["GET", /^\/api\/profiles\/(\d+)\/avatar$/, getAvatar, PUBLIC],
  ["POST", /^\/api\/profiles\/(\d+)\/follow$/, setFollow, ACCOUNT],
  ["GET", /^\/api\/people\/(recent)$/, peopleActivity, PUBLIC],
  ["GET", /^\/api\/people\/(following)$/, peopleActivity, ACCOUNT],
  ["GET", /^\/api\/chat\/(general|\d+)$/, chatMessages, ACCOUNT],
  ["POST", /^\/api\/chat\/(general|\d+)$/, sendChatMessage, ACCOUNT],
  ["GET", /^\/api\/groups$/, listGroups, PUBLIC],
  ["POST", /^\/api\/groups$/, createGroup, ACCOUNT],
  ["GET", /^\/api\/groups\/(\d+)$/, groupDetail, PUBLIC],
  ["POST", /^\/api\/groups\/(\d+)\/join$/, joinGroup, ACCOUNT],
  ["POST", /^\/api\/groups\/(\d+)\/leave$/, leaveGroup, ACCOUNT],
  ["POST", /^\/api\/groups\/(\d+)\/settings$/, settingsGroup, ACCOUNT],
  ["POST", /^\/api\/groups\/(\d+)\/invite$/, setInvite, ACCOUNT],
  ["POST", /^\/api\/groups\/(\d+)\/members\/(\d+)$/, manageMember, ACCOUNT],
  ["GET", /^\/api\/invites\/(t[a-f0-9]{48}|[a-z]{16})$/, invitePreview, PUBLIC],
  ["POST", /^\/api\/invites\/(t[a-f0-9]{48}|[a-z]{16})\/join$/, acceptInvite, ACCOUNT],
];

async function handle(request: Request, env: Env, exec: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const later = (work: Promise<unknown>) => exec.waitUntil(work.catch(e => console.error(errorText(e))));
  const ctx: Ctx = {env, later, db: env.DB, domain: (env.ALLOWED_DOMAIN || "cmu.edu").toLowerCase(), email: null, user: null};
  const json = (code: number, obj: unknown) => {
    const headers = {"Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"};
    return new Response(JSON.stringify(obj), {status: code, headers});
  };
  try {
    let route: Route | undefined, match: RegExpMatchArray | null = null;
    for (const r of ROUTES) {
      match = url.pathname.match(r[1]);
      if (r[0] === request.method && match) { route = r; break; }
    }
    if (!route || !match) throw new ApiError(404, "Not found.");

    let data: Body | undefined;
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
      let parsed: unknown;
      try { parsed = JSON.parse(text || "{}"); } catch (e) { throw new ApiError(400, "Bad JSON."); }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new ApiError(400, "Bad JSON.");
      data = parsed as Body;
    }

    try {
      ctx.email = await identify(request, env, ctx.domain);
    } catch (e) { // sign-in check unavailable: reading still works, signed out
      if (route[3] !== PUBLIC) throw e;
    }
    if (route[3] !== PUBLIC && !ctx.email) throw new ApiError(401, `Sign in with your @${ctx.domain} email first.`);
    if (ctx.email) ctx.user = await ctx.db.prepare("SELECT * FROM users WHERE email = ?").bind(ctx.email).first<UserRow>();
    if (ctx.user && isAdmin(env, ctx.user)) { ctx.user.is_admin = 1; ctx.user.role = "admin"; }
    else if (ctx.user) { ctx.user.is_admin = 0; if (ctx.user.role === "admin") ctx.user.role = "user"; }
    if (ctx.user?.suspended && request.method === "POST") throw new ApiError(403, "Your account is suspended, so you can look but not trade, post or create.");
    if (route[3] === ACCOUNT && !ctx.user) throw new ApiError(403, "Pick a display name first.");

    const args = match.slice(1).map(a => /^\d+$/.test(a) ? Number(a) : a); // ids are numbers, invite codes are letters
    if (!args.every(a => typeof a === "string" || Number.isSafeInteger(a))) throw new ApiError(404, "Not found.");
    const result = await route[2](ctx, ...args, data);
    return result instanceof Response ? result : json(200, result);
  } catch (e) {
    if (e instanceof ApiError) return json(e.code, {error: e.message});
    console.error(errorText(e));
    return json(500, {error: "Server error."});
  }
}

// /login is the one path Cloudflare Access guards. By the time a request reaches here the visitor
// has proved their email, so keep their Access token in a cookie and send them back to the page.
async function login(request: Request, env: Env, url: URL): Promise<Response> {
  const next = url.searchParams.get("next") || "";
  const back = /^\/(?!\/)[a-z0-9/]{0,64}$/.test(next) ? next : "/";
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

function logout(env: Env): Response {
  const headers = new Headers({Location: env.DEV_EMAIL ? "/" : "/cdn-cgi/access/logout", "Cache-Control": "no-store"});
  headers.append("Set-Cookie", `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
  return new Response(null, {status: 302, headers});
}

// ---- link previews ------------------------------------------------------------------
// Chat apps don't run the page; they read its <meta> tags. So /m/3, /g/2 and /i/<code> serve the
// normal page with tags describing that market, group or invite, and /og/... serves the picture,
// photographed from a small web page by Cloudflare's hosted browser (card.ts is the fallback).
// Only what a signed-out visitor could see anyway is described: nothing from private groups.

const chance = (p: number): string => (p < 0.01 ? "<1" : p > 0.99 ? ">99" : Math.round(p * 100)) + "%";

async function publicMarket(db: D1Database, id: number): Promise<MarketRow | null> {
  return Number.isSafeInteger(id) ? db.prepare(MARKET_SELECT + " WHERE m.id = ? AND " + VISIBLE).bind(id, -1).first<MarketRow>() : null;
}

/** What a shared link should say about itself. */
interface Preview { title: string; description: string; image?: string; }

async function previewFor(env: Env, path: string): Promise<Preview | null> {
  const m = path.match(/^\/(m|g)\/(\d{1,15})$/), inv = path.match(/^\/i\/(t[a-f0-9]{48}|[a-z]{16})$/);
  if (m && m[1] === "m") {
    const mk = await publicMarket(env.DB, Number(m[2]));
    if (!mk) return null;
    const odds = mk.status === "void" ? "Voided" : mk.status === "resolved" ? `Resolved ${outcomeName(mk, mk.outcome)}` : mk.outcomes_json ? `${options(mk).length} outcomes` : `${chance(priceYes(mk.b, mk.q_yes, mk.q_no))} chance of YES`;
    const when = mk.status !== "open" ? "" : `. ${deadlineText(mk)}`;
    return {title: mk.question, description: `${odds}${when}. ${mk.traders} trader${mk.traders === 1 ? "" : "s"} on Cauldet, the CMU prediction market.`,
            image: `/og/m/${mk.id}.png`};
  }
  if (m) {
    const g = await env.DB.prepare("SELECT name, description FROM groups WHERE id = ? AND is_private = 0")
      .bind(Number(m[2])).first<{name: string; description: string}>();
    return g && {title: `${g.name} on Cauldet`, description: oneLine(g.description) || "A group on Cauldet, the CMU prediction market."};
  }
  if (inv) {
    const g = await env.DB.prepare("SELECT name FROM groups WHERE invite_code = ? AND invite_active = 1 AND is_private = 0").bind(inv[1]).first<{name: string}>();
    return g && {title: `Join ${g.name} on Cauldet`, description: "You're invited to a group on Cauldet, the CMU prediction market."};
  }
  return null;
}

// The single page, with its preview tags filled in for this address.
async function page(request: Request, env: Env, url: URL): Promise<Response> {
  const res = await env.ASSETS.fetch(new Request(new URL("/", url), {headers: request.headers}));
  let pv: Preview | null = null;
  try { pv = await previewFor(env, url.pathname); } catch (e) { console.error(errorText(e)); }
  const image = url.origin + (pv && pv.image || "/og/home.png");
  let rw = new HTMLRewriter().on("head", {element(el) {
    el.append(`<meta property="og:image" content="${esc(image)}"><meta property="og:image:width" content="1200">` +
      `<meta property="og:image:height" content="630"><meta property="og:url" content="${esc(url.origin + url.pathname)}">` +
      `<meta name="twitter:card" content="summary_large_image">`, {html: true});
  }});
  if (pv) {
    const {title, description} = pv;
    const set = (value: string) => ({element(el: Element) { el.setAttribute("content", value); }});
    rw = rw.on("title", {element(el) { el.setInnerContent(`${title} - Cauldet`); }})
      .on('meta[property="og:title"]', set(title))
      .on('meta[property="og:description"]', set(description))
      .on('meta[name="description"]', set(description));
  }
  const transformed = rw.transform(res);
  const response = new Response(transformed.body, transformed);
  if (url.pathname !== "/") response.headers.set("Cache-Control", "no-store");
  if (url.pathname.startsWith("/i/")) {
    response.headers.set("Referrer-Policy", "no-referrer");
    response.headers.set("X-Robots-Tag", "noindex, nofollow");
  }
  return response;
}

// The preview picture as a small web page, in the site's own style. Cloudflare's hosted browser
// photographs it at 1200x630.
function cardHtml(card: Card): string {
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
  const p = card.p ?? 0.5, share = card.outcome ? (card.outcome === "yes" ? 1 : 0) : p;
  return head + `<div class="q${card.question.length > 90 ? " long" : ""}">${esc(card.question)}</div>
<div class="row"><div class="big">${esc(card.outcome ? card.outcome.toUpperCase() : chance(p))}</div>
<div class="label">${card.outcome ? "resolved" : "chance of YES"}</div><div class="when">${esc(card.when ?? "")}</div></div>
<div class="meter"><i style="width:${(share * 100).toFixed(1)}%"></i></div></body></html>`;
}

// What a market's (or the site's) picture should currently show; null if it has no public picture.
/** A picture to draw, and a signature of what it shows (to tell when a kept copy is out of date). */
interface Wanted { card: Card; sig: string; group?: boolean; }

async function cardFor(env: Env, id: number): Promise<Wanted | null> {
  if (id === 0) return {card: {}, sig: "home-2"};
  const mk = await publicMarket(env.DB, id);
  if (!mk) return null;
  const p = priceYes(mk.b, mk.q_yes, mk.q_no);
  const card: Card = mk.status === "void" ? {question: mk.question, when: deadlineText(mk)} : mk.outcomes_json ? {question: mk.question, when: mk.status === "resolved"
    ? `Winner: ${outcomeName(mk, mk.outcome)}` : `${options(mk).length} outcomes. ${deadlineText(mk)}`}
    : {question: mk.question, p, outcome: mk.outcome === "yes" || mk.outcome === "no" ? mk.outcome : null, when: deadlineText(mk)};
  return {card, group: mk.group_id !== null, sig: JSON.stringify([3, card.question, card.outcome || (card.p == null ? null : chance(p)), card.when])};
}

// Photographs the card with the hosted browser and keeps the picture. Throws if the browser
// isn't available (not set up, or over the day's allowance).
async function renderCard(env: Env, id: number, want: Wanted): Promise<ArrayBuffer> {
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
async function prepareCard(env: Env, id: number): Promise<void> {
  const want = await cardFor(env, id);
  if (want) await renderCard(env, id, want);
}

// The card as a page, for the hosted browser to photograph.
async function cardPage(env: Env, path: string): Promise<Response> {
  const m = path.match(/^\/card\/(\d{1,15})$/);
  const want = m && await cardFor(env, Number(m[1]));
  if (!want) return new Response("Not found", {status: 404});
  return new Response(cardHtml(want.card), {headers: {"Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store"}});
}

async function previewImage(env: Env, path: string, exec: ExecutionContext): Promise<Response> {
  const m = path.match(/^\/og\/m\/(\d{1,15})\.png$/);
  if (!m && path !== "/og/home.png") return new Response("Not found", {status: 404});
  const id = m ? Number(m[1]) : 0;
  const want = await cardFor(env, id);
  if (!want) return new Response("Not found", {status: 404});
  // Prices move, so apps may keep a market's picture for five minutes only.
  const send = (png: ArrayBuffer | Uint8Array | Blob, age: number) => new Response(png, {headers: {"Content-Type": "image/png", "Cache-Control": want.group ? "no-store" : `public, max-age=${age}`}});
  const fresh = m ? 300 : 86400;
  const kept = await env.DB.prepare("SELECT sig, png FROM cards WHERE id = ?").bind(id).first<{sig: string; png: ArrayLike<number>}>();
  const quietly = (work: Promise<unknown>) => work.catch(e => console.error("card:", messageOf(e)));
  if (kept) {
    // Out of date? Send the one we have straight away and redraw it for next time.
    if (kept.sig !== want.sig) exec.waitUntil(quietly(renderCard(env, id, want)));
    return send(new Uint8Array(kept.png), kept.sig === want.sig ? fresh : 60);
  }
  try {
    return send(await renderCard(env, id, want), fresh);
  } catch (e) { // no browser right now: fall back to the plain hand-drawn picture, and don't keep it
    console.error("card:", messageOf(e));
    return send(await cardPng(want.card), 60);
  }
}

export default {
  async fetch(request: Request, env: Env, exec: ExecutionContext): Promise<Response> {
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
    if (/^\/((m|g|u|new)\/\d+|i\/(t[a-f0-9]{48}|[a-z]{16})|groups(\/new)?|people(\/following)?|leaderboard|portfolio|new|admin|settings|join|faq)?$/.test(url.pathname)) {
      return page(request, env, url);
    }
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
