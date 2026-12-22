/**
 * A stand-in for Daraja that runs on your own machine, for the tests and the demo. It checks requests the way
 * Daraja documents them (the OAuth token, the STK password, field lengths, one open prompt per phone) and answers
 * in Daraja's shapes, then plays the customer's phone: pay, cancel, wrong PIN, not enough money, or no answer.
 *
 * It is not Safaricom's sandbox and doesn't claim to match it in every detail. Run against the real sandbox
 * before going live.
 */
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { stkPassword } from "./daraja.ts";

export type PhoneAction = "pay" | "cancel" | "wrong-pin" | "insufficient" | "unreachable";

export interface Prompt {
  checkoutRequestId: string;
  merchantRequestId: string;
  phone: string;
  amount: number;
  accountReference: string;
  description: string;
  callbackUrl: string;
  createdAt: number;
  state: "open" | "done";
  resultCode?: number;
  resultDesc?: string;
  receipt?: string;
}

const RESULTS: Record<PhoneAction, [number, string]> = {
  pay: [0, "The service request is processed successfully."],
  cancel: [1032, "Request cancelled by user"],
  "wrong-pin": [2001, "The initiator information is invalid."],
  insufficient: [1, "The balance is insufficient for the transaction."],
  unreachable: [1037, "DS timeout user cannot be reached"],
};

export interface FakeOptions {
  consumerKey: string;
  consumerSecret: string;
  shortcode: string;
  passkey: string;
  /** Answer each prompt automatically, as a test would. Return undefined to leave it open. */
  autoRespond?: (prompt: Prompt) => PhoneAction | undefined;
  tokenSeconds?: number;
}

type Json = Record<string, unknown>;

export class FakeDaraja {
  readonly prompts = new Map<string, Prompt>();
  readonly requests: Array<{ path: string; body: Json }> = [];
  tokensIssued = 0;
  /** Make the status query report failure for every finished prompt, as the real sandbox sometimes does. */
  queryAlwaysFails = false;
  /** Send the next N prompts but drop the connection instead of answering, like a gateway that times out. */
  dropAnswers = 0;
  /** Reject the next N authenticated requests with 401, as if the token had been revoked. */
  revokeNext = 0;
  readonly #options: FakeOptions;
  readonly #tokens = new Set<string>();
  #server: Server | undefined;
  #counter = 0;

  constructor(options: FakeOptions) {
    this.#options = options;
  }

