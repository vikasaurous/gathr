/**
 * Better Auth v1 server instance — Cloudflare Workers / Nitro compatible.
 *
 * Database: Kysely + @neondatabase/serverless Pool (WebSocket transport).
 * Cloudflare Workers supports native WebSockets, so Pool works without
 * any additional configuration beyond setting neonConfig.webSocketConstructor.
 *
 * Keep this file server-only. Never import it from client-side code.
 */
import "@tanstack/react-start/server-only";
import { betterAuth } from "better-auth";
import { emailOTP, oneTap } from "better-auth/plugins";
import { tanstackStartCookies } from "better-auth/tanstack-start";
import {
  Kysely,
  PostgresDialect,
  type PostgresPool,
  type PostgresPoolClient,
  type PostgresQueryResult,
} from "kysely";
import { Client, neon, neonConfig } from "@neondatabase/serverless";
import { sendOtpEmail } from "@/lib/email/resend";
import {
  getServerEnv,
  HttpError,
  resolveAppEnv,
  type AppEnvironment,
  type ServerEnvMap,
} from "@/lib/server/env";
import { sanitizeErrorForLog } from "@/lib/server/lifecycle-log";

// In Cloudflare Workers, the global WebSocket constructor is available.
// Prefer stateless HTTP fetch for Pool queries so idle WebSocket timeouts never
// drop or emit unhandled errors across requests in Node or Workers.
const wsCtor = (globalThis as { WebSocket?: typeof WebSocket }).WebSocket;
if (typeof wsCtor === "function") {
  neonConfig.webSocketConstructor = wsCtor;
}
neonConfig.poolQueryViaFetch = true;

function isLocalhostHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1";
}

function normalizeOrigin(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

export function resolveAuthRuntimeConfig(
  env: ServerEnvMap,
  appEnv: AppEnvironment = resolveAppEnv(env),
): {
  databaseUrl: string;
  secret: string;
  baseURL: string;
  trustedOrigins: string[];
} {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) {
    throw new HttpError(503, "Database is not configured.", "DB_NOT_CONFIGURED");
  }

  const secret = env.BETTER_AUTH_SECRET;
  if (!secret) {
    throw new HttpError(503, "Authentication secret is not configured.", "AUTH_NOT_CONFIGURED");
  }
  if ((appEnv === "production" || appEnv === "staging") && secret.length < 32) {
    throw new HttpError(
      500,
      "Authentication secret does not meet minimum production length.",
      "AUTH_CONFIG_INVALID",
    );
  }

  const productionOrigin = normalizeOrigin(env.PRODUCTION_ORIGIN);
  const configuredBaseUrl = normalizeOrigin(env.BETTER_AUTH_URL);

  if (appEnv === "production" || appEnv === "staging") {
    const envLabel = appEnv === "production" ? "Production" : "Staging";
    const baseURL = configuredBaseUrl ?? productionOrigin;
    if (!baseURL) {
      throw new HttpError(
        500,
        `${envLabel} authentication origin is not configured.`,
        "AUTH_CONFIG_INVALID",
      );
    }
    const parsedBase = new URL(baseURL);
    if (parsedBase.protocol !== "https:" || isLocalhostHost(parsedBase.hostname)) {
      throw new HttpError(
        500,
        `${envLabel} authentication origin must be a non-localhost HTTPS URL.`,
        "AUTH_CONFIG_INVALID",
      );
    }
    const origins = new Set<string>();
    if (productionOrigin) {
      const parsedProd = new URL(productionOrigin);
      if (parsedProd.protocol !== "https:" || isLocalhostHost(parsedProd.hostname)) {
        throw new HttpError(
          500,
          `PRODUCTION_ORIGIN must be a non-localhost HTTPS URL in ${appEnv}.`,
          "AUTH_CONFIG_INVALID",
        );
      }
      origins.add(productionOrigin);
    }
    origins.add(baseURL);
    return { databaseUrl, secret, baseURL, trustedOrigins: Array.from(origins) };
  }

  const baseURL = configuredBaseUrl ?? productionOrigin ?? "http://localhost:8080";
  const origins = new Set<string>(["http://localhost:8080"]);
  if (configuredBaseUrl) origins.add(configuredBaseUrl);
  if (productionOrigin) origins.add(productionOrigin);

  return { databaseUrl, secret, baseURL, trustedOrigins: Array.from(origins) };
}

