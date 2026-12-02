import { plainToInstance } from 'class-transformer';
import {
  IsEmail,
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  Min,
  MinLength,
  validateSync,
} from 'class-validator';
import { missingLaunchedFeatureEnv } from '../launchedFeatures';
import {
  declaredReplicaCount,
  isMultiReplicaAcknowledged,
} from '../chat/chat-replica-signals';
import { parseDurationMs } from './duration';
import { invalidFrontendOrigins } from './frontend-origins';

/**
 * A cookie `Domain` attribute: a bare hostname, optionally leading-dotted to
 * cover subdomains (`.queerpulse.com`). Rejects schemes, ports, paths and
 * whitespace. `localhost` is allowed for completeness, though the correct
 * localhost setting is to leave COOKIE_DOMAIN unset entirely.
 */
function isCookieDomain(value: string): boolean {
  return /^\.?(localhost|([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,})$/i.test(
    value,
  );
}

export enum NodeEnv {
  Development = 'development',
  Production = 'production',
  Test = 'test',
}

export class EnvironmentVariables {
  @IsEnum(NodeEnv)
  NODE_ENV!: NodeEnv;

  // Optional so the `?? 3000` fallbacks in app.config/main are reachable rather
  // than dead code. Platforms that inject PORT (Railway, Heroku) still win.
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(65535)
  PORT?: number;

  @IsString()
  DATABASE_URL!: string;

  @IsString()
  @MinLength(32)
  JWT_ACCESS_SECRET!: string;

  @IsString()
  @MinLength(32)
  JWT_REFRESH_SECRET!: string;

  @IsString()
  GOOGLE_CLIENT_ID!: string;

  @IsString()
  GOOGLE_CLIENT_SECRET!: string;

  @IsString()
  GOOGLE_CALLBACK_URL!: string;

  @IsOptional()
  @IsString()
  JWT_ACCESS_TTL?: string;

  @IsOptional()
  @IsString()
  JWT_REFRESH_TTL?: string;

  @IsOptional()
  @IsString()
  FRONTEND_URL?: string;

  @IsOptional() @IsString() API_URL?: string;

  @IsOptional()
  @IsString()
  COOKIE_DOMAIN?: string;

  @IsOptional()
  @IsString()
  SENTRY_DSN?: string;

  @IsOptional()
  @IsString()
  LOG_LEVEL?: string;

  @IsOptional()
  @IsString()
  LOG_PRETTY?: string;

  // pg connection-pool + timeout tuning. All optional with production-safe
  // defaults applied in src/config/database.config.ts; validated here so a
  // typo (e.g. a non-numeric value) fails fast at boot instead of silently
  // falling back to a default that masks the misconfiguration.
  @IsOptional()
  @IsNumber()
  @Min(1)
  DATABASE_POOL_MAX?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  DATABASE_POOL_MIN?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  DATABASE_CONNECTION_TIMEOUT_MS?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  DATABASE_IDLE_TIMEOUT_MS?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  DATABASE_STATEMENT_TIMEOUT_MS?: number;

  // Slow-query logging threshold (TypeORM `maxQueryExecutionTime`) — logs,
  // never kills, a query slower than this. Default (500ms) applied in
  // src/config/database.config.ts.
  @IsOptional()
  @IsNumber()
  @Min(0)
  DATABASE_SLOW_QUERY_THRESHOLD_MS?: number;

  @IsOptional() @IsString() AWS_ENDPOINT_URL?: string;
  @IsOptional() @IsString() AWS_DEFAULT_REGION?: string;
  @IsOptional() @IsString() AWS_S3_BUCKET_NAME?: string;
  @IsOptional() @IsString() AWS_ACCESS_KEY_ID?: string;
  @IsOptional() @IsString() AWS_SECRET_ACCESS_KEY?: string;
  // Local development only: the MinIO container serves path-style URLs. Only
  // the exact string `true` turns it on; the cross-field rule below refuses it
  // when NODE_ENV=production.
  @IsOptional() @IsString() AWS_S3_FORCE_PATH_STYLE?: string;
  // Local development only: the bucket endpoint as a browser reaches it, used
  // to sign presigned URLs when the API itself reaches MinIO at a Docker
  // network name (`http://minio:9000`). The cross-field rule below refuses it
  // when NODE_ENV=production.
  @IsOptional() @IsString() AWS_PUBLIC_ENDPOINT_URL?: string;

  @IsOptional() @IsString() MUX_TOKEN_ID?: string;
  @IsOptional() @IsString() MUX_TOKEN_SECRET?: string;
  @IsOptional() @IsString() MUX_WEBHOOK_SECRET?: string;
  @IsOptional() @IsString() MUX_SIGNING_KEY_ID?: string;
  @IsOptional() @IsString() MUX_SIGNING_PRIVATE_KEY?: string;

  @IsOptional() @IsString() VAPID_PUBLIC_KEY?: string;
  @IsOptional() @IsString() VAPID_PRIVATE_KEY?: string;
  @IsOptional() @IsString() VAPID_SUBJECT?: string;

  // Membership card token signing (Ed25519). Optional: unset disables card
  // tokens with a startup warning (see CardTokenService). See
  // src/membership-cards/card-token.service.ts.
  @IsOptional() @IsString() CARD_SIGNING_PRIVATE_KEY?: string;
  @IsOptional() @IsString() CARD_SIGNING_PUBLIC_KEY?: string;

  // Ban-evasion correlation pepper (TS-05). Optional: unset means sign-in
  // identifiers are not hashed at all and identifier signals are disabled with
  // a startup warning (see BanEvasionService). Inviter-lineage signals still
  // work without it. Rotating it invalidates every stored hash, so treat it as
  // write-once.
  @IsOptional() @IsString() BAN_EVASION_PEPPER?: string;

  // PRD-423: the HMAC secret behind a matched Go together chat's opaque
  // member keys (`messaging/matched-member-key.ts`). Optional: unset derives
  // the keys from JWT_ACCESS_SECRET. Setting it decouples the keys from JWT
  // rotation; changing it re-keys every matched chat, so earlier `@` mention
  // tokens then render as raw text.
  @IsOptional() @IsString() @MinLength(32) MATCHED_MEMBER_KEY_SECRET?: string;

  // Sign-in codes by email (Resend). Optional everywhere: the email-code
  // sign-in is switched on only when RESEND_API_KEY and both template ids are
  // set (see email.config.ts), so an API without them boots with the feature
  // off and hidden.
  @IsOptional() @IsString() RESEND_API_KEY?: string;
  // Sender shown on the sign-in email, e.g. QueerPulse <hello@queerpulse.com>.
  @IsOptional() @IsString() RESEND_FROM?: string;
  // Resend template ids for the English and Portuguese sign-in emails.
  @IsOptional() @IsString() RESEND_SIGNIN_TEMPLATE_ID_EN?: string;
  @IsOptional() @IsString() RESEND_SIGNIN_TEMPLATE_ID_PT?: string;
  // Resend template ids for the English and Portuguese create-your-account
  // emails a newcomer gets when registering from an invite. Optional: with one
  // unset, that language sends the sign-in email instead.
  @IsOptional() @IsString() RESEND_SIGNUP_TEMPLATE_ID_EN?: string;
  @IsOptional() @IsString() RESEND_SIGNUP_TEMPLATE_ID_PT?: string;
  // Resend template ids for the English and Portuguese emails that carry the
  // code confirming a join-request address (SEC-10). Optional: with one unset,
  // that language sends the sign-in email instead.
  @IsOptional() @IsString() RESEND_JOIN_REQUEST_TEMPLATE_ID_EN?: string;
  @IsOptional() @IsString() RESEND_JOIN_REQUEST_TEMPLATE_ID_PT?: string;
  // Resend template ids for the English and Portuguese welcome emails a
  // reviewer sends to an approved applicant. Optional: with one unset, sending
  // the welcome email in that language answers 503 welcome_email_not_configured.
  @IsOptional() @IsString() RESEND_WELCOME_TEMPLATE_ID_EN?: string;
  @IsOptional() @IsString() RESEND_WELCOME_TEMPLATE_ID_PT?: string;

  // HMAC secret for stored sign-in codes. Optional: unset derives one from
  // JWT_ACCESS_SECRET. Setting it decouples the codes from JWT rotation.
  @IsOptional() @IsString() @MinLength(32) EMAIL_CODE_SECRET?: string;

  // Local opt-in for the email-code sign-in without Resend. Only the exact
  // string `true` turns it on, and NODE_ENV=production ignores it: the mailer
  // then logs each code on one `[dev]` line and sends nothing.
  @IsOptional() @IsString() EMAIL_CODE_DEV_LOG?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  INVITE_MONTHLY_QUOTA?: number;

  // Retention-cron thresholds (days) and batch sizing. All optional with
  // production-safe defaults applied in src/config/retention.config.ts;
  // validated here so a typo (e.g. a non-numeric or zero value) fails fast at
  // boot instead of silently falling back to a default that masks it.
  @IsOptional()
  @IsNumber()
  @Min(1)
  DATA_EXPORT_RETENTION_DAYS?: number;

  @IsOptional()
  @IsNumber()
  @Min(1)
  NOTIFICATION_RETENTION_DAYS?: number;

  @IsOptional()
  @IsNumber()
  @Min(1)
  FEATURE_USAGE_RETENTION_DAYS?: number;

  @IsOptional()
  @IsNumber()
  @Min(1)
  PUSH_SUBSCRIPTION_STALE_DAYS?: number;

  // The window the published privacy policy promises for gathering attendance.
  // Overridable downward for a deployment with a stricter policy; raising it
  // above 30 makes the platform keep attendance longer than members were told.
  @IsOptional()
  @IsNumber()
  @Min(1)
  EVENT_ATTENDANCE_RETENTION_DAYS?: number;

  // Days a creator draft (event wizard, listing edit, community start) may sit unsaved before the purge.
  @IsOptional()
  @IsInt()
  @Min(1)
  CREATOR_DRAFT_RETENTION_DAYS?: number;

  @IsOptional()
  @IsNumber()
  @Min(1)
  RETENTION_BATCH_SIZE?: number;

  @IsOptional()
  @IsNumber()
  @Min(1)
  RETENTION_MAX_BATCHES_PER_RUN?: number;

  // Optional because it is absent in every environment except during one-time
  // founder bootstrap — absence is the normal, safe state, and it is what makes
  // the genesis endpoints 404.
  @IsOptional()
  @IsEmail()
  GENESIS_EMAIL?: string;

  // Verification Phase 2 dormant-seam gate (see VerificationService's
  // `automatedElevationEnabled`). Only the exact string `true` turns the OLD
  // instant-raise-on-verify behavior back on; absent/anything else keeps
  // Phase 2's manual-first default, where phone/id_verified are reached only
  // through an approved review request.
  @IsOptional()
  @IsString()
  VERIFICATION_AUTOMATED_ELEVATION?: string;

  // Bearer token guarding GET /metrics and the two database-pinging health
  // routes (see MetricsTokenGuard). Optional to the validator in every
  // environment, and that optionality has a consequence in production: the
  // guard fails closed there, so an unset token means `/metrics`, `/health` and
  // `/health/ready` all answer 403. The cross-field block further down warns
  // about exactly that at boot. Outside production the guard fails open, so
  // local scrapes and e2e probes need no setup.
  @IsOptional()
  @IsString()
  @MinLength(16)
  METRICS_TOKEN?: string;

  // --- Multi-replica gate ---------------------------------------------------
  // This app keeps three stores IN PROCESS MEMORY — the @nestjs/throttler
  // counters, socket.io presence/fan-out (no Redis adapter), and the presence
  // map — so it is SINGLE-REPLICA ONLY. Run N replicas and every rate limit
  // becomes N×, live socket fan-out (revoke/lockdown/presence) reaches only the
  // instance that handled the event, and presence goes inconsistent. These
  // knobs make that constraint enforced at boot rather than merely documented.

  // Declared replica/worker count the operator is scaling to. `REPLICA_COUNT`
  // is the explicit knob; `WEB_CONCURRENCY` is honoured as the de-facto standard
  // (each worker is a separate process with its own in-memory stores, so it
  // multiplies the same way). Absent ⇒ 1.
  @IsOptional()
  @IsNumber()
  @Min(1)
  REPLICA_COUNT?: number;

  @IsOptional()
  @IsNumber()
  @Min(1)
  WEB_CONCURRENCY?: number;

  // Explicit override acknowledging the single-replica constraint. Only the
  // exact string `true` enables it; see the cross-field rule below.
  @IsOptional()
  @IsString()
  ALLOW_MULTI_REPLICA?: string;

  // Explicit override acknowledging that a wildcard COOKIE_DOMAIN hands every
  // sibling subdomain the ability to plant the session cookie. Only the exact
  // string `true` enables it; see the cross-field rule below.
  @IsOptional()
  @IsString()
  ALLOW_COOKIE_DOMAIN?: string;
}

// Appended to a failed validation outside production, where the reader is an
// engineer at a terminal. `pnpm dev:setup` reads .env
// and offers to fill in each missing or invalid value. Each problem above it
// still names its own cause.
export const DEV_SETUP_HINT =
  'Run `pnpm dev:setup`, which offers to fill in the missing or invalid values in .env.';

// Every secret-valued variable a production boot checks for a placeholder.
// REPORT_ANONYMOUS_FLOOD_PEPPER carries no decorator above (reports.config.ts
// reads it straight from process.env), so the check reads the raw config.
export const PRODUCTION_SECRET_VARIABLES = [
  'JWT_ACCESS_SECRET',
  'JWT_REFRESH_SECRET',
  'GOOGLE_CLIENT_SECRET',
  'MATCHED_MEMBER_KEY_SECRET',
  'EMAIL_CODE_SECRET',
  'RESEND_API_KEY',
  'AWS_SECRET_ACCESS_KEY',
  'MUX_TOKEN_SECRET',
  'MUX_WEBHOOK_SECRET',
  'MUX_SIGNING_PRIVATE_KEY',
  'VAPID_PRIVATE_KEY',
  'CARD_SIGNING_PRIVATE_KEY',
  'BAN_EVASION_PEPPER',
  'REPORT_ANONYMOUS_FLOOD_PEPPER',
  'METRICS_TOKEN',
] as const;

// The secret values .env.example ships with, its commented MinIO block
// included. Production refuses a secret equal to any of them.
export const ENV_EXAMPLE_PLACEHOLDER_SECRETS: ReadonlySet<string> = new Set([
  'dev-access-secret-change-me-0000000000000000',
  'dev-refresh-secret-change-me-1111111111111111',
  'your-google-client-secret',
  'your-bucket-secret-access-key',
  'queerpulse-dev-secret',
]);

// Lowercase starts that mark a value as a development stand-in, compared
// case-insensitively. They also cover the docker-compose prod-image values
// (`change-me-access-secret-...`, `change-me-refresh-secret-...`).
export const PLACEHOLDER_SECRET_PREFIXES = [
  'change-me',
  'changeme',
  'dev-',
  'test-',
  'example',
  'your-',
  'placeholder',
  'secret-',
] as const;

// Names the placeholder problem with one secret's value, or returns null for a
// value that looks real. Unset and empty values are left to the checks that
// decide whether the variable is required.
export function placeholderSecretProblem(
  name: string,
  value: unknown,
): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmedValue = value.trim();
  if (trimmedValue === '') {
    return null;
  }
  if (ENV_EXAMPLE_PLACEHOLDER_SECRETS.has(trimmedValue)) {
    return `${name} is still the .env.example placeholder; set a real secret before starting in production`;
  }
  const lowercaseValue = trimmedValue.toLowerCase();
  const matchedPrefix = PLACEHOLDER_SECRET_PREFIXES.find((prefix) =>
    lowercaseValue.startsWith(prefix),
  );
  if (matchedPrefix !== undefined) {
    return `${name} starts with the development placeholder prefix "${matchedPrefix}"; set a real secret before starting in production`;
  }
  return null;
}