  async start(port = 0): Promise<string> {
    this.#server = createServer((req, res) => {
      this.#handle(req, res).catch((error: unknown) => json(res, 500, { errorMessage: String(error) }));
    });
    await new Promise<void>((resolve) => this.#server!.listen(port, "127.0.0.1", resolve));
    const address = this.#server.address();
    if (!address || typeof address === "string") throw new Error("No address.");
    return `http://127.0.0.1:${address.port}`;
  }

  async stop(): Promise<void> {
    if (!this.#server) return;
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => this.#server!.close(() => resolve()));
  }

  /** Plays the customer: answers the prompt and, unless told not to, posts the callback like Safaricom would. */
  async respond(checkoutRequestId: string, action: PhoneAction, opts: { sendCallback?: boolean; paidAmount?: number } = {}): Promise<Response | undefined> {
    const prompt = this.prompts.get(checkoutRequestId);
    if (!prompt || prompt.state !== "open") throw new Error(`No open prompt ${checkoutRequestId}.`);
    const [code, desc] = RESULTS[action];
    prompt.state = "done";
    prompt.resultCode = code;
    prompt.resultDesc = desc;
    if (code === 0) prompt.receipt = receipt();
    if (opts.sendCallback === false) return undefined;
    return fetch(prompt.callbackUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(callbackBody(prompt, opts.paidAmount)),
    });
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    res.setHeader("Access-Control-Allow-Origin", "*"); // Only for the demo's pretend phone.
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    if (req.method === "OPTIONS") return void res.writeHead(204).end();

    if (req.method === "GET" && url.pathname === "/oauth/v1/generate") {
      const expected = "Basic " + Buffer.from(`${this.#options.consumerKey}:${this.#options.consumerSecret}`).toString("base64");
      if (url.searchParams.get("grant_type") !== "client_credentials" || req.headers.authorization !== expected) {
        return json(res, 400, { errorCode: "400.008.01", errorMessage: "Invalid Authentication passed" });
      }
      const token = randomBytes(16).toString("hex");
      this.#tokens.add(token);
      this.tokensIssued++;
      return json(res, 200, { access_token: token, expires_in: String(this.#options.tokenSeconds ?? 3599) });
    }

    // The pretend phone, for the demo page.
    if (req.method === "GET" && url.pathname === "/phone/prompts") {
      const open = [...this.prompts.values()].filter((p) => p.state === "open");
      return json(res, 200, open.map(({ callbackUrl: _hidden, ...prompt }) => prompt)); // Never show the callback secret.
    }
    if (req.method === "POST" && url.pathname === "/phone/respond") {
      const body = JSON.parse(await read(req)) as { checkoutRequestId: string; action: PhoneAction };
      await this.respond(body.checkoutRequestId, body.action);
      return json(res, 200, { ok: true });
    }

    const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    if (this.revokeNext > 0 || !this.#tokens.has(token)) {
      if (this.revokeNext > 0) this.revokeNext--;
      return json(res, 401, { errorCode: "404.001.03", errorMessage: "Invalid Access Token" });
    }
    const body = JSON.parse(await read(req) || "{}") as Json;
    this.requests.push({ path: url.pathname, body });

    const bad = (message: string): void => json(res, 400, { requestId: this.#id(), errorCode: "400.002.02", errorMessage: `Bad Request - ${message}` });
    const timestamp = String(body["Timestamp"] ?? "");
    if (String(body["BusinessShortCode"]) !== this.#options.shortcode) return bad("Invalid BusinessShortCode");
    if (!/^\d{14}$/.test(timestamp)) return bad("Invalid Timestamp");
    if (body["Password"] !== stkPassword(this.#options.shortcode, this.#options.passkey, timestamp)) return bad("Invalid Password");

    if (req.method === "POST" && url.pathname === "/mpesa/stkpush/v1/processrequest") {
      const phone = String(body["PhoneNumber"] ?? "");
      const amount = Number(body["Amount"]);
      if (!Number.isInteger(amount) || amount < 1) return bad("Invalid Amount");
      if (!/^254[71]\d{8}$/.test(phone) || String(body["PartyA"]) !== phone) return bad("Invalid PhoneNumber");
      if (!String(body["AccountReference"] ?? "") || String(body["AccountReference"]).length > 12) return bad("Invalid AccountReference");
      if (!String(body["TransactionDesc"] ?? "") || String(body["TransactionDesc"]).length > 13) return bad("Invalid TransactionDesc");
      if (!/^https?:\/\//.test(String(body["CallBackURL"] ?? ""))) return bad("Invalid CallBackURL");
      if ([...this.prompts.values()].some((p) => p.phone === phone && p.state === "open")) {
        return json(res, 500, { requestId: this.#id(), errorCode: "500.001.1001", errorMessage: "Unable to lock subscriber, a transaction is already in process for the current subscriber" });
      }
      const prompt: Prompt = {
        checkoutRequestId: `ws_CO_${timestamp}${String(++this.#counter).padStart(6, "0")}`,
        merchantRequestId: `${10000 + this.#counter}-${randomBytes(4).readUInt32BE() % 100000000}-1`,
        phone,
        amount,
        accountReference: String(body["AccountReference"]),
        description: String(body["TransactionDesc"]),
        callbackUrl: String(body["CallBackURL"]),
        createdAt: Date.now(),
        state: "open",
      };
      this.prompts.set(prompt.checkoutRequestId, prompt);
      if (this.dropAnswers > 0) {
        this.dropAnswers--;
        req.socket.destroy();
        return;
      }
      json(res, 200, {
        MerchantRequestID: prompt.merchantRequestId,
        CheckoutRequestID: prompt.checkoutRequestId,
        ResponseCode: "0",
        ResponseDescription: "Success. Request accepted for processing",
        CustomerMessage: "Success. Request accepted for processing",
      });
      const action = this.#options.autoRespond?.(prompt);
      if (action) setTimeout(() => void this.respond(prompt.checkoutRequestId, action).catch(() => {}), 20);
      return;
    }

    if (req.method === "POST" && url.pathname === "/mpesa/stkpushquery/v1/query") {
      const prompt = this.prompts.get(String(body["CheckoutRequestID"] ?? ""));
      if (!prompt) return bad("Invalid CheckoutRequestID");
      if (prompt.state === "open") {
        return json(res, 500, { requestId: this.#id(), errorCode: "500.001.1001", errorMessage: "The transaction is being processed" });
      }
      const [code, desc] = this.queryAlwaysFails ? [1032, "Request cancelled by user"] : [prompt.resultCode!, prompt.resultDesc!];
      return json(res, 200, {
        ResponseCode: "0",
        ResponseDescription: "The service request has been accepted successsfully",
        MerchantRequestID: prompt.merchantRequestId,
        CheckoutRequestID: prompt.checkoutRequestId,
        ResultCode: String(code),
        ResultDesc: desc,
      });
    }
    return json(res, 404, { errorMessage: "Not found" });
  }

  #id(): string {
    return `${randomBytes(2).toString("hex")}-${randomBytes(4).toString("hex")}`;
  }
}

/** The JSON Safaricom posts when a prompt ends. paidAmount lets a test pretend a different amount was paid. */
export function callbackBody(prompt: Prompt, paidAmount?: number): Json {
  const stkCallback: Json = {
    MerchantRequestID: prompt.merchantRequestId,
    CheckoutRequestID: prompt.checkoutRequestId,
    ResultCode: prompt.resultCode,
    ResultDesc: prompt.resultDesc,
  };
  if (prompt.resultCode === 0) {
    const eat = new Date(Date.now() + 3 * 3600 * 1000).toISOString().replace(/[-:T]/g, "").slice(0, 14);
    stkCallback["CallbackMetadata"] = {
      Item: [
        { Name: "Amount", Value: paidAmount ?? prompt.amount },
        { Name: "MpesaReceiptNumber", Value: prompt.receipt },
        { Name: "Balance" },
        { Name: "TransactionDate", Value: Number(eat) },
        { Name: "PhoneNumber", Value: Number(prompt.phone) },
      ],
    };
  }
  return { Body: { stkCallback } };
}

function receipt(): string {
  const letters = "ABCDEFGHJKLMNPQRSTUVWXYZ0123456789";
  return Array.from(randomBytes(10), (b) => letters[b % letters.length]).join("");
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

async function read(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}
