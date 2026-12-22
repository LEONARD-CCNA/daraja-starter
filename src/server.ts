/**
 * The HTTP side, on node:http with no framework.
 *
 *   GET  /                      the checkout page
 *   POST /payments              start a payment: { phone, amount, accountReference?, description? }
 *   GET  /payments/:id          a payment's status, for the page to poll
 *   POST /callbacks/stk/:secret where Safaricom posts the result of each prompt
 *   GET  /health                for uptime checks
 */
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { ACKNOWLEDGEMENT } from "./callback.ts";
import type { Config } from "./config.ts";
import { maskPhone } from "./phone.ts";
import { ConflictError, PushFailed, UNANSWERED, ValidationError } from "./payments.ts";
import type { Logger, PaymentService } from "./payments.ts";
import type { Payment, Status } from "./store.ts";

const PUBLIC_DIR = new URL("../public/", import.meta.url);
const STATIC: Record<string, [file: string, type: string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/styles.css": ["styles.css", "text/css; charset=utf-8"],
};

const MESSAGES: Record<Status, string> = {
  pending: "Check your phone and enter your M-Pesa PIN.",
  paid: "Payment received. Thank you.",
  cancelled: "The payment was cancelled on the phone.",
  timed_out: "The prompt expired before it was answered.",
  failed: "The payment didn't go through.",
  review: "We've received a payment and are checking it. You don't need to pay again.",
};

