# Cauldet

A small prediction market for a campus, played with in-game credits. People ask
yes/no questions about campus life, trade on the answer, and the leaderboard
shows who called it.

Credits are points only. They have no cash value and cannot be bought, sold or
cashed out. This is a student project and is not affiliated with or endorsed by
Carnegie Mellon University.

![The Cauldet sign-in screen](docs/sign-in.png)

## What it does

- **Anyone can look.** Markets, prices and the leaderboard are public, so a
  shared link opens for anyone.
- **Sign-in with a university email to play.** Cloudflare Access guards the
  `/login` page and makes each person prove they own a university email. The
  app has no passwords: the verified email is the account, and a new person
  only picks a display name.
- **Markets.** Anyone signed in can create a yes/no or multi-outcome question
  with resolution criteria and a closing date.
- **Trading.** Market trades use an automated market maker (LMSR), so trading
  can start with an empty order book. Limit orders can match with other
  traders at their chosen prices.
- **Groups.** Anyone can start a group and share its invite link. A group has
  its own markets and its own leaderboard. A private group's markets are
  visible to its members only.
- **Resolution.** The admin resolves each market; every winning share pays one
  credit. The first person to join is the admin. A group's owner can also
  resolve that group's markets.
- **Email notifications.** A new market emails the people it's for (everyone,
  or a group's members); a resolution emails everyone who held shares, with
  what they were paid. Every email has an unsubscribe link, and Settings has
  an on/off switch.
- **Sharing.** Each market has a Share button and its own address (`/m/3`).
  Chat apps show the question and current chance, with a picture that
  Cloudflare's hosted browser (Browser Run) photographs from a small page.
- **People page.** The admin can see every account with its email. Nobody
  else sees anyone's email.
- **Portfolio and leaderboard.** Everyone starts with 1,000 credits and is
  ranked by cash plus open positions at current prices.

## How it is built

| Part | File |
| --- | --- |
| API and market maker (Cloudflare Worker) | `src/worker.ts` |
| The page: markup and styles | `public/index.html` |
| The page's script | `web/app.ts` |
| Fallback link-preview picture, drawn without an image library | `src/card.ts` |
| Database schema (Cloudflare D1, SQLite) | `schema.sql` |
| Changes for a database made by an older version | `migrations/` |
| Deploy config | `wrangler.toml` |
| Public logo for the sign-in screen | `logo/` |

It is all TypeScript, with no framework. Wrangler runs the Worker's TypeScript directly; the page's
script is bundled into `public/app.js` by esbuild, which Wrangler does for you before `dev` and
`deploy`. The only tools are Wrangler, esbuild and the TypeScript compiler (for checking types).

Every write that moves credits runs as one D1 batch, so it applies fully or not
at all. Each batch first checks that the market has not changed since it was
read, and the tables refuse negative balances and positions, so two trades
landing at once cannot overspend.

## Run it locally

```bash
npm install
cp .dev.vars.example .dev.vars
npm run db:local
npm run dev
```

Then `npm test` runs the whole thing end to end on a throwaway database, and
`npm run typecheck` checks the types.

`.dev.vars` sets `DEV_EMAIL`, which stands in for the Cloudflare Access sign-in
on your machine. To act as someone else in a test, send an `X-Dev-Email`
header (`anon` for a signed-out visitor). Never set `DEV_EMAIL` on a deployed Worker.

## Deploy your own

1. Create a D1 database with `npx wrangler d1 create <name>` and put its id and
   name in `wrangler.toml` (and in the `db:` scripts in `package.json`).
2. Set `routes` in `wrangler.toml` to your own hostname, and remove the
   redirect for the old hostname at the bottom of `src/worker.ts`.
3. Run `npm run db:remote`, then `npm run deploy`.
4. In Cloudflare Zero Trust, create a self-hosted Access application for that
   hostname with the path `login` (only that page is gated) and a policy that allows the email endings you want, and turn on
   the One-time PIN login method.
5. Copy the team domain and the application's AUD tag into
   `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` in `wrangler.toml`, set
   `ALLOWED_DOMAIN`, and deploy again.

6. Optional, for email: verify a sending domain at [Resend](https://resend.com),
   set `MAIL_FROM` and `SITE_URL` in `wrangler.toml`, and store the API key
   with `npx wrangler secret put RESEND_API_KEY`. Without the key no email is
   sent. The People page has a button that sends the admin a test email.

Until `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` are set, nobody can sign in, so
the site is read-only. The values in this repository belong to the original deployment; they
are identifiers, not secrets, but they will not work for yours.

## Contributing

Pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) covers running it
locally, the test (`npm test`), and what makes a change easy to merge. Report
security problems privately, as [SECURITY.md](SECURITY.md) describes.

## Licence

MIT. See [LICENSE](LICENSE).

## Trading privacy

Each execution records its own visibility. The account preference supplies the
default for new trades and hides the account from leaderboards while enabled.
An explicit trade override takes precedence, and previous executions keep their
recorded visibility. The public feed shows the trade size, time and outcome,
so observers may correlate public activity with other information. Cauldet
retains internal ownership and the trader's private access to their positions.

