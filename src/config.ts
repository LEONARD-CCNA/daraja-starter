/**
 * Settings come from environment variables, are checked once at start-up, and fail loudly with a message that
 * says what to fix. Nothing secret has a default.
 */
export type TransactionType = "CustomerPayBillOnline" | "CustomerBuyGoodsOnline";

export interface Config {
  environment: "sandbox" | "production";
  baseUrl: string;
  consumerKey: string;
  consumerSecret: string;
  shortcode: string;
  passkey: string;
  transactionType: TransactionType;
  partyB: string;
  publicUrl: string;
  callbackSecret: string;
  callbackAllowedIps: string[];
  trustProxy: boolean;
  verifyCallbacks: boolean;
  port: number;
  databasePath: string;
  minAmount: number;
  maxAmount: number;
  promptTimeoutSeconds: number;
  reconcileEverySeconds: number;
}

export const BASE_URLS = {
  sandbox: "https://sandbox.safaricom.co.ke",
  production: "https://api.safaricom.co.ke",
} as const;

export class ConfigError extends Error {}

type Env = Record<string, string | undefined>;

export function loadConfig(env: Env = process.env): Config {
  const problems: string[] = [];
  const get = (name: string, fallback?: string): string => {
    const value = env[name]?.trim() || fallback;
    if (value === undefined) {
      problems.push(`${name} is not set.`);
      return "";
    }
    return value;
  };
  const number = (name: string, fallback: number, min: number): number => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min) {
      problems.push(`${name} must be a whole number of at least ${min}.`);
      return fallback;
    }
    return value;
  };
  const flag = (name: string, fallback: boolean): boolean => {
    const raw = env[name]?.trim().toLowerCase();
    if (!raw) return fallback;
    if (["1", "true", "yes"].includes(raw)) return true;
    if (["0", "false", "no"].includes(raw)) return false;
    problems.push(`${name} must be true or false.`);
    return fallback;
  };

  const environment = get("DARAJA_ENV", "sandbox");
  if (environment !== "sandbox" && environment !== "production") problems.push("DARAJA_ENV must be sandbox or production.");
  const env_ = environment === "production" ? "production" : "sandbox";
  // DARAJA_BASE_URL is only for pointing at the local fake Daraja in tests and the demo.
  const baseUrl = (env["DARAJA_BASE_URL"]?.trim() || BASE_URLS[env_]).replace(/\/+$/, "");
  const usingFake = baseUrl !== BASE_URLS[env_];

  const transactionType = get("DARAJA_TRANSACTION_TYPE", "CustomerPayBillOnline");
  if (transactionType !== "CustomerPayBillOnline" && transactionType !== "CustomerBuyGoodsOnline") {
    problems.push("DARAJA_TRANSACTION_TYPE must be CustomerPayBillOnline (paybill) or CustomerBuyGoodsOnline (till).");
  }
  const shortcode = get("DARAJA_SHORTCODE");
  if (shortcode && !/^\d{5,7}$/.test(shortcode)) problems.push("DARAJA_SHORTCODE must be a 5 to 7 digit shortcode.");
  const partyB = get("DARAJA_PARTY_B", shortcode);
  if (transactionType === "CustomerBuyGoodsOnline" && !env["DARAJA_PARTY_B"]?.trim()) {
    problems.push("DARAJA_PARTY_B must be your till number when DARAJA_TRANSACTION_TYPE is CustomerBuyGoodsOnline.");
  }

  const publicUrl = get("PUBLIC_URL").replace(/\/+$/, "");
  if (publicUrl) {
    let url: URL | undefined;
    try {
      url = new URL(publicUrl);
    } catch {
      problems.push("PUBLIC_URL must be a full URL, like https://pay.example.co.ke.");
    }
    if (url && url.protocol !== "https:" && env_ === "production" && !usingFake) {
      problems.push("PUBLIC_URL must use https in production; Safaricom only allows http in the sandbox.");
    }
  }
  const callbackSecret = get("CALLBACK_SECRET");
  if (callbackSecret && !/^[A-Za-z0-9_-]{32,}$/.test(callbackSecret)) {
    problems.push("CALLBACK_SECRET must be at least 32 letters, digits, - or _. Make one with: node -e \"console.log(crypto.randomBytes(32).toString('base64url'))\"");
  }

  const banned = bannedWord(`${publicUrl}/callbacks/stk/${callbackSecret}`);
  if (banned) {
    problems.push(`Daraja rejects callback URLs containing "${banned}" in any case, and yours does (in PUBLIC_URL or CALLBACK_SECRET). Change it; for a secret, just generate another.`);
  }

  const minAmount = number("MIN_AMOUNT", 1, 1);
  const maxAmount = number("MAX_AMOUNT", 250_000, 1);
  if (maxAmount < minAmount) problems.push("MAX_AMOUNT must not be less than MIN_AMOUNT.");

  const config: Config = {
    environment: env_,
    baseUrl,
    consumerKey: get("DARAJA_CONSUMER_KEY"),
    consumerSecret: get("DARAJA_CONSUMER_SECRET"),
    shortcode,
    passkey: get("DARAJA_PASSKEY"),
    transactionType: transactionType as TransactionType,
    partyB,
    publicUrl,
    callbackSecret,
    callbackAllowedIps: (env["CALLBACK_ALLOWED_IPS"] ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    trustProxy: flag("TRUST_PROXY", false),
    // On by default in production. Off by default in the sandbox, whose status query is known to report some
    // successful payments as failed.
    verifyCallbacks: flag("VERIFY_CALLBACKS", env_ === "production"),
    port: number("PORT", 3000, 0),
    databasePath: get("DATABASE_PATH", "data/payments.db"),
    minAmount,
    maxAmount,
    promptTimeoutSeconds: number("PROMPT_TIMEOUT_SECONDS", 180, 30),
    reconcileEverySeconds: number("RECONCILE_EVERY_SECONDS", 15, 1),
  };
  if (problems.length) throw new ConfigError("Settings need fixing:\n  - " + problems.join("\n  - "));
  return config;
}

/** Words Safaricom's documentation says not to use in callback URLs, in upper or lower case. */
export const BANNED_URL_WORDS = ["m-pesa", "mpesa", "safaricom", "exec", "exe", "cmd", "sql", "query"];

export function bannedWord(url: string): string | undefined {
  const lower = url.toLowerCase();
  return BANNED_URL_WORDS.find((word) => lower.includes(word));
}

export function callbackUrl(config: Config): string {
  // The secret makes the address unguessable; see the callback checks in server.ts.
  return `${config.publicUrl}/callbacks/stk/${config.callbackSecret}`;
}
