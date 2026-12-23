# Contributing to Cauldet

Thanks for wanting to help. Cauldet is a small student project, and it is kept
deliberately simple: one Worker file and one page script, both TypeScript, with
no framework. Contributions that keep it that way are the easiest to
accept.

## Run it on your machine

You need Node 22.18 or newer (it runs the TypeScript test directly). You do not need a Cloudflare account.

```bash
npm install
cp .dev.vars.example .dev.vars
npm run db:local
npm run dev
```

Open http://localhost:8787. You are signed in as the address in `.dev.vars`.
The first account to pick a display name is an admin; `ADMIN_ANDREW_IDS` lists further Andrew IDs that can administer Cauldet.
To act as someone
else, send an `X-Dev-Email` header (`anon` for a signed-out visitor):

```bash
curl -H 'X-Dev-Email: sara@andrew.cmu.edu' http://localhost:8787/api/me
```

Email and the browser-rendered preview pictures stay off locally unless you set
them up; everything else works.

## Before you open a pull request

```bash
npm run typecheck
npm test
```

`typecheck` runs the TypeScript compiler over the Worker (`src/`), the page's
script (`web/`) and the test. `test` starts the Worker on a throwaway local database and drives the real API:
accounts, trading, the price limits, groups, resolution. Both run on every pull request. If you change behaviour, add or update a check
in `test/smoke.ts`.

## What makes a pull request easy to merge

- **One change per pull request**, with a description of what it does and why.
- **Talk first for anything big.** Open an issue before a new feature, a new
  dependency, or a change to the game's rules (starting balance, market maker,
  price limits, who can resolve).
- **No new dependencies or build steps** without that conversation.
- **Database changes** need both an update to `schema.sql` (for new installs)
  and a numbered file in `migrations/` (for existing ones).
- **Don't change the deployment settings** in `wrangler.toml` (routes, database
  id, Access values, sender address). They belong to the live site.
- **Match the code around you**: small functions, comments that say why, no
  `innerHTML` in the page, and no `any` unless a comment says why.

## Rules that are not up for change

- Credits are in-game points only. Nothing that lets credits be bought, sold,
  cashed out or tied to money will be merged.
- Writes that move credits must stay atomic. Read how `trade()` and `resolve()`
  use `db.batch()` and the `guard` table before touching them.
- People's emails are shown only to themselves and the admin.

## How changes reach the live site

Merging does not deploy. The maintainer deploys by hand after a merge, so a
merged change may take a little while to appear at cauldet.adam.cm.

## Reporting problems

- **Bugs and ideas:** open an issue.
- **Security problems** (a way to act as someone else, mint credits, or see
  private data): do not open a public issue. See [SECURITY.md](SECURITY.md).

By contributing you agree that your work is released under the
[MIT licence](LICENSE).
