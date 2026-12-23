# Platform redesign verification

The top row in each comparison is the original commit, `454e3bb`. The bottom
row is the redesigned app. Columns show market discovery, market detail,
portfolio, groups and settings. Both local versions were seeded with the same
test markets, users and trades. The production site was inspected separately
as a signed-out visitor.

| Viewport | Comparison |
| --- | --- |
| 375 px | [Mobile](compare-375.jpg) |
| 768 px | [Tablet](compare-768.jpg) |
| 1024 px | [Compact desktop](compare-1024.jpg) |
| 1440 px | [Desktop](compare-1440.jpg) |

[Mobile interactions](market-and-group-flows.jpg) shows multi-outcome creation,
the trade panel, the CSV menu and invitation management. The [portfolio history view](portfolio-history.jpg) uses two recorded test observations with one timestamp shifted in the disposable database to exercise range selection.

## Checks

- Baseline `npm run typecheck`, `npm run build` and `npm test` succeeded with
  46 smoke checks. Running Wrangler inside a sandbox that denied listening on
  localhost initially failed. The same checks ran successfully with local
  listening enabled.
- The final `npm test` passed all 103 checks. The suite runs Worker + D1 on a disposable database. Coverage includes
  sign-in via the local identity provider, binary and multi-outcome trades,
  bounded fills, concurrent trades and settlement, neutral void payouts,
  privacy overrides, CSV access, all group modes, rate limits, and
  deterministic weighted-average portfolio accounting.
- Final typecheck, build, deployment dry run and `git diff --check` passed.
- A SQLite migration check applied numbered files 004–008 to the baseline
  schema with seeded balances, binary positions, trades, and public and
  restricted groups. It verified integrity, preserved rows and invitation
  access, and compared the resulting table columns to a fresh schema.
- Playwright with Chromium verified five main pages at all four viewport
  widths, keyboard focus, reduced motion, rapid filter selection under 4× CPU
  throttling, market creation and reordering, private buys, public sells, CSV
  downloads, range and allocation controls, invitation rotation, and visitor,
  empty and error states.

Hosted Access, Resend, Cloudflare Browser Run and physical mobile devices were
outside the local checks. The project has no separate lint or format command.