function createDb(databaseUrl: string) {
  const httpSql = neon(databaseUrl, { fullResults: true });
  const pool: PostgresPool = {
    options: {},
    async connect(): Promise<PostgresPoolClient> {
      let txClient: Client | null = null;
      const runQuery = async <R>(
        queryInput: string | { text?: string; values?: readonly unknown[] },
        params?: readonly unknown[],
      ): Promise<PostgresQueryResult<R>> => {
        const sqlText = typeof queryInput === "string" ? queryInput : (queryInput.text ?? "");
        const values = params ?? (typeof queryInput === "string" ? [] : (queryInput.values ?? []));
        if (!txClient) {
          const trimmed = sqlText.trimStart().toLowerCase();
          // Kysely routes multi-statement transactions over one client; keep single queries stateless HTTP.
          if (trimmed === "begin" || trimmed.startsWith("start transaction")) {
            txClient = new Client(databaseUrl);
            txClient.on("error", (err: unknown) => {
              console.error("[auth-db] transaction client error:", sanitizeErrorForLog(err));
            });
            await txClient.connect();
          } else {
            return (await httpSql.query(sqlText, [...values])) as unknown as PostgresQueryResult<R>;
          }
        }
        return (await txClient.query(sqlText, [...values])) as unknown as PostgresQueryResult<R>;
      };

      return {
        query: runQuery as PostgresPoolClient["query"],
        release: () => {
          if (txClient) {
            const closing = txClient;
            txClient = null;
            void Promise.resolve(closing.end()).catch(() => {});
          }
        },
      };
    },
    async end() {},
  };

  return new Kysely({ dialect: new PostgresDialect({ pool }) });
}

function createAuthInstance(env: ServerEnvMap) {
  const appEnv = resolveAppEnv(env);
  const config = resolveAuthRuntimeConfig(env, appEnv);

  return betterAuth({
    database: {
      db: createDb(config.databaseUrl),
      type: "postgres",
    },

    secret: config.secret,
    baseURL: config.baseURL,
    trustedOrigins: config.trustedOrigins,

    // Keep database-backed sessions in Neon PostgreSQL while caching verified session
    // payloads in a signed HttpOnly cookie for 60s to avoid redundant DB roundtrips
    // on every protected route transition.
    //
    // Trade-off: sign-out immediately revokes the DB session and clears cookies in the
    // current browser, whereas another device holding a valid cookieCache retains read
    // access for at most 60s until the cache expires and re-validates against Neon.
    // Sensitive Better Auth endpoints bypass cookieCache automatically.
    session: {
      cookieCache: {
        enabled: true,
        maxAge: 60,
      },
    },

    emailAndPassword: {
      enabled: true,
      requireEmailVerification: true,
    },

    account: {
      accountLinking: {
        enabled: true,
      },
    },

    socialProviders: {
      google: {
        clientId: env.GOOGLE_CLIENT_ID ?? "",
        clientSecret: env.GOOGLE_CLIENT_SECRET ?? "",
      },
    },

    plugins: [
      emailOTP({
        otpLength: 6,
        expiresIn: 300,
        allowedAttempts: 3,
        sendVerificationOnSignUp: true,
        overrideDefaultEmailVerification: true,
        sendVerificationOTP: async ({ email, otp, type }) => {
          await sendOtpEmail({ to: email, otp, type }, env);
        },
      }),
      // Google One Tap — server-side credential verification via /one-tap/callback.
      // clientId is inherited from socialProviders.google (no duplication needed).
      oneTap(),
      // Required for TanStack Start: wraps cookies so they work in SSR contexts.
      // Must be placed after other plugins in Better Auth.
      tanstackStartCookies(),
    ],
  });
}

export type BetterAuthInstance = ReturnType<typeof createAuthInstance>;

/**
 * Resolves a request-scoped Better Auth instance from runtime environment bindings
 * (`cfEnv`, `globalThis.__env__`, or `process.env`) without module-level secret caching.
 */
export function getAuth(
  request?: Request,
  directEnv?: Record<string, unknown>,
): BetterAuthInstance {
  return createAuthInstance(getServerEnv(request, directEnv));
}

export const auth = {
  forRequest(request?: Request, directEnv?: Record<string, unknown>): BetterAuthInstance {
    return getAuth(request, directEnv);
  },
  handler(request: Request) {
    return getAuth(request).handler(request);
  },
  api: new Proxy({} as BetterAuthInstance["api"], {
    get(_target, prop, receiver) {
      const api = getAuth().api;
      const value = Reflect.get(api, prop, receiver);
      return typeof value === "function" ? value.bind(api) : value;
    },
  }),
} as unknown as BetterAuthInstance;

export type Session = BetterAuthInstance["$Infer"]["Session"];
export type User = BetterAuthInstance["$Infer"]["Session"]["user"];
