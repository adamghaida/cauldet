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
- **Trading.** Trades execute against an automated market maker (LMSR).
  Buys and sells execute immediately at the available market price.
- **Groups.** Anyone can start a group and share its invite link. A group has
  its own markets and its own leaderboard. A private group's markets are
  visible to its members only.
- **Resolution.** The admin resolves each market; every winning share pays one
  credit. A group's owner can also resolve that group's markets. Traders can
  report inaccurate settlements and request an email notification to the site admin.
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

## Market discussion and sub-markets

Markets include a discussion. Comments from accounts in anonymous mode are
shown as anonymous. Authors, the site admin, and authorized group owners can
moderate comments.

A creator can add Yes/No sub-markets to an open Yes/No market. Resolving the
parent as No settles its open sub-markets as No. Older linked-answer markets
keep their existing child positions and settle the winning answer Yes and
the other open answers No.

## Multiple outcomes

A multi-outcome market offers 3–12 named, mutually exclusive outcomes in a
single LMSR. A trade with the market maker changes every marginal price.
A price floor of 1% applies to each outcome, and amounts past that limit
stay with the trader. The winning outcome pays one credit per share.
Published choices and their IDs are immutable. Binary markets keep their
original storage and price bounds. Past voids and their payouts remain in
the transaction history.

## Group access

Owners choose public membership, private membership by approval, or
invite-only membership. Restricted groups are absent from discovery. Known
approval links show the request option to signed-in nonmembers. Owners can
rotate or revoke invitations and remove members. Former passphrase groups
now use approval, and their existing members keep access.

Group links are bearer credentials. Restricted market details, activity, and
link previews are members-only. Public rankings exclude the value and cash
effects of restricted markets. A former member keeps access to their own
financial information with restricted market and outcome labels removed.

## Portfolio analytics

Portfolio value is available credits plus holdings marked at current LMSR
prices. Average acquisition cost is maintained separately for each outcome.
Sales realize proceeds minus the average cost of the shares sold. Settlement
realizes the payout minus the remaining cost. There are no fees. Returns are relative to the starting credit grant. A discrepancy from
the reconstructed trading ledger is shown as other credits.

The Worker processes newly recorded executions into a per-account cost-basis
checkpoint when the portfolio is loaded. The first load replays existing
trades. A portfolio visit records the latest observed snapshot for that UTC day.
Charts show recorded dates only and keep gaps where nobody visited. Historical
holdings allocation and pre-rollout marks are unavailable. The history table
shows the 50 most recent trades and settlements.

## Settlement reputation

After settlement, traders who executed a trade in that market can vote once
on whether it followed the published criteria. Market creators cannot vote
on their own markets. Each profile starts with 10 reputation points. Accurate
votes on public markets add one point and inaccurate votes subtract one.

A trader who votes **Inaccurate** can send an explanation to the private
**Settlement reports** queue in Account administration. The optional email
checkbox notifies configured admins when email is enabled. Emails contain a
link to the queue. The report remains in the queue if the notification fails.
An admin can mark a report reviewed, and the trader sees the result.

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
migration from 004 through 017 once in numeric order before deploying the
Worker. The overlapping numbers 004–006 belong to distinct files from each
branch. Apply each unapplied filename once. Databases already on upstream main
already have `004-comments.sql`, `005-limit-buys.sql` and `006-answers.sql`.
Databases already on the PR branch need those three upstream files. Repeat
the checks against a staging copy before targeting production.

```sh
# Use this complete list only for a database that has applied 001–003.
for migration in migrations/00[4-9]-*.sql migrations/01[0-7]-*.sql; do
  npx wrangler d1 execute polycmu --remote --file="$migration" || exit 1
done
npm run deploy
```

For a new database, run `npm run db:remote` instead of applying historical
migrations. For existing local data, use `--local` in the migration commands.
The first account to pick a display name is an admin. Admins can make other people moderators or admins from the Admin page, which also has the tools to suspend accounts, fix or cancel markets, undo a person's trades, and delete comments and chat messages; every action there is logged. To add more, set `ADMIN_ANDREW_IDS` to a comma-separated list of Andrew IDs.
Only those signed-in accounts can access the administration tools. The initial
portfolio read replays only that account's executions. Public group previews
served before an access change may still be cached by third parties.