In Settings, users can add or remove a profile photo, bio, class year, and
major. The leaderboard and the People feed link to public profiles. Anonymous
mode hides the profile, photo, social connections, and activity in People.

## People

Open a profile to follow or unfollow someone and see their followers and
following lists. People shows recent market creations and attributed trades
you have permission to see. The **Following** tab filters the feed to the
people you follow. Anonymous trades are excluded. Accounts in anonymous mode
are hidden from other people's connection lists until they make their
profiles public again.

## Multiple outcomes

A multi-outcome market offers 3–12 named, mutually exclusive outcomes in a
single LMSR. A trade with the market maker changes every marginal price.
A price floor of 1% applies to each outcome, and amounts past that limit
stay with the trader. The winning outcome pays one credit per share.
Published choices and their IDs are immutable. Binary markets keep their
original storage and price bounds. Each outcome has its own bids and asks.
An administrator can void an invalid
market with a reason. Each remaining share pays one credit divided by the
number of outcomes, regardless of outcome, in the same guarded settlement
batch. This is an equal payout, not a reversal of earlier trades.

## Order book and limit orders

Use **Limit** on a market to enter a quantity and a maximum buy price or
minimum sell price per share. Compatible orders for the same outcome match
at the resting order's price. The best price fills first, with earlier orders
first at the same price. Orders can fill partially. The market maker can fill
a remaining order when the entire remaining quantity fits within its limit
and the market's price bounds. **Market** trades use the automated market maker.

Find unfilled shares under **Portfolio → Pending orders**. Buy orders reserve
credits for the remaining quantity at the limit price. Sell orders reserve the
remaining shares. Cancelling or reaching market close releases the reservation.
Payouts and portfolio valuation continue to include reserved assets.

The market page groups bids and asks by outcome and price. The **Export order
book as CSV** action includes every available level across all outcomes.
Market visibility rules apply to the table and download. Public levels display
aggregate quantities, which can still be correlated with changes in trading
activity. Executions use the anonymity preference saved on each order.

## Group access

Owners choose public membership, private membership by approval, invite-only
membership, or membership by shared passphrase. Restricted groups are absent
from discovery. Known approval and passphrase links reveal only the join
method to signed-in nonmembers. Owners can rotate or revoke a group invitation
and remove members. Changing modes disables existing links and removes a stored
passphrase when switching away from that mode. Legacy private groups keep
their membership and existing invitation link and become invite-only.

Use a strong shared passphrase of at least 16 characters. Workers stores
a salted PBKDF2 verifier and limits each account to five attempts per group
per 15-minute window. Group links are bearer credentials. Restricted market
details, activity, link previews and exports are members-only. Public rankings
exclude the value and cash effects of restricted markets. A former member
keeps access to their own financial information with restricted market and
outcome labels removed.

## Portfolio analytics

Portfolio value is available credits plus holdings marked at current LMSR
prices. Average acquisition cost is maintained separately for each outcome.
Sales realize proceeds minus the average cost of the shares sold. Settlement
realizes the payout minus the remaining cost. There are no fees. Total portfolio value includes credits reserved for pending buy orders. Returns are relative to the starting credit grant. A discrepancy from
the reconstructed trading ledger is shown as other credits.

The Worker processes newly recorded executions into a per-account cost-basis
checkpoint when the portfolio is loaded. The first load replays existing
trades. A portfolio visit records the latest observed snapshot for that UTC day.
Charts show recorded dates only and keep gaps where nobody visited. Historical
holdings allocation and pre-rollout marks are unavailable. The history table
shows the 50 most recent trades and settlements.

## Settlement reputation

After a public market is resolved or voided, traders who executed a trade in
that market can cast one vote on whether the settlement was accurate. Market
creators cannot vote on their own markets. Each profile starts with 10
reputation points. Accurate votes add one point and inaccurate votes subtract one.

Creators can report suspected coordinated downvoting from their profile.
Reports are private to the creator and site admin. An admin can review reports
in Account administration. Filing or reviewing a report does not change votes.

## Chat

People includes a general chat for signed-in accounts and rooms for the groups
the current account has joined. Leaving a group removes chat access immediately.
The panel shows the latest 50 messages and checks for new ones while open.
Messages from accounts in anonymous mode appear under “Anonymous.”

## Upgrade an existing deployment

Back up the D1 database and confirm the database binding points to your
installation. On a database already using migrations 001–003, apply each
migration from 004 through 014 once in numeric order before deploying the
Worker. Repeat the checks against a staging copy before targeting production.

```sh
for migration in migrations/00[4-9]-*.sql migrations/01[01234]-*.sql; do
  npx wrangler d1 execute polycmu --remote --file="$migration" || exit 1
done
npm run deploy
```

For a new database, run `npm run db:remote` instead of applying historical
migrations. For existing local data, use `--local` in the migration commands.
The initial portfolio read replays only that account's executions. Check
passphrase hashing against your Workers CPU budget on staging. Public group
previews served before an access change may still be cached by third parties.