/** What the checkout page may see. No raw result codes, no full phone number. */
export function publicView(p: Payment): Record<string, unknown> {
  return {
    id: p.id,
    status: p.status,
    message: p.status === "review" && p.settledBy === "push" ? UNANSWERED : MESSAGES[p.status],
    detail: p.status === "failed" && p.resultDesc ? p.resultDesc : null,
    amount: p.amount,
    phone: maskPhone(p.phone),
    accountReference: p.accountReference,
    receipt: p.receipt,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
}

/** True if the address is one of the IPs or IPv4 CIDR blocks listed. */
export function ipAllowed(ip: string, allowed: string[]): boolean {
  const v4 = ip.replace(/^::ffff:/, "");
  const toInt = (a: string): number | undefined => {
    const parts = a.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return undefined;
    return ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0;
  };
  const addr = toInt(v4);
  return allowed.some((entry) => {
    const [base, bits] = entry.split("/");
    if (bits === undefined) return entry === v4 || entry === ip;
    const b = toInt(base ?? "");
    const n = Number(bits);
    if (addr === undefined || b === undefined || !Number.isInteger(n) || n < 0 || n > 32) return false;
    const mask = n === 0 ? 0 : (~0 << (32 - n)) >>> 0;
    return (addr & mask) === (b & mask);
  });
}

/** A fixed-window limit per key: at most `limit` hits per `windowMs`. */
export class RateLimiter {
  readonly #hits = new Map<string, { count: number; resetAt: number }>();
  readonly #limit: number;
  readonly #windowMs: number;
  readonly #now: () => number;

  constructor(limit: number, windowMs: number, now: () => number = Date.now) {
    this.#limit = limit;
    this.#windowMs = windowMs;
    this.#now = now;
  }

  allow(key: string): boolean {
    const now = this.#now();
    const entry = this.#hits.get(key);
    if (!entry || now >= entry.resetAt) {
      if (this.#hits.size > 10_000) this.#hits.clear(); // Never grows without bound.
      this.#hits.set(key, { count: 1, resetAt: now + this.#windowMs });
      return true;
    }
    entry.count++;
    return entry.count <= this.#limit;
  }
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
  res.end(text);
}

async function readBody(req: IncomingMessage, limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpError(413, "The request body is too large.");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function secretMatches(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface ServerOptions {
  log?: Logger;
  /** Shown on the checkout page in the demo, where a pretend phone answers the prompts. */
  demoPhoneUrl?: string;
  paymentsPerMinute?: number;
}

export function createApp(service: PaymentService, config: Config, options: ServerOptions = {}): Server {
  const log = options.log ?? (() => {});
  const limiter = new RateLimiter(options.paymentsPerMinute ?? 5, 60_000);
  const files = new Map<string, Buffer>();
  const file = (name: string): Buffer => {
    let data = files.get(name);
    if (!data) {
      data = readFileSync(new URL(name, PUBLIC_DIR));
      files.set(name, data);
    }
    return data;
  };
  const clientIp = (req: IncomingMessage): string => {
    const forwarded = req.headers["x-forwarded-for"];
    if (config.trustProxy && typeof forwarded === "string" && forwarded) return forwarded.split(",")[0]!.trim();
    return req.socket.remoteAddress ?? "unknown";
  };

  return createServer(async (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    try {
      if (req.method === "GET" && STATIC[path]) {
        const [name, type] = STATIC[path]!;
        const connect = options.demoPhoneUrl ? ` ${new URL(options.demoPhoneUrl).origin}` : "";
        res.writeHead(200, {
          "Content-Type": type,
          "Content-Security-Policy": `default-src 'self'; connect-src 'self'${connect}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
        });
        let body = file(name);
        if (name === "index.html" && options.demoPhoneUrl) {
          body = Buffer.from(body.toString("utf8").replace('data-demo-phone=""', `data-demo-phone="${options.demoPhoneUrl}"`));
        }
        res.end(body);
        return;
      }
      if (req.method === "GET" && path === "/health") return send(res, 200, { ok: true });

      if (req.method === "POST" && path === "/payments") {
        if (!(req.headers["content-type"] ?? "").includes("application/json")) throw new HttpError(415, "Send JSON.");
        if (!limiter.allow(clientIp(req))) throw new HttpError(429, "Too many payment requests. Wait a minute and try again.");
        let input: Record<string, unknown>;
        try {
          input = JSON.parse(await readBody(req, 16_384)) as Record<string, unknown>;
        } catch (error) {
          if (error instanceof HttpError) throw error;
          throw new HttpError(400, "The request body isn't valid JSON.");
        }
        const key = req.headers["idempotency-key"];
        const payment = await service.start({
          phone: String(input["phone"] ?? ""),
          amount: input["amount"],
          accountReference: typeof input["accountReference"] === "string" ? input["accountReference"] : undefined,
          description: typeof input["description"] === "string" ? input["description"] : undefined,
          idempotencyKey: typeof key === "string" ? key : undefined,
        });
        return send(res, 201, publicView(payment), { Location: `/payments/${payment.id}` });
      }

      const status = /^\/payments\/([0-9a-f-]{36})$/.exec(path);
      if (req.method === "GET" && status) {
        const payment = service.get(status[1]!);
        if (!payment) throw new HttpError(404, "No such payment.");
        return send(res, 200, publicView(payment));
      }

      const callback = /^\/callbacks\/stk\/([A-Za-z0-9_-]+)$/.exec(path);
      if (req.method === "POST" && callback) {
        const ip = clientIp(req);
        // A wrong secret looks exactly like a page that doesn't exist.
        if (!secretMatches(callback[1]!, config.callbackSecret)) throw new HttpError(404, "Not found.");
        if (config.callbackAllowedIps.length && !ipAllowed(ip, config.callbackAllowedIps)) {
          log(`callback refused: ${ip} isn't in CALLBACK_ALLOWED_IPS`);
          throw new HttpError(403, "Forbidden.");
        }
        const raw = await readBody(req, 65_536);
        // handleCallback stores the raw body before it does anything that waits, so the callback is safe on disk
        // before Safaricom gets its acknowledgement. Settling it can then take its time.
        const done = service.handleCallback(raw, ip);
        send(res, 200, ACKNOWLEDGEMENT);
        done.catch((error: unknown) => log(`callback handling failed: ${(error as Error).stack ?? error}`));
        return;
      }

      throw new HttpError(404, "Not found.");
    } catch (error) {
      if (res.headersSent) return;
      if (error instanceof HttpError) return send(res, error.status, { error: error.message });
      if (error instanceof ValidationError) return send(res, 400, { error: error.message });
      if (error instanceof ConflictError) return send(res, 409, { error: error.message, payment: publicView(error.payment) });
      if (error instanceof PushFailed) return send(res, 502, { error: error.message, payment: publicView(error.payment) });
      log(`error on ${req.method} ${path}: ${(error as Error).stack ?? error}`);
      return send(res, 500, { error: "Something went wrong on our side." });
    }
  });
}
