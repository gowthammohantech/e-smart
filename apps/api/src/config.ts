import { z } from 'zod';
import { LEGACY_ENVIRONMENT, defaultGspTarget, gspApplication, resolveGspEnvironment, resolveGspGateway, type GspTarget } from './providers/gsp/provider-name';

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');

/**
 * Every setting the server reads, validated once at boot. Providers default
 * to in-process simulators, so `npm run dev` works with nothing but Postgres;
 * production must switch each one to a real adapter, and refuses to start
 * until it has (see `productionProblems`).
 */
const Env = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().default(4000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /**
   * The role API requests run as. Row-level security applies to it, so it should be `esmart_app`
   * (docs/database/rls.md). Until it is switched over, a superuser here still works, unenforced.
   */
  DATABASE_URL: z.string().default('postgres://esmart:esmart@localhost:5432/esmart'),
  /**
   * The BYPASSRLS role (`esmart_system`) for work that spans companies: jobs, webhooks, the platform
   * console, sign-in, share links, backups. Unset: DATABASE_URL.
   */
  SYSTEM_DATABASE_URL: z.string().optional(),
  /** Refuse to start when DATABASE_URL's role skips row-level security (superuser or BYPASSRLS). */
  RLS_ENFORCE: bool.default(false),
  /** Where the API is reachable from outside; used in share links and upload URLs. */
  PUBLIC_BASE_URL: z.string().default('http://localhost:4000'),
  /** The web app, for links people open: password resets and invitations. */
  APP_URL: z.string().default('http://localhost:8081'),
  /** Comma-separated origins allowed by CORS. `*` in development. */
  CORS_ORIGINS: z.string().default('*'),

  JWT_SECRET: z.string().min(32).default('dev-only-secret-change-me-dev-only-secret'),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().default(900),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().default(30),
  /** 32-byte key, base64, for AES-256-GCM on stored portal credentials. */
  CREDENTIALS_KEY: z.string().default(Buffer.alloc(32, 7).toString('base64')),
  /** Accept `123456` as the OTP, as the prototype does. Never in production. */
  DEMO_OTP: bool.default(false),
  /**
   * Start in production even while providers are still simulators, log-only or
   * unconfigured: those problems are logged as warnings instead. The secrets
   * and DEMO_OTP checks still refuse to start. A stopgap until every provider
   * is set up; remove it from the environment once they are.
   */
  ALLOW_UNCONFIGURED_PROVIDERS: bool.default(false),
  /**
   * Comma-separated phone numbers that always get the code `123456` and are never sent an SMS or
   * WhatsApp, whatever DEMO_OTP says. For test accounts on a live deployment. Compared by last 10 digits.
   */
  TEST_OTP_PHONES: z
    .string()
    .default('')
    .transform((v) => v.split(',').map((p) => p.replace(/\D/g, '').slice(-10)).filter(Boolean)),
  /**
   * Requests per minute per signed-in user (per IP before sign-in). Opening one screen sends about 20,
   * and a person may have the web app open in two or three tabs, so 300 was hit in normal use.
   */
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().default(1200),
  /**
   * Where background jobs run. `inline`: in the API process (one service is enough). `only`: this
   * process runs jobs and serves no HTTP (the Railway `worker` service). `off`: HTTP only, jobs are
   * left to a worker.
   */
  WORKER: z.enum(['inline', 'only', 'off']).default('inline'),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),
  /**
   * The daily purge of closed accounts past their 8 years only logs what it would erase while this is
   * true. Set it to false once a dry run on staging looked right.
   */
  PURGE_DRY_RUN: bool.default(true),
  /** A nightly pg_dump into object storage (src/jobs/dbBackup.ts). Needs pg_dump in the image. */
  DB_BACKUP_ENABLED: bool.default(false),
  /**
   * What the platform console's Third-Party Call Logs page keeps of each third-party call (src/lib/outbound.ts).
   * `failures`: every call's metadata, and the request and answer in full for failures and sandbox calls.
   * `all`: the bodies of successful production calls too. `off`: nothing is recorded.
   */
  OUTBOUND_LOG: z.enum(['failures', 'all', 'off']).default('failures'),
  /** Days a recorded third-party call is kept. */
  OUTBOUND_LOG_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  /**
   * Invoices a business on the Free plan may issue per calendar month. Raise it while people are testing,
   * lower it in production. Paid plans stay unlimited.
   */
  FREE_PLAN_INVOICE_LIMIT: z.coerce.number().int().min(0).default(20),
  /**
   * The legacy Elixir Books (v2) MySQL server, `mysql://user:password@host:3306`, which the Smart Migrator's
   * "Elixir Books" source reads from (src/modules/migration). Read-only: nothing is ever written to it. Unset:
   * that source answers "not set up" and nothing else changes. Add `?sslVerify=false` only if the server's
   * certificate can't be checked from here.
   */
  LEGACY_BOOKS_DATABASE_URL: z.string().url().optional(),
  /** Sign-in, sign-up, OTP and password-reset calls per IP per minute, on top of the per-account limits. */
  AUTH_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().default(10),
  /**
   * Proxies in front of the API whose X-Forwarded-For entries are believed. Railway has one edge proxy.
   * Trusting more lets a client choose its own IP, and with it a fresh rate-limit bucket.
   */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(1),
  /**
   * The oldest app version (`1.0.5`) the API still serves. Older native builds get 426
   * APP_UPDATE_REQUIRED. Unset: every version is served.
   */
  MIN_APP_VERSION: z
    .string()
    .regex(/^\d+(\.\d+)*$/)
    .optional(),

  /**
   * The Swagger UI at /docs, behind HTTP Basic with this username and password. Unset: /docs is open in
   * development and test, and off (404) in production.
   */
  DOCS_USERNAME: z.string().min(1).optional(),
  DOCS_PASSWORD: z.string().min(12).optional(),

  SMS_PROVIDER: z.enum(['log', 'msg91', 'pay4sms']).default('log'),
  MSG91_AUTH_KEY: z.string().optional(),
  MSG91_TEMPLATE_ID: z.string().optional(),
  /** The only Pay4SMS secret; sender, template and URL are fixed in providers/pay4sms.ts. */
  PAY4SMS_TOKEN: z.string().optional(),
  EMAIL_PROVIDER: z.enum(['log', 'resend', 'ses', 'acs', 'smtp']).default('log'),
  /**
   * SMTP (e.g. Office 365: smtp.office365.com, 587, SMTP_SECURE=false, which upgrades with STARTTLS).
   * Use SMTP_SECURE=true with port 465. EMAIL_FROM must be the authenticated mailbox (or one it may send as).
   */
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_SECURE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  /** Resend: an API key from resend.com/api-keys. EMAIL_FROM must be on a domain verified there. */
  RESEND_API_KEY: z.string().optional(),
  /** Azure Communication Services: `endpoint=https://…;accesskey=…`. */
  ACS_CONNECTION_STRING: z.string().optional(),
  EMAIL_FROM: z.string().default('Elixir Books <no-reply@elixirbooks.example>'),
  /** Optional: where replies to our emails go (works with Resend and Azure). */
  EMAIL_REPLY_TO: z.string().email().optional(),
  WHATSAPP_PROVIDER: z.enum(['log', 'meta']).default('log'),
  WHATSAPP_TOKEN: z.string().optional(),
  WHATSAPP_PHONE_NUMBER_ID: z.string().optional(),
  WHATSAPP_WEBHOOK_SECRET: z.string().default('dev-whatsapp-secret'),
  PUSH_PROVIDER: z.enum(['log', 'expo']).default('log'),

  STORAGE_PROVIDER: z.enum(['memory', 's3', 'azure']).default('memory'),
  /** Needs the account key: SAS upload and download links are signed with it. */
  AZURE_STORAGE_CONNECTION_STRING: z.string().optional(),
  AZURE_STORAGE_CONTAINER: z.string().default('esmart'),
  S3_BUCKET: z.string().default('esmart'),
  S3_REGION: z.string().default('ap-south-1'),
  S3_ENDPOINT: z.string().optional(),
  S3_FORCE_PATH_STYLE: bool.default(false),

  PDF_PROVIDER: z.enum(['stub', 'chromium']).default('stub'),
  CHROMIUM_PATH: z.string().optional(),

  COMPLIANCE_PROVIDER: z.enum(['simulator', 'gsp']).default('simulator'),
  /**
   * GST returns: the taxpayer's portal session, GSTR-2B, saving and filing GSTR-1 and 3B. `gsp` uses the
   * GSP's taxpayer API (needs it enabled on the GSP account); `disabled` keeps the app to preparing returns,
   * and is what production gets when this is unset.
   */
  RETURNS_PROVIDER: z.enum(['simulator', 'gsp', 'disabled']).default('simulator'),
  /** Filing (not saving) GSTR-1 and 3B through the GSP. Off until a CA signs off the returns and the sandbox run passes. */
  GST_FILING_ENABLED: bool.default(false),
  /** Legacy name for `TAXATION_GSP_BASE_URL`; the latter wins when both are set. */
  GSP_BASE_URL: z.string().optional(),

  // GSP gateway (Adaequare / Whitebooks) for e-invoice, e-way bill and GSTIN
  // lookup. Names match the Elixir Books platform's taxation service, so the
  // same values drop in. Read when COMPLIANCE_PROVIDER or GSTIN_PROVIDER is `gsp`.
  //
  // A filing goes to a TARGET: a gateway plus an environment (sandbox or production). These two settings name the
  // deployment's default target; a platform operator can choose another for one company in the admin portal.
  /** The default GSP account: `ADAEQUARE_GSP` or `WHITE_BOOKS_GSP`. Picks the gateway client too. */
  TAXATION_GSP_PROVIDER_CODE: z.string().min(1).default('ADAEQUARE_GSP'),
  /** `adaequare` or `whitebooks`. Blank (normal) reads the code above. */
  TAXATION_TAXPAYER_PROVIDER: z.string().default(''),
  /**
   * The default target's environment: `sandbox` or `production`. Blank takes the gateway's usual one: Whitebooks
   * sandbox, Adaequare production (what their un-suffixed settings below have always meant).
   */
  TAXATION_GSP_ENVIRONMENT: z.string().trim().toLowerCase().default(''),
  /**
   * Which target answers a GSTIN search that belongs to no company (signup, the party form), as `gateway:environment`,
   * e.g. `adaequare:production`. Blank uses the default target. A sandbox register knows only a few test taxpayers, so a
   * deployment that defaults to a sandbox but has a live gateway set up should point searches at the live one.
   */
  TAXATION_GSTIN_LOOKUP_TARGET: z.string().trim().toLowerCase().default(''),
  /** Legacy: the base URL of a gateway's usual environment (Adaequare production, Whitebooks sandbox). Prefer the per-target URLs below. */
  TAXATION_GSP_BASE_URL: z.string().optional(),
  /** Whitebooks only: the GSP account email, sent as `?email=`. */
  TAXATION_GSP_ACCOUNT_EMAIL: z.string().default(''),
  /** Whitebooks only: the public IP this server files from, as registered with the GSP. */
  TAXATION_GSP_IP_ADDRESS: z.string().default(''),
  /** `false` skips the GSP token exchange, for stand-in gateways that mint nothing. Refused by the production check. */
  TAXATION_GSP_AUTH_REQUIRED: bool.default(true),
  /** Sandbox only: file every e-invoice against this buyer, looked up from NIC's register. Whitebooks sandbox only. */
  TAXATION_SANDBOX_BUYER_GSTIN: z.string().trim().toUpperCase().default(''),
  /** Sandbox only: file every business as this taxpayer. Whitebooks sandbox only; blank means 29AAGCB1286Q000, the one GSTIN its sandbox accepts. */
  TAXATION_SANDBOX_GSTIN: z.string().trim().toUpperCase().default(''),
  /**
   * Adaequare sandbox only: its test taxpayer. Every business is filed as this GSTIN (blank means 27AMBPG7773M016,
   * one of Adaequare's published test taxpayers). The portal login is never configured here: it is the one the
   * business typed on its integrations screen, like everywhere else.
   */
  TAXATION_ADAEQUARE_SANDBOX_GSTIN: z.string().trim().toUpperCase().default(''),
  /**
   * Adaequare sandbox only: its e-way bill API has a test taxpayer of its own (blank GSTIN means 05AAACG2115R1ZN, from
   * its e-way bill sandbox collection), used for bills raised without an IRN, Part B and extension.
   */
  TAXATION_ADAEQUARE_SANDBOX_EWB_GSTIN: z.string().trim().toUpperCase().default(''),
  /** Adaequare's only pair, and Whitebooks' GST taxpayer lookup pair. */
  TAXATION_GSP_APP_ID: z.string().trim().default(''),
  TAXATION_GSP_APP_SECRET: z.string().trim().default(''),
  /** Whitebooks: the e-invoice API pair (IRN generate/cancel, e-way bill by IRN). */
  TAXATION_GSP_EINVOICE_APP_ID: z.string().trim().default(''),
  TAXATION_GSP_EINVOICE_APP_SECRET: z.string().trim().default(''),
  /** Whitebooks: the standalone e-way bill API pair. */
  TAXATION_GSP_EWAYBILL_APP_ID: z.string().trim().default(''),
  TAXATION_GSP_EWAYBILL_APP_SECRET: z.string().trim().default(''),

  // Per-target settings. Fill in every target you may use, side by side: choosing a target for a company is then
  // an admin-portal change, with nothing to redeploy. A target left blank is listed in the portal but cannot be chosen.
  TAXATION_ADAEQUARE_PRODUCTION_BASE_URL: z.string().trim().default(''),
  TAXATION_ADAEQUARE_PRODUCTION_APP_ID: z.string().trim().default(''),
  TAXATION_ADAEQUARE_PRODUCTION_APP_SECRET: z.string().trim().default(''),
  TAXATION_ADAEQUARE_SANDBOX_BASE_URL: z.string().trim().default(''),
  TAXATION_ADAEQUARE_SANDBOX_APP_ID: z.string().trim().default(''),
  TAXATION_ADAEQUARE_SANDBOX_APP_SECRET: z.string().trim().default(''),
  TAXATION_WHITEBOOKS_SANDBOX_BASE_URL: z.string().trim().default(''),
  TAXATION_WHITEBOOKS_SANDBOX_APP_ID: z.string().trim().default(''),
  TAXATION_WHITEBOOKS_SANDBOX_APP_SECRET: z.string().trim().default(''),
  TAXATION_WHITEBOOKS_SANDBOX_EINVOICE_APP_ID: z.string().trim().default(''),
  TAXATION_WHITEBOOKS_SANDBOX_EINVOICE_APP_SECRET: z.string().trim().default(''),
  TAXATION_WHITEBOOKS_SANDBOX_EWAYBILL_APP_ID: z.string().trim().default(''),
  TAXATION_WHITEBOOKS_SANDBOX_EWAYBILL_APP_SECRET: z.string().trim().default(''),
  TAXATION_WHITEBOOKS_PRODUCTION_BASE_URL: z.string().trim().default(''),
  TAXATION_WHITEBOOKS_PRODUCTION_APP_ID: z.string().trim().default(''),
  TAXATION_WHITEBOOKS_PRODUCTION_APP_SECRET: z.string().trim().default(''),
  TAXATION_WHITEBOOKS_PRODUCTION_EINVOICE_APP_ID: z.string().trim().default(''),
  TAXATION_WHITEBOOKS_PRODUCTION_EINVOICE_APP_SECRET: z.string().trim().default(''),
  TAXATION_WHITEBOOKS_PRODUCTION_EWAYBILL_APP_ID: z.string().trim().default(''),
  TAXATION_WHITEBOOKS_PRODUCTION_EWAYBILL_APP_SECRET: z.string().trim().default(''),
  /** Whitebooks' account email and registered IP, shared by its sandbox and production targets. */
  TAXATION_WHITEBOOKS_ACCOUNT_EMAIL: z.string().trim().default(''),
  TAXATION_WHITEBOOKS_IP_ADDRESS: z.string().trim().default(''),

  // Legacy, un-suffixed settings: Adaequare's mean production and Whitebooks' mean sandbox, as they always have,
  // and they are read only when the matching per-target variable is blank. Existing deployments need no change.
  TAXATION_ADAEQUARE_BASE_URL: z.string().trim().default(''),
  TAXATION_ADAEQUARE_APP_ID: z.string().trim().default(''),
  TAXATION_ADAEQUARE_APP_SECRET: z.string().trim().default(''),
  TAXATION_WHITEBOOKS_BASE_URL: z.string().trim().default(''),
  /** Whitebooks' GST taxpayer lookup pair. */
  TAXATION_WHITEBOOKS_APP_ID: z.string().trim().default(''),
  TAXATION_WHITEBOOKS_APP_SECRET: z.string().trim().default(''),
  TAXATION_WHITEBOOKS_EINVOICE_APP_ID: z.string().trim().default(''),
  TAXATION_WHITEBOOKS_EINVOICE_APP_SECRET: z.string().trim().default(''),
  TAXATION_WHITEBOOKS_EWAYBILL_APP_ID: z.string().trim().default(''),
  TAXATION_WHITEBOOKS_EWAYBILL_APP_SECRET: z.string().trim().default(''),
  /** `disabled` answers 503 FEATURE_UNAVAILABLE; the one choice production has until a GSP adapter exists. */
  GSTIN_PROVIDER: z.enum(['simulator', 'disabled', 'gsp']).default('simulator'),
  /** `disabled` parses text the device read, and answers 503 for an image alone. */
  OCR_PROVIDER: z.enum(['simulator', 'disabled', 'document-ai']).default('simulator'),
  FX_PROVIDER: z.enum(['static', 'openexchangerates']).default('static'),
  OPENEXCHANGERATES_APP_ID: z.string().optional(),

  PAYMENTS_PROVIDER: z.enum(['simulator', 'razorpay']).default('simulator'),
  RAZORPAY_KEY_ID: z.string().optional(),
  RAZORPAY_KEY_SECRET: z.string().optional(),
  RAZORPAY_WEBHOOK_SECRET: z.string().default('dev-razorpay-secret'),

  /**
   * The model behind Lixi. The simulator needs no key and no network.
   * `openai` is any OpenAI-compatible Chat Completions server (OpenAI, Azure,
   * OpenRouter, Groq, Gemini, DeepSeek, Ollama, vLLM…), chosen by OPENAI_BASE_URL.
   */
  ASSISTANT_PROVIDER: z.enum(['simulator', 'anthropic', 'openai']).default('simulator'),
  ANTHROPIC_API_KEY: z.string().optional(),
  /**
   * Lixi's primary model on the chosen provider. Anthropic defaults to claude-opus-5-5;
   * `openai` on OpenRouter defaults to a free model (LIXI_DEFAULT_MODELS), any other server must name one.
   */
  LIXI_MODEL: z.string().trim().min(1).optional(),
  /** `openai` only: tried when the primary model fails. On OpenRouter it defaults to a second free model. */
  LIXI_SECONDARY_MODEL: z.string().trim().min(1).optional(),
  /** Ends before /chat/completions, e.g. https://api.openai.com/v1, https://openrouter.ai/api/v1, http://localhost:11434/v1 */
  OPENAI_BASE_URL: z.string().url().default('https://api.openai.com/v1'),
  /** Optional: a local Ollama or vLLM server needs none. */
  OPENAI_API_KEY: z.string().optional(),
  /** How strictly to ask for JSON: json_schema (OpenAI, Azure, Gemini, most), json_object (older servers), or none. */
  OPENAI_RESPONSE_FORMAT: z.enum(['json_schema', 'json_object', 'none']).default('json_schema'),
  /** Sent as reasoning_effort only when set; non-reasoning models reject it. */
  OPENAI_REASONING_EFFORT: z.enum(['minimal', 'low', 'medium', 'high']).optional(),
  LIXI_EFFORT: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).default('low'),
  LIXI_MAX_TOOL_ROUNDS: z.coerce.number().int().min(1).max(20).default(8),
  /** Lixi questions per user per minute; each one can cost several model calls. */
  LIXI_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().default(20),
  /** PostHog project API key (phc_…). Unset: product analytics stays in memory (development, tests). */
  POSTHOG_API_KEY: z.string().optional(),
  /** PostHog Cloud EU; the key must belong to a project in the same region. */
  POSTHOG_HOST: z.string().url().default('https://eu.i.posthog.com'),
  /** Off sends nothing even with a key set. */
  ANALYTICS_ENABLED: bool.default(true),
}).superRefine((env, ctx) => {
  if (env.SMS_PROVIDER === 'pay4sms' && !env.PAY4SMS_TOKEN?.trim()) {
    ctx.addIssue({ code: 'custom', path: ['PAY4SMS_TOKEN'], message: 'PAY4SMS_TOKEN must be set for SMS_PROVIDER=pay4sms.' });
  }
  // A half-set pair would send a blank secret to the gateway and fail with a 401 that names nothing.
  for (const prefix of [
    'TAXATION_GSP_APP',
    'TAXATION_GSP_EINVOICE_APP',
    'TAXATION_GSP_EWAYBILL_APP',
    'TAXATION_ADAEQUARE_APP',
    'TAXATION_ADAEQUARE_PRODUCTION_APP',
    'TAXATION_ADAEQUARE_SANDBOX_APP',
    'TAXATION_WHITEBOOKS_APP',
    'TAXATION_WHITEBOOKS_EINVOICE_APP',
    'TAXATION_WHITEBOOKS_EWAYBILL_APP',
    'TAXATION_WHITEBOOKS_SANDBOX_APP',
    'TAXATION_WHITEBOOKS_SANDBOX_EINVOICE_APP',
    'TAXATION_WHITEBOOKS_SANDBOX_EWAYBILL_APP',
    'TAXATION_WHITEBOOKS_PRODUCTION_APP',
    'TAXATION_WHITEBOOKS_PRODUCTION_EINVOICE_APP',
    'TAXATION_WHITEBOOKS_PRODUCTION_EWAYBILL_APP',
  ] as const) {
    const id = env[`${prefix}_ID`];
    const secret = env[`${prefix}_SECRET`];
    if ((id === '') !== (secret === '')) {
      ctx.addIssue({ code: 'custom', path: [`${prefix}_${id === '' ? 'ID' : 'SECRET'}`], message: `${prefix}_ID and ${prefix}_SECRET must be set together.` });
    }
  }
  try {
    const gateway = resolveGspGateway(env.TAXATION_TAXPAYER_PROVIDER, env.TAXATION_GSP_PROVIDER_CODE);
    try {
      resolveGspEnvironment(env.TAXATION_GSP_ENVIRONMENT, gateway);
    } catch (err) {
      ctx.addIssue({ code: 'custom', path: ['TAXATION_GSP_ENVIRONMENT'], message: (err as Error).message });
    }
  } catch (err) {
    ctx.addIssue({ code: 'custom', path: ['TAXATION_TAXPAYER_PROVIDER'], message: (err as Error).message });
  }
  // The built-in models are OpenRouter ids; any other server has to be told which model to use.
  if (env.ASSISTANT_PROVIDER === 'openai' && !env.LIXI_MODEL && !isOpenRouter(env.OPENAI_BASE_URL)) {
    ctx.addIssue({ code: 'custom', path: ['LIXI_MODEL'], message: 'LIXI_MODEL must be set for ASSISTANT_PROVIDER=openai unless OPENAI_BASE_URL is OpenRouter (e.g. gpt-5-mini, llama-3.3-70b-versatile).' });
  }
});

