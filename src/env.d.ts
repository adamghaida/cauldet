// What the Worker is given by wrangler.toml, its secrets and (locally) .dev.vars.
// The runtime's own types (Request, D1Database, ...) are generated: `npm run types`.
interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  /** Cloudflare's hosted browser, for drawing link-preview pictures. */
  BROWSER?: BrowserRun;
  ALLOWED_DOMAIN?: string;
  /** Comma-separated Andrew IDs allowed to administer Cauldet. */
  ADMIN_ANDREW_IDS?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  MAIL_FROM?: string;
  SITE_URL?: string;
  /** Secret. Without it no email is sent. */
  RESEND_API_KEY?: string;
  /** Tests point this at a stand-in mail server. */
  RESEND_API_URL?: string;
  /** Local development only: switches the sign-in check off. Never set on the deployed Worker. */
  DEV_EMAIL?: string;
}