// Builds the boot-refusal error. Production output is exactly `message`; any
// other NODE_ENV (including a missing or misspelled one, which is itself one
// of the reported problems) gets the dev:setup hint on its own final line.
function envValidationError(
  config: Record<string, unknown>,
  message: string,
): Error {
  const isProduction = config.NODE_ENV === NodeEnv.Production;
  if (isProduction) {
    return new Error(message);
  }
  const error = new Error(`${message}\n${DEV_SETUP_HINT}`);
  // main.ts prints a refused boot with `console.error(error)`, which shows the
  // stack. Its frames all sit inside ConfigModule and say nothing about the
  // .env, so drop them here and the hint stays the last line on the terminal.
  error.stack = `${error.name}: ${error.message}`;
  return error;
}

export function validate(
  config: Record<string, unknown>,
): EnvironmentVariables {
  const validated = plainToInstance(EnvironmentVariables, config, {
    enableImplicitConversion: true,
  });
  const errors = validateSync(validated, { skipMissingProperties: false });
  if (errors.length > 0) {
    throw envValidationError(config, errors.toString());
  }

  // Cross-field rules that class-validator decorators can't express cleanly.
  const problems: string[] = [];

  // A second, non-fatal channel. `problems` is fatal by construction: every
  // string pushed into it ends up in the Error thrown at the bottom of this
  // function, so the process never finishes booting. Some findings are real and
  // worth shouting about while still being survivable, and for those a boot
  // refusal would turn a misconfiguration into an outage. Those collect here
  // and are printed together just above the fatal check, so they still reach
  // the operator on a boot that then aborts for some other reason.
  const warnings: string[] = [];

  if (validated.JWT_ACCESS_SECRET === validated.JWT_REFRESH_SECRET) {
    problems.push(
      'JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must be different values (identical secrets allow access/refresh token confusion)',
    );
  }

  // The length checks above pass the .env.example and docker-compose secrets,
  // so a production deploy that copied one would sign real sessions with a
  // value published in this repository. Development and test keep accepting
  // them, so a fresh clone still boots.
  if (validated.NODE_ENV === NodeEnv.Production) {
    for (const name of PRODUCTION_SECRET_VARIABLES) {
      const problem = placeholderSecretProblem(name, config[name]);
      if (problem !== null) {
        problems.push(problem);
      }
    }
  }

  if (validated.NODE_ENV === NodeEnv.Production && !validated.FRONTEND_URL) {
    problems.push('FRONTEND_URL is required when NODE_ENV=production');
  }

  if (validated.NODE_ENV === NodeEnv.Production && !validated.API_URL) {
    problems.push(
      'API_URL is required when NODE_ENV=production (image URLs would point at localhost otherwise)',
    );
  }

  // Storage is not optional in production — profile avatars and every upload
  // route depend on it. Left unset, the app boots healthy and uploads fail at
  // runtime, per-request, for users. Fail at boot instead. AWS_ENDPOINT_URL and
  // AWS_DEFAULT_REGION are required too: Railway is never reachable at a
  // provider default.
  if (validated.NODE_ENV === NodeEnv.Production) {
    const missingStorage = (
      [
        ['AWS_ENDPOINT_URL', validated.AWS_ENDPOINT_URL],
        ['AWS_DEFAULT_REGION', validated.AWS_DEFAULT_REGION],
        ['AWS_S3_BUCKET_NAME', validated.AWS_S3_BUCKET_NAME],
        ['AWS_ACCESS_KEY_ID', validated.AWS_ACCESS_KEY_ID],
        ['AWS_SECRET_ACCESS_KEY', validated.AWS_SECRET_ACCESS_KEY],
      ] as const
    )
      .filter(([, value]) => !value)
      .map(([name]) => name);
    if (missingStorage.length > 0) {
      problems.push(
        `${missingStorage.join(', ')} ${missingStorage.length === 1 ? 'is' : 'are'} required when NODE_ENV=production (uploads fail at runtime otherwise)`,
      );
    }
  }

  // Path-style bucket URLs exist for the local MinIO container in
  // docker-compose.yml. The Railway Bucket rejects path-style requests, so a
  // production deploy carrying a copied dev .env would fail every upload at
  // runtime. Fail at boot with the variable named instead.
  if (
    validated.NODE_ENV === NodeEnv.Production &&
    validated.AWS_S3_FORCE_PATH_STYLE === 'true'
  ) {
    problems.push(
      'AWS_S3_FORCE_PATH_STYLE=true is for the local MinIO bucket only and is refused when NODE_ENV=production. Remove it from the production environment',
    );
  }

  // A second signing endpoint exists for the Docker dev stack only, where the
  // API reaches MinIO at `http://minio:9000` and the browser at
  // `http://localhost:9000`. In production every presigned URL must name the
  // real bucket endpoint; a copied dev value would point every upload and
  // download at a host that is not the bucket. Fail at boot with it named.
  if (
    validated.NODE_ENV === NodeEnv.Production &&
    validated.AWS_PUBLIC_ENDPOINT_URL
  ) {
    problems.push(
      `AWS_PUBLIC_ENDPOINT_URL is for the local MinIO bucket only and is refused when NODE_ENV=production (every presigned upload and download URL would be signed for ${validated.AWS_PUBLIC_ENDPOINT_URL}, which is not the bucket at AWS_ENDPOINT_URL). Remove it from the production environment`,
    );
  }

  // Membership card token signing is not optional in production either: left
  // unset, `CardTokenService` boots with a warning and `mint()` throws a raw
  // Error at request time, which surfaces as a 500 on every QR mint. Fail at
  // boot instead, matching the storage-credential block above.
  if (validated.NODE_ENV === NodeEnv.Production) {
    const missingCardSigning = (
      [
        ['CARD_SIGNING_PRIVATE_KEY', validated.CARD_SIGNING_PRIVATE_KEY],
        ['CARD_SIGNING_PUBLIC_KEY', validated.CARD_SIGNING_PUBLIC_KEY],
      ] as const
    )
      .filter(([, value]) => !value)
      .map(([name]) => name);
    if (missingCardSigning.length > 0) {
      problems.push(
        `${missingCardSigning.join(', ')} ${missingCardSigning.length === 1 ? 'is' : 'are'} required when NODE_ENV=production (membership card QR minting fails at runtime otherwise)`,
      );
    }
  }

  // Web Push (VAPID) is optional overall, but all-or-nothing: a partially set
  // trio would boot healthy and fail to send pushes at runtime instead of
  // failing fast at boot.
  if (validated.NODE_ENV === NodeEnv.Production) {
    const missingPush = (
      [
        ['VAPID_PUBLIC_KEY', validated.VAPID_PUBLIC_KEY],
        ['VAPID_PRIVATE_KEY', validated.VAPID_PRIVATE_KEY],
        ['VAPID_SUBJECT', validated.VAPID_SUBJECT],
      ] as const
    )
      .filter(([, value]) => !value)
      .map(([name]) => name);
    if (missingPush.length > 0 && missingPush.length < 3) {
      problems.push(
        `${missingPush.join(', ')} ${missingPush.length === 1 ? 'is' : 'are'} required when the other VAPID_* keys are set (Web Push is all-or-nothing)`,
      );
    }
  }

  // FRONTEND_URL is a strict, comma-separated allowlist of EXACT origins. A
  // trailing slash or a path never matches a browser `Origin` header, so a typo
  // here reads as "CORS is broken" at runtime; fail at boot with the bad entry
  // named instead.
  const badOrigins = invalidFrontendOrigins(validated.FRONTEND_URL);
  if (badOrigins.length > 0) {
    problems.push(
      `FRONTEND_URL must be a comma-separated list of exact origins (scheme + host, no path or trailing slash); invalid: ${badOrigins.join(', ')}`,
    );
  }

  // COOKIE_DOMAIN is a cookie Domain attribute (e.g. `.queerpulse.com`), not a
  // URL. Passing an origin here makes Express emit a cookie the browser drops
  // silently — auth then "just doesn't work" with no error anywhere.
  if (validated.COOKIE_DOMAIN && !isCookieDomain(validated.COOKIE_DOMAIN)) {
    problems.push(
      `COOKIE_DOMAIN must be a bare domain such as .queerpulse.com (no scheme, port or path); got: ${validated.COOKIE_DOMAIN}`,
    );
  }

  // Setting COOKIE_DOMAIN widens `access_token` / `refresh_token` from
  // host-only to the whole domain tree, which means ANY subdomain that can
  // serve attacker-influenced content can set a session cookie the apex will
  // honour: login-CSRF and session fixation. The CSRF cookie is already immune
  // (it carries the `__Host-` prefix, which forbids a Domain attribute), the
  // session cookies are not. Unset is the correct value for a single-origin
  // SPA and is what the README recommends, so a production deploy that really
  // does span subdomains has to say so out loud.
  if (
    validated.NODE_ENV === NodeEnv.Production &&
    validated.COOKIE_DOMAIN &&
    validated.ALLOW_COOKIE_DOMAIN !== 'true'
  ) {
    problems.push(
      `COOKIE_DOMAIN=${validated.COOKIE_DOMAIN} widens the session cookies to every subdomain, so any subdomain serving attacker-influenced content can log a visitor into another account (login-CSRF / session fixation). Leave COOKIE_DOMAIN unset unless the SPA and the API really are on different subdomains, in which case set ALLOW_COOKIE_DOMAIN=true to acknowledge the risk`,
    );
  }

  // The JWT TTLs are handed to `jsonwebtoken` as strings AND parsed to numbers
  // for the cookie max-ages and the refresh-row retention sweep (see
  // `config/auth.config.ts`). An unparseable value falls back silently to the
  // shipped default on the number side while `jsonwebtoken` throws on the
  // string side, so a typo like `JWT_REFRESH_TTL=1 month` (`ms` has no month
  // unit) breaks sign-in at the first request instead of at boot. Name the bad
  // value at boot instead.
  for (const [name, value] of [
    ['JWT_ACCESS_TTL', validated.JWT_ACCESS_TTL],
    ['JWT_REFRESH_TTL', validated.JWT_REFRESH_TTL],
  ] as const) {
    if (value !== undefined && parseDurationMs(value) === null) {
      problems.push(
        `${name} must be a positive duration such as 15m, 12h or 30d (or a bare number of milliseconds); got: ${value}`,
      );
    }
  }

  // Mux is all-or-nothing: if any credential is set, the core trio must be too,
  // otherwise webhooks 500 at runtime instead of failing fast at boot.
  const muxVars = [
    validated.MUX_TOKEN_ID,
    validated.MUX_TOKEN_SECRET,
    validated.MUX_WEBHOOK_SECRET,
    validated.MUX_SIGNING_KEY_ID,
    validated.MUX_SIGNING_PRIVATE_KEY,
  ];
  if (muxVars.some((v) => v !== undefined && v !== '')) {
    if (
      !validated.MUX_TOKEN_ID ||
      !validated.MUX_TOKEN_SECRET ||
      !validated.MUX_WEBHOOK_SECRET
    ) {
      problems.push(
        'MUX_TOKEN_ID, MUX_TOKEN_SECRET and MUX_WEBHOOK_SECRET are all required when any MUX_* variable is set',
      );
    }
    if (
      Boolean(validated.MUX_SIGNING_KEY_ID) !==
      Boolean(validated.MUX_SIGNING_PRIVATE_KEY)
    ) {
      problems.push(
        'MUX_SIGNING_KEY_ID and MUX_SIGNING_PRIVATE_KEY must be set together (required for signed playback)',
      );
    }
  }

  // `/metrics` and the two database-pinging health routes (`/health` and
  // `/health/ready`) are `@Public()` and sit behind MetricsTokenGuard, which
  // fails CLOSED in production: with METRICS_TOKEN unset it answers 403 to
  // every caller, the operator's own scrape included. That is the right default
  // for routes publishing route inventory, connection-pool saturation and
  // traffic shape, so the guard's behaviour is deliberately left as it is.
  //
  // The problem worth fixing is the silence around it. `/health/live` is
  // ungated and is the single path `railway.json` probes, so a deploy with no
  // token goes green while every other observability route is shut, and the log
  // stream says nothing about why the scrape started failing. Hence a loud
  // warning here. It stays a warning rather than becoming a boot refusal
  // because production may be running today with no token set, and a fatal
  // check would convert a configuration gap into a failed deploy the moment
  // this ships.
  if (validated.NODE_ENV === NodeEnv.Production && !validated.METRICS_TOKEN) {
    warnings.push(
      'METRICS_TOKEN is unset in production, so MetricsTokenGuard fails closed: GET /metrics, GET /health and GET /health/ready answer 403 to every caller, including your own scrape. GET /health/live stays ungated, so the Railway healthcheck still passes and the deploy still goes green. Set METRICS_TOKEN (min 16 chars) and scrape with `Authorization: Bearer $METRICS_TOKEN` to bring those three routes back.',
    );
  }

  // Automated identity elevation raises a member straight to `id_verified` from
  // a provider callback (see VerificationService.handleIdentityCallback). The
  // ONLY identity provider bound today is the unsigned development stub
  // (StubIdentityVerificationProvider), whose parseCallback trusts an unsigned
  // request body — so with elevation on, anyone could POST a forged
  // /verification/identity/callback and self-grant `id_verified`, which gates
  // trust-sensitive surfaces such as housing. Refuse to boot with elevation on
  // until a real provider that verifies an HMAC signature over the raw body is
  // wired in VerificationModule (which enforces the same guard at binding time).
  if (validated.VERIFICATION_AUTOMATED_ELEVATION === 'true') {
    problems.push(
      'VERIFICATION_AUTOMATED_ELEVATION=true is refused: the only bound identity provider is the unsigned development stub, so automated elevation would let a forged callback self-grant id_verified. Bind a real provider that verifies a webhook signature over the raw body before enabling this.',
    );
  }

  // Single-replica gate. The throttler store, socket.io fan-out and presence
  // map all live in process memory (see the ThrottlerModule + ChatGateway
  // notes), so running >1 replica/worker silently breaks rate limits, live
  // socket delivery and presence. If the operator declares more than one
  // without explicitly acknowledging the constraint, fail fast at boot.
  //
  // `declaredReplicaCount` and `isMultiReplicaAcknowledged` are shared with
  // `ChatSingleInstanceGuard` (see `chat-replica-signals.ts`), which re-checks
  // the same two things at Nest bootstrap directly off `process.env`. This
  // gate and that one must always reach the same verdict for the same
  // environment.
  const declaredReplicas =
    declaredReplicaCount({
      REPLICA_COUNT: validated.REPLICA_COUNT,
      WEB_CONCURRENCY: validated.WEB_CONCURRENCY,
    }) ?? 1;
  const allowMultiReplica = isMultiReplicaAcknowledged(
    validated.ALLOW_MULTI_REPLICA,
  );
  if (declaredReplicas > 1) {
    if (!allowMultiReplica) {
      problems.push(
        `This app is single-replica only (in-memory throttler + no socket.io Redis adapter + in-memory presence), but REPLICA_COUNT/WEB_CONCURRENCY declares ${declaredReplicas}. Scale to one replica, or wire the shared stores (Redis throttler storage + @socket.io/redis-adapter + Redis presence) and set ALLOW_MULTI_REPLICA=true to acknowledge you have`,
      );
    } else {
      // Acknowledged. We cannot verify the shared stores are actually wired
      // (they aren't shipped yet), so this goes out loud on the warnings
      // channel: the operator is asserting responsibility for having wired
      // them, and the deploy should carry a record of that assertion.
      warnings.push(
        `ALLOW_MULTI_REPLICA=true with ${declaredReplicas} declared replicas/workers. ` +
          'The in-memory throttler, socket.io fan-out and presence map are NOT shared across processes; ' +
          'rate limits, live socket delivery (session-revoke/lockdown/presence) and presence will be WRONG ' +
          'unless you have wired Redis throttler storage, @socket.io/redis-adapter and a shared presence store.',
      );
    }
  }

  // Every launched feature's required env vars must be present (see
  // src/launchedFeatures.ts). Currently only cinema declares any (the five Mux
  // variables). Production refuses to boot without them. Local dev only warns:
  // MuxService reads its config lazily, so everything except Cinema video
  // upload, playback and webhooks works without a Mux account.
  const missingFeatureEnv = missingLaunchedFeatureEnv(config);
  if (validated.NODE_ENV === NodeEnv.Production) {
    problems.push(...missingFeatureEnv);
  } else {
    for (const problem of missingFeatureEnv) {
      warnings.push(
        `${problem}. Booting anyway because NODE_ENV is not production; calls to Mux fail until it is set`,
      );
    }
  }

  // Survivable findings are printed before the fatal check, so they are visible
  // even on a boot that is about to abort for an unrelated reason. `console` is
  // the only channel available this early: validate() runs while ConfigModule
  // is being constructed inside `NestFactory.create`, so Nest's logger, and the
  // `withQuietBootLogging` wrapper that main.ts installs over it, exist only
  // later. Writing straight to stderr also puts these lines outside the boot
  // burst that wrapper trims, so they survive the Railway per-replica log rate
  // limit that eats the tail of a noisy startup.
  for (const warning of warnings) {
    console.warn(`[env] ${warning}`);
  }

  if (problems.length > 0) {
    throw envValidationError(config, problems.join('; '));
  }

  return validated;
}
