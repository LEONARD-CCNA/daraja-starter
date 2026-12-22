/**
 * A small client for the two Daraja calls a checkout needs: STK Push (M-Pesa Express) and its status query.
 * It gets and caches the OAuth token, retries once if the token is refused, and turns Daraja's error bodies
 * into DarajaError with Daraja's own error code.
 */
import type { Config } from "./config.ts";

export class DarajaError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly body: unknown;

  constructor(message: string, status: number, code: string | undefined, body: unknown) {
    super(message);
    this.name = "DarajaError";
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

/**
 * The push was sent but no answer came back. It may or may not have reached the customer's phone, so nobody should
 * be told that no money will move.
 */
export class NoAnswerError extends Error {
  constructor(cause: unknown) {
    super(`Daraja didn't answer: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "NoAnswerError";
  }
}

/** Daraja's error code while a prompt is still open: on a push, "unable to lock subscriber"; on a query, "being processed". */
export const STILL_PROCESSING = "500.001.1001";

const EAT_OFFSET_MS = 3 * 60 * 60 * 1000; // Kenya is UTC+3 all year.

/** The Timestamp Daraja wants: Nairobi time as YYYYMMDDHHmmss. */
export function darajaTimestamp(date: Date = new Date()): string {
  const eat = new Date(date.getTime() + EAT_OFFSET_MS);
  return eat.toISOString().replace(/[-:T]/g, "").slice(0, 14);
}

/** The Password Daraja wants: base64 of shortcode, passkey and timestamp run together. */
export function stkPassword(shortcode: string, passkey: string, timestamp: string): string {
  return Buffer.from(shortcode + passkey + timestamp).toString("base64");
}

export interface StkPushRequest {
  phone: string;
  amount: number;
  accountReference: string;
  description: string;
  callbackUrl: string;
}

export interface StkPushAccepted {
  merchantRequestId: string;
  checkoutRequestId: string;
  customerMessage: string;
}

export type StkQueryResult =
  | { state: "pending" }
  | { state: "done"; resultCode: number; resultDesc: string };

export interface ClientOptions {
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}

type Json = Record<string, unknown>;

export class DarajaClient {
  readonly #config: Config;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #timeoutMs: number;
  #token: { value: string; expiresAt: number } | undefined;
  #tokenRequest: Promise<string> | undefined;

  constructor(config: Config, options: ClientOptions = {}) {
    this.#config = config;
    this.#fetch = options.fetch ?? fetch;
    this.#now = options.now ?? Date.now;
    this.#timeoutMs = options.timeoutMs ?? 30_000;
  }

  /** A valid access token, fetched once and reused until a minute before it expires. */
  async token(): Promise<string> {
    if (this.#token && this.#now() < this.#token.expiresAt) return this.#token.value;
    // Concurrent callers share one request rather than each asking Daraja for a token.
    this.#tokenRequest ??= this.#fetchToken().finally(() => {
      this.#tokenRequest = undefined;
    });
    return this.#tokenRequest;
  }

  async #fetchToken(): Promise<string> {
    const basic = Buffer.from(`${this.#config.consumerKey}:${this.#config.consumerSecret}`).toString("base64");
    const response = await this.#fetch(`${this.#config.baseUrl}/oauth/v1/generate?grant_type=client_credentials`, {
      headers: { Authorization: `Basic ${basic}` },
      signal: AbortSignal.timeout(this.#timeoutMs),
    });
    const body = await readJson(response);
    const value = body["access_token"];
    if (!response.ok || typeof value !== "string" || !value) {
      throw toError(response.status, body, "Daraja refused the consumer key and secret.");
    }
    const seconds = Number(body["expires_in"] ?? 3599);
    this.#token = { value, expiresAt: this.#now() + Math.max(seconds - 60, 0) * 1000 };
    return value;
  }

  async #post(path: string, payload: Json, retried = false): Promise<Json> {
    const response = await this.#fetch(`${this.#config.baseUrl}${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${await this.token()}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.#timeoutMs),
    });
    const body = await readJson(response);
    if (response.status === 401 && !retried) {
      this.#token = undefined; // Revoked or expired early: get a new one and try once more.
      return this.#post(path, payload, true);
    }
    if (!response.ok || body["errorCode"]) throw toError(response.status, body, `Daraja returned HTTP ${response.status}.`);
    return body;
  }

  #auth(): { BusinessShortCode: string; Password: string; Timestamp: string } {
    const timestamp = darajaTimestamp(new Date(this.#now()));
    return {
      BusinessShortCode: this.#config.shortcode,
      Password: stkPassword(this.#config.shortcode, this.#config.passkey, timestamp),
      Timestamp: timestamp,
    };
  }

  /** Sends the PIN prompt. Acceptance only means the prompt was sent; the result comes later, by callback. */
  async stkPush(request: StkPushRequest): Promise<StkPushAccepted> {
    await this.token(); // Asked for first, so if this fails we know for certain that no prompt was sent.
    let body: Json;
    try {
      body = await this.#pushRequest(request);
    } catch (error) {
      throw error instanceof DarajaError ? error : new NoAnswerError(error);
    }
    if (String(body["ResponseCode"]) !== "0") {
      throw new DarajaError(String(body["ResponseDescription"] ?? "Daraja did not accept the request."), 200, undefined, body);
    }
    return {
      merchantRequestId: String(body["MerchantRequestID"]),
      checkoutRequestId: String(body["CheckoutRequestID"]),
      customerMessage: String(body["CustomerMessage"] ?? ""),
    };
  }

  #pushRequest(request: StkPushRequest): Promise<Json> {
    return this.#post("/mpesa/stkpush/v1/processrequest", {
      ...this.#auth(),
      TransactionType: this.#config.transactionType,
      Amount: request.amount,
      PartyA: request.phone,
      PartyB: this.#config.partyB,
      PhoneNumber: request.phone,
      CallBackURL: request.callbackUrl,
      AccountReference: request.accountReference,
      TransactionDesc: request.description,
    });
  }

  /** Asks Daraja how a prompt ended. "pending" while the customer still has it open. */
  async stkQuery(checkoutRequestId: string): Promise<StkQueryResult> {
    try {
      const body = await this.#post("/mpesa/stkpushquery/v1/query", { ...this.#auth(), CheckoutRequestID: checkoutRequestId });
      const code = Number(body["ResultCode"]);
      if (!Number.isInteger(code)) throw new DarajaError("Daraja's answer had no ResultCode.", 200, undefined, body);
      return { state: "done", resultCode: code, resultDesc: String(body["ResultDesc"] ?? "") };
    } catch (error) {
      if (error instanceof DarajaError && error.code === STILL_PROCESSING) return { state: "pending" };
      throw error;
    }
  }
}

async function readJson(response: Response): Promise<Json> {
  const text = await response.text();
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" ? (parsed as Json) : {};
  } catch {
    return { errorMessage: text.slice(0, 200) };
  }
}

function toError(status: number, body: Json, fallback: string): DarajaError {
  const code = typeof body["errorCode"] === "string" ? body["errorCode"] : undefined;
  const message = typeof body["errorMessage"] === "string" ? body["errorMessage"] : fallback;
  return new DarajaError(message, status, code, body);
}
