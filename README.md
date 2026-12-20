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
- **Markets.** Anyone signed in can create a yes/no question with resolution
  criteria and a closing date.
- **Trading.** Prices start at 50% and move as people buy and sell. An
  automated market maker (LMSR) is always the other side of the trade, so a
  market works with two people in it.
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

## Multiple outcomes

A multi-outcome market offers 3–12 named, mutually exclusive outcomes in a
single LMSR. Buying or selling an outcome changes every marginal price.
A price floor of 1% applies to each outcome, and amounts past that limit
stay with the trader. The winning outcome pays one credit per share.
Published choices and their IDs are immutable. Binary markets keep their
original storage and price bounds. A resting order book
is outside the current LMSR rules. An administrator can void an invalid
market with a reason. Each remaining share pays one credit divided by the
number of outcomes, regardless of outcome, in the same guarded settlement
batch. This is an equal payout, not a reversal of earlier trades.

Market actions include a CSV download of the public order book. Cauldet uses
an automated market maker, so there are no resting orders and the CSV contains
the column headers only. The response supplies the snapshot time in
`X-Snapshot-Timestamp`. User-supplied text and participant data never enter the
CSV. The same visibility checks apply to downloads and market details.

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
realizes the payout minus the remaining cost. There are no fees or reserved
credits. Returns are relative to the starting credit grant. A discrepancy from
the reconstructed trading ledger is shown as other credits.

The Worker processes newly recorded executions into a per-account cost-basis
checkpoint when the portfolio is loaded. The first load replays existing
trades. A portfolio visit records the latest observed snapshot for that UTC day.
Charts show recorded dates only and keep gaps where nobody visited. Historical
holdings allocation and pre-rollout marks are unavailable. The history table
shows the 50 most recent trades and settlements.

## Upgrade an existing deployment

Back up the D1 database and confirm the database binding points to your
installation. On a database already using migrations 001–003, apply each
migration from 004 through 008 once in numeric order before deploying the
Worker. Repeat the checks against a staging copy before targeting production.

```sh
for migration in migrations/00{4,5,6,7,8}-*.sql; do
  npx wrangler d1 execute polycmu --remote --file="$migration" || exit 1
done
npm run deploy
```

For a new database, run `npm run db:remote` instead of applying historical
migrations. For existing local data, use `--local` in the migration commands.
The initial portfolio read replays only that account's executions. Check
passphrase hashing against your Workers CPU budget on staging. Public group
previews served before an access change may still be cached by third parties.