export type Config = z.infer<typeof Env>;

/**
 * Lixi's models on OpenRouter when LIXI_MODEL / LIXI_SECONDARY_MODEL are unset:
 * two free models that call tools. Free models have daily caps and their providers
 * may log prompts, so set paid models in the environment for real customer data.
 */
export const LIXI_DEFAULT_MODELS = {
  primary: 'nvidia/nemotron-3-ultra-550b-a55b:free',
  secondary: 'google/gemma-4-31b-it:free',
} as const;

export function isOpenRouter(baseUrl: string): boolean {
  try {
    return /(^|\.)openrouter\.ai$/i.test(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

/**
 * The models Lixi tries in order on an OpenAI-compatible server. Each one falls
 * back to its built-in default on OpenRouter; elsewhere only what is set is used.
 */
export function lixiModels(config: Pick<Config, 'LIXI_MODEL' | 'LIXI_SECONDARY_MODEL' | 'OPENAI_BASE_URL'>): string[] {
  const openRouter = isOpenRouter(config.OPENAI_BASE_URL);
  const primary = config.LIXI_MODEL ?? (openRouter ? LIXI_DEFAULT_MODELS.primary : undefined);
  const secondary = config.LIXI_SECONDARY_MODEL ?? (openRouter ? LIXI_DEFAULT_MODELS.secondary : undefined);
  return [...new Set([primary, secondary].filter((m): m is string => Boolean(m)))];
}

/** Dev defaults that must never reach production. */
const DEV_WEBHOOK_SECRETS = { RAZORPAY_WEBHOOK_SECRET: 'dev-razorpay-secret', WHATSAPP_WEBHOOK_SECRET: 'dev-whatsapp-secret' } as const;
const EXAMPLE_EMAIL_FROM = 'Elixir Books <no-reply@elixirbooks.example>';

/**
 * Everything that keeps a config from running in production: simulators and
 * log-only providers, a selected provider without its credentials, dev
 * secrets, and open CORS. Empty when the config is fit for production.
 */
export function productionProblems(config: Config, env: Record<string, string | undefined>): string[] {
  const problems: string[] = [];
  const need = (when: boolean, message: string) => {
    if (when) problems.push(message);
  };

  need(config.JWT_SECRET.startsWith('dev-only'), 'JWT_SECRET must be set in production.');
  need(config.DEMO_OTP, 'DEMO_OTP must be off in production.');
  need(env.CREDENTIALS_KEY === undefined, 'CREDENTIALS_KEY must be set in production.');
  need(env.CREDENTIALS_KEY !== undefined && Buffer.from(config.CREDENTIALS_KEY, 'base64').length !== 32, 'CREDENTIALS_KEY must be 32 bytes, base64 (openssl rand -base64 32).');
  need(config.CORS_ORIGINS.split(',').some((o) => o.trim() === '*'), "CORS_ORIGINS='*' is not allowed in production; list the web and admin origins.");
  for (const key of ['APP_URL', 'PUBLIC_BASE_URL'] as const) {
    need(!isPublicHttps(config[key]), `${key} must be the public https:// address in production, not ${config[key]}.`);
  }
  need(
    isPublicHttps(config.APP_URL) && !config.CORS_ORIGINS.split(',').some((o) => o.trim() === new URL(config.APP_URL).origin),
    `CORS_ORIGINS must include the web app (${isPublicHttps(config.APP_URL) ? new URL(config.APP_URL).origin : 'APP_URL'}).`,
  );

  // Simulators and log-only providers.
  for (const key of ['SMS_PROVIDER', 'EMAIL_PROVIDER', 'WHATSAPP_PROVIDER', 'PUSH_PROVIDER'] as const) {
    need(config[key] === 'log', `${key}=log only writes to the log; choose a real provider in production.`);
  }
  need(config.PDF_PROVIDER === 'stub', 'PDF_PROVIDER=stub renders placeholder PDFs; use chromium in production.');
  for (const key of ['COMPLIANCE_PROVIDER', 'PAYMENTS_PROVIDER', 'ASSISTANT_PROVIDER', 'GSTIN_PROVIDER', 'OCR_PROVIDER', 'RETURNS_PROVIDER'] as const) {
    need(config[key] === 'simulator', `${key}=simulator is for development and tests; choose a real provider${key === 'GSTIN_PROVIDER' || key === 'OCR_PROVIDER' || key === 'RETURNS_PROVIDER' ? ' or disabled' : ''} in production.`);
  }
  need(config.FX_PROVIDER === 'static', 'FX_PROVIDER=static serves fixed rates; use openexchangerates in production.');
  need(config.STORAGE_PROVIDER === 'memory', 'STORAGE_PROVIDER=memory loses uploads on restart; use azure or s3 in production.');

  // Credentials for the providers that were chosen.
  need(config.SMS_PROVIDER === 'msg91' && (!config.MSG91_AUTH_KEY || !config.MSG91_TEMPLATE_ID), 'MSG91_AUTH_KEY and MSG91_TEMPLATE_ID must be set for SMS_PROVIDER=msg91.');
  need(config.EMAIL_PROVIDER === 'resend' && !config.RESEND_API_KEY, 'RESEND_API_KEY must be set for EMAIL_PROVIDER=resend.');
  need(config.EMAIL_PROVIDER === 'acs' && !config.ACS_CONNECTION_STRING, 'ACS_CONNECTION_STRING must be set for EMAIL_PROVIDER=acs.');
  need(
    config.EMAIL_PROVIDER === 'acs' && !!config.ACS_CONNECTION_STRING && !/endpoint=https?:\/\/[^;]+;\s*accesskey=.+/i.test(config.ACS_CONNECTION_STRING),
    'ACS_CONNECTION_STRING must look like endpoint=https://<resource>.communication.azure.com/;accesskey=<key> (copy it from the Keys page of the Azure resource).',
  );
  need(
    config.EMAIL_PROVIDER === 'ses' && !((env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) || env.AWS_WEB_IDENTITY_TOKEN_FILE || env.AWS_PROFILE),
    'AWS credentials (AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, or a role) must be set for EMAIL_PROVIDER=ses.',
  );
  need(config.EMAIL_PROVIDER === 'smtp' && (!config.SMTP_HOST || !config.SMTP_USER || !config.SMTP_PASS), 'SMTP_HOST, SMTP_USER and SMTP_PASS must be set for EMAIL_PROVIDER=smtp.');
  need(config.EMAIL_PROVIDER !== 'log' && config.EMAIL_FROM === EXAMPLE_EMAIL_FROM, 'EMAIL_FROM must be a verified sender in production, not the example address.');
  need(config.WHATSAPP_PROVIDER === 'meta' && (!config.WHATSAPP_TOKEN || !config.WHATSAPP_PHONE_NUMBER_ID), 'WHATSAPP_TOKEN and WHATSAPP_PHONE_NUMBER_ID must be set for WHATSAPP_PROVIDER=meta.');
  need(config.STORAGE_PROVIDER === 'azure' && !config.AZURE_STORAGE_CONNECTION_STRING, 'AZURE_STORAGE_CONNECTION_STRING must be set for STORAGE_PROVIDER=azure.');
  need(
    config.STORAGE_PROVIDER === 's3' && !((env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) || env.AWS_WEB_IDENTITY_TOKEN_FILE || env.AWS_PROFILE),
    'AWS credentials (AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, or a role) must be set for STORAGE_PROVIDER=s3.',
  );
  problems.push(...gspProblems(config));
  need(config.PAYMENTS_PROVIDER === 'razorpay' && (!config.RAZORPAY_KEY_ID || !config.RAZORPAY_KEY_SECRET), 'RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET must be set for PAYMENTS_PROVIDER=razorpay.');
  need(config.FX_PROVIDER === 'openexchangerates' && !config.OPENEXCHANGERATES_APP_ID, 'OPENEXCHANGERATES_APP_ID must be set for FX_PROVIDER=openexchangerates.');
  need(config.ASSISTANT_PROVIDER === 'anthropic' && !config.ANTHROPIC_API_KEY, 'ANTHROPIC_API_KEY must be set for ASSISTANT_PROVIDER=anthropic.');
  need(
    config.ASSISTANT_PROVIDER === 'openai' && !config.OPENAI_API_KEY && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(config.OPENAI_BASE_URL),
    'OPENAI_API_KEY must be set for ASSISTANT_PROVIDER=openai unless OPENAI_BASE_URL is a local server.',
  );

  // Webhook secrets still at their development defaults.
  for (const [key, dev] of Object.entries(DEV_WEBHOOK_SECRETS) as [keyof typeof DEV_WEBHOOK_SECRETS, string][]) {
    need(config[key] === dev, `${key} is still the development default; set the secret from the provider's dashboard.`);
  }
  return problems;
}

/** The GSP gateway settings a production `gsp` provider needs, for the deployment's default target. */
function gspProblems(config: Config): string[] {
  const problems: string[] = [];
  const uses = config.COMPLIANCE_PROVIDER === 'gsp' || config.GSTIN_PROVIDER === 'gsp' || config.RETURNS_PROVIDER === 'gsp';
  if (!uses) return problems;
  const target = defaultGspTarget(config);
  // Returns go through Adaequare's taxpayer API only, for now.
  if (config.RETURNS_PROVIDER === 'gsp' && target.gateway !== 'adaequare') {
    problems.push('RETURNS_PROVIDER=gsp needs the Adaequare gateway (TAXATION_GSP_PROVIDER_CODE=ADAEQUARE_GSP).');
  }
  if (!config.TAXATION_GSP_AUTH_REQUIRED) problems.push('TAXATION_GSP_AUTH_REQUIRED=false is for stand-in test gateways, never for a real GSP: leave it unset.');
  if (!gspBaseUrl(config, target)) problems.push(`${gspBaseUrlVariable(target)} must be set for COMPLIANCE_PROVIDER, GSTIN_PROVIDER or RETURNS_PROVIDER=gsp.`);
  const app = gspApplication(config, target, config.COMPLIANCE_PROVIDER === 'gsp' && target.gateway === 'whitebooks' ? 'EINVOICE' : 'TAXPAYER');
  if (!app.clientId || !app.clientSecret) problems.push(`${app.variable} must be set for the ${target.gateway} ${target.environment} target.`);
  return problems;
}

/** The variable that names a target's base URL, for a message. */
export const gspBaseUrlVariable = (target: GspTarget) => `TAXATION_${target.gateway.toUpperCase()}_${target.environment.toUpperCase()}_BASE_URL`;

/**
 * A target's base URL: its own variable first. For a gateway's usual environment (Adaequare production, Whitebooks
 * sandbox) the older un-suffixed variable, then `TAXATION_GSP_BASE_URL`, then `GSP_BASE_URL` follow, so a deployment set
 * up before environments existed keeps working. They are never used for the other environment.
 */
export function gspBaseUrl(
  config: Pick<
    Config,
    | 'TAXATION_GSP_BASE_URL'
    | 'GSP_BASE_URL'
    | 'TAXATION_ADAEQUARE_BASE_URL'
    | 'TAXATION_WHITEBOOKS_BASE_URL'
    | 'TAXATION_ADAEQUARE_PRODUCTION_BASE_URL'
    | 'TAXATION_ADAEQUARE_SANDBOX_BASE_URL'
    | 'TAXATION_WHITEBOOKS_SANDBOX_BASE_URL'
    | 'TAXATION_WHITEBOOKS_PRODUCTION_BASE_URL'
    | 'TAXATION_TAXPAYER_PROVIDER'
    | 'TAXATION_GSP_PROVIDER_CODE'
    | 'TAXATION_GSP_ENVIRONMENT'
  >,
  target: GspTarget = defaultGspTarget(config),
): string | undefined {
  const own = {
    'adaequare:production': config.TAXATION_ADAEQUARE_PRODUCTION_BASE_URL,
    'adaequare:sandbox': config.TAXATION_ADAEQUARE_SANDBOX_BASE_URL,
    'whitebooks:sandbox': config.TAXATION_WHITEBOOKS_SANDBOX_BASE_URL,
    'whitebooks:production': config.TAXATION_WHITEBOOKS_PRODUCTION_BASE_URL,
  }[`${target.gateway}:${target.environment}` as const];
  if (own.trim()) return own.trim();
  if (target.environment !== LEGACY_ENVIRONMENT[target.gateway]) return undefined;
  const older = target.gateway === 'whitebooks' ? config.TAXATION_WHITEBOOKS_BASE_URL : config.TAXATION_ADAEQUARE_BASE_URL;
  return older.trim() || config.TAXATION_GSP_BASE_URL?.trim() || config.GSP_BASE_URL?.trim() || undefined;
}

/** Whitebooks' account email and registered IP: its own variable first, then the un-prefixed one. */
export function whitebooksSettings(
  config: Pick<Config, 'TAXATION_WHITEBOOKS_ACCOUNT_EMAIL' | 'TAXATION_WHITEBOOKS_IP_ADDRESS' | 'TAXATION_GSP_ACCOUNT_EMAIL' | 'TAXATION_GSP_IP_ADDRESS'>,
) {
  return {
    email: (config.TAXATION_WHITEBOOKS_ACCOUNT_EMAIL || config.TAXATION_GSP_ACCOUNT_EMAIL).trim(),
    ipAddress: (config.TAXATION_WHITEBOOKS_IP_ADDRESS || config.TAXATION_GSP_IP_ADDRESS).trim(),
  };
}

/** An https URL on a real host: what people outside the server can open. */
function isPublicHttps(url: string): boolean {
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === 'https:' && !/^(localhost|127\.|0\.0\.0\.0|\[::1\])/.test(hostname);
  } catch {
    return false;
  }
}

/**
 * Problems ALLOW_UNCONFIGURED_PROVIDERS never waives: forged tokens, readable credentials, a guessable OTP,
 * and links in emails that point at localhost.
 */
const ALWAYS_FATAL = /^(JWT_SECRET|CREDENTIALS_KEY|DEMO_OTP|APP_URL|PUBLIC_BASE_URL)\b/;

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  // Filing returns is new: a production deployment that hasn't chosen keeps to preparing them,
  // rather than refusing to start over a variable it never had.
  const config = Env.parse(env.RETURNS_PROVIDER === undefined && env.NODE_ENV === 'production' ? { ...env, RETURNS_PROVIDER: 'disabled' } : env);
  if (config.NODE_ENV === 'production') {
    let problems = productionProblems(config, env);
    if (config.ALLOW_UNCONFIGURED_PROVIDERS) {
      const waived = problems.filter((p) => !ALWAYS_FATAL.test(p));
      if (waived.length) console.warn(`ALLOW_UNCONFIGURED_PROVIDERS: starting in production with:\n- ${waived.join('\n- ')}`);
      problems = problems.filter((p) => ALWAYS_FATAL.test(p));
    }
    if (problems.length) throw new Error(`Refusing to start in production:\n- ${problems.join('\n- ')}`);
  }
  return config;
}
