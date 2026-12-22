/**
 * The payment flow: start a payment, settle it from the callback, and settle the ones whose callback never came.
 *
 *   start()          checks the input, saves the payment as pending, sends the STK push
 *   handleCallback() saves the raw callback first, then settles the payment it names, once
 *   reconcile()      asks Daraja about payments still pending after a while, and gives up on abandoned prompts
 */
import type { Config } from "./config.ts";
import { callbackUrl } from "./config.ts";
import { DarajaError, NoAnswerError, STILL_PROCESSING } from "./daraja.ts";
import type { DarajaClient, StkQueryResult } from "./daraja.ts";
import { CallbackError, parseCallback } from "./callback.ts";
import type { StkCallback } from "./callback.ts";
import { maskPhone, normalisePhone, PhoneError } from "./phone.ts";
import type { Payment, Settlement, Status, Store } from "./store.ts";

export class ValidationError extends Error {}

export class ConflictError extends Error {
  readonly payment: Payment;
  constructor(message: string, payment: Payment) {
    super(message);
    this.payment = payment;
  }
}

export class PushFailed extends Error {
  readonly payment: Payment;
  constructor(message: string, payment: Payment) {
    super(message);
    this.payment = payment;
  }
}

/** What a customer is told when a push got no answer. Also used by the status page while the payment is held. */
export const UNANSWERED =
  "M-Pesa didn't answer in time, so we can't tell whether the request reached your phone. If a prompt appears, you can pay it. Don't start another payment for a few minutes.";

export type Logger = (message: string) => void;

/** What each STK result code means for the payment. Anything not listed is a failure. */
export function statusFor(resultCode: number): Exclude<Status, "pending" | "review"> {
  if (resultCode === 0) return "paid";
  if (resultCode === 1032) return "cancelled"; // The customer cancelled the prompt.
  if (resultCode === 1037 || resultCode === 1019) return "timed_out"; // Phone unreachable, or the prompt expired.
  return "failed"; // 1: not enough money, 2001: wrong PIN, and the rest.
}

export interface StartInput {
  phone: string;
  amount: unknown;
  accountReference?: string | undefined;
  description?: string | undefined;
  idempotencyKey?: string | undefined;
}

const REFERENCE = /^[A-Za-z0-9][A-Za-z0-9 #._-]*$/;
/** How long after a push to stop a second one to the same phone. Daraja refuses it anyway while a prompt is open. */
const OPEN_PROMPT_SECONDS = 120;
/** How long to wait for the callback before asking Daraja. Callbacks normally come within seconds. */
const QUERY_AFTER_SECONDS = 30;
/** How long a callback for a push Daraja never answered can still be matched to its payment. */
const ORPHAN_SECONDS = 600;

export class PaymentService {
  readonly #store: Store;
  readonly #daraja: DarajaClient;
  readonly #config: Config;
  readonly #log: Logger;
  readonly #now: () => Date;
  #reconciling = false;

  constructor(store: Store, daraja: DarajaClient, config: Config, log: Logger = () => {}, now: () => Date = () => new Date()) {
    this.#store = store;
    this.#daraja = daraja;
    this.#config = config;
    this.#log = log;
    this.#now = now;
  }

  get(id: string): Payment | undefined {
    return this.#store.get(id);
  }

  async start(input: StartInput): Promise<Payment> {
    const key = input.idempotencyKey?.trim();
    if (key) {
      if (key.length > 200) throw new ValidationError("The Idempotency-Key header is too long.");
      const earlier = this.#store.byIdempotencyKey(key);
      if (earlier) return earlier; // A retried request gets the payment it already started, not a second prompt.
    }

    let phone: string;
    try {
      phone = normalisePhone(String(input.phone ?? ""));
    } catch (error) {
      if (error instanceof PhoneError) throw new ValidationError(error.message);
      throw error;
    }
    const amount = typeof input.amount === "string" && input.amount.trim() ? Number(input.amount) : input.amount;
    const { minAmount, maxAmount } = this.#config;
    if (typeof amount !== "number" || !Number.isInteger(amount) || amount < minAmount || amount > maxAmount) {
      throw new ValidationError(`The amount must be a whole number of shillings from ${minAmount} to ${maxAmount.toLocaleString("en-KE")}.`);
    }
    const accountReference = (input.accountReference ?? "").trim() || "Payment";
    if (accountReference.length > 12 || !REFERENCE.test(accountReference)) {
      throw new ValidationError("The account reference must be 1 to 12 letters, digits, spaces or # . _ -.");
    }
    const description = (input.description ?? "").trim() || "Payment";
    if (description.length > 13 || !REFERENCE.test(description)) {
      throw new ValidationError("The description must be 1 to 13 letters, digits, spaces or # . _ -.");
    }

    const open = this.#store.openForPhone(phone, new Date(this.#now().getTime() - OPEN_PROMPT_SECONDS * 1000));
    if (open) {
      throw new ConflictError("This phone already has a payment prompt open. Finish or cancel it, then try again.", open);
    }

    const payment = this.#store.create({ phone, amount, accountReference, description, idempotencyKey: key });
    try {
      const accepted = await this.#daraja.stkPush({ phone, amount, accountReference, description, callbackUrl: callbackUrl(this.#config) });
      this.#store.accepted(payment.id, accepted.checkoutRequestId, accepted.merchantRequestId);
      this.#log(`push sent: payment ${payment.id}, KES ${amount} to ${maskPhone(phone)}, ${accepted.checkoutRequestId}`);
      return this.#store.get(payment.id)!;
    } catch (error) {
      if (error instanceof NoAnswerError) {
        // The prompt may be on the customer's phone right now. Calling this "failed" would invite them to pay twice,
        // so it's held, and a callback that turns up for it is matched in #findUnanswered.
        this.#store.settle(payment.id, { status: "review", settledBy: "push", note: `${error.message}. A prompt may or may not have been sent.` });
        this.#log(`push unanswered: payment ${payment.id}, ${maskPhone(phone)}: ${error.message}`);
        throw new PushFailed(UNANSWERED, this.#store.get(payment.id)!);
      }
      const busy = error instanceof DarajaError && error.code === STILL_PROCESSING;
      const message = busy
        ? "This phone already has an M-Pesa prompt open. Finish or cancel it, then try again."
        : error instanceof DarajaError
          ? `M-Pesa didn't accept the request: ${error.message}`
          : "We couldn't reach M-Pesa, so no prompt was sent. Try again."; // It failed while getting a token.
      this.#store.settle(payment.id, { status: "failed", settledBy: "push", note: String((error as Error).message ?? error) });
      this.#log(`push failed: payment ${payment.id}, ${maskPhone(phone)}: ${(error as Error).message}`);
      throw new PushFailed(message, this.#store.get(payment.id)!);
    }
  }

  /**
   * Handles one callback. The caller has already checked the secret in the URL. Returns what happened, for the
   * log; the caller acknowledges every callback to Safaricom regardless, so it doesn't retry.
   */
  async handleCallback(raw: string, remoteIp: string): Promise<string> {
    let parsed: StkCallback | undefined;
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      body = undefined;
    }
    try {
      parsed = parseCallback(body);
    } catch (error) {
      if (!(error instanceof CallbackError)) throw error;
    }
    const logId = this.#store.logCallback(raw.slice(0, 20_000), remoteIp, parsed?.checkoutRequestId ?? null);
    const outcome = parsed ? await this.#settleFromCallback(parsed) : "not an STK callback";
    this.#store.callbackOutcome(logId, outcome);
    this.#log(`callback ${logId} from ${remoteIp}: ${outcome}`);
    return outcome;
  }

  /**
   * A callback with an id we've never seen can belong to a push whose answer was lost, or is still on its way. It's
   * matched only if exactly one such payment fits, by phone, amount and time, and then goes through every check a
   * normal callback does.
   */
  #findUnanswered(cb: StkCallback): Payment | undefined {
    if (cb.resultCode !== 0 || cb.phone === null || cb.amount === null) return undefined;
    const since = new Date(this.#now().getTime() - ORPHAN_SECONDS * 1000);
    const fits = this.#store.unanswered(cb.phone, cb.amount, since);
    if (fits.length !== 1) return undefined;
    return this.#store.adopt(fits[0]!.id, cb.checkoutRequestId, cb.merchantRequestId);
  }

  async #settleFromCallback(cb: StkCallback): Promise<string> {
    const payment = this.#store.byCheckoutId(cb.checkoutRequestId) ?? this.#findUnanswered(cb);
    if (!payment) return "unknown payment";
    if (payment.status !== "pending") return `already ${payment.status}`;

    if (cb.resultCode !== 0) {
      const status = statusFor(cb.resultCode);
      this.#store.settle(payment.id, { status, settledBy: "callback", resultCode: cb.resultCode, resultDesc: cb.resultDesc });
      return status;
    }

    const paid: Settlement = {
      status: "paid",
      settledBy: "callback",
      resultCode: 0,
      resultDesc: cb.resultDesc,
      receipt: cb.receipt,
      paidAmount: cb.amount,
      paidPhone: cb.phone,
      transactionTime: cb.transactionTime,
    };
    // A callback that says "paid" for a different amount than we asked for is held for a person to look at.
    if (cb.amount !== payment.amount) {
      const ok = this.#store.settle(payment.id, { ...paid, status: "review", note: `The callback says KES ${cb.amount ?? "nothing"} was paid, not KES ${payment.amount}.` });
      return ok ? "held for review: amount differs" : "already settled";
    }
    if (!cb.receipt) {
      const ok = this.#store.settle(payment.id, { ...paid, status: "review", note: "The callback says paid but has no M-Pesa receipt number." });
      return ok ? "held for review: no receipt" : "already settled";
    }
    if (!this.#config.verifyCallbacks) {
      return this.#store.settle(payment.id, paid) ? "paid" : "already settled";
    }

    // Daraja's callbacks aren't signed, so before trusting "paid" we ask Daraja directly. A forged callback
    // can't make Daraja's own status query agree.
    let check: StkQueryResult;
    try {
      check = await this.#daraja.stkQuery(cb.checkoutRequestId);
    } catch (error) {
      const ok = this.#store.settle(payment.id, { ...paid, status: "review", note: `Couldn't confirm with Daraja's status query: ${(error as Error).message}` });
      return ok ? "held for review: couldn't confirm" : "already settled";
    }
    if (check.state === "done" && check.resultCode === 0) {
      return this.#store.settle(payment.id, { ...paid, note: "Confirmed by Daraja's status query." }) ? "paid, confirmed" : "already settled";
    }
    const said = check.state === "pending" ? "still pending" : `${check.resultCode} (${check.resultDesc})`;
    const ok = this.#store.settle(payment.id, { ...paid, status: "review", note: `The callback says paid, but Daraja's status query says ${said}.` });
    return ok ? "held for review: status query disagrees" : "already settled";
  }

  /**
   * Settles payments whose callback hasn't come: asks Daraja about each, and marks prompts that have been open
   * longer than PROMPT_TIMEOUT_SECONDS as timed out. A query never overrides a callback: it only ever settles
   * payments that are still pending.
   */
  async reconcile(): Promise<{ checked: number; settled: number }> {
    if (this.#reconciling) return { checked: 0, settled: 0 };
    this.#reconciling = true;
    let checked = 0;
    let settled = 0;
    try {
      const now = this.#now().getTime();
      for (const payment of this.#store.pendingBefore(new Date(now - QUERY_AFTER_SECONDS * 1000))) {
        checked++;
        const age = (now - Date.parse(payment.createdAt)) / 1000;
        let result: StkQueryResult;
        try {
          result = await this.#daraja.stkQuery(payment.checkoutRequestId!);
        } catch (error) {
          this.#log(`status query failed for payment ${payment.id}: ${(error as Error).message}`);
          // If Daraja can't tell us for a long time, stop guessing and hand it to a person.
          if (age > this.#config.promptTimeoutSeconds * 10 &&
            this.#store.settle(payment.id, { status: "review", settledBy: "query", note: `No callback, and Daraja's status query kept failing: ${(error as Error).message}` })) {
            settled++;
          }
          continue;
        }
        if (result.state === "done") {
          const status = statusFor(result.resultCode);
          const note = status === "paid" ? "Settled by Daraja's status query, so there is no receipt number: only the callback carries it." : null;
          if (this.#store.settle(payment.id, { status, settledBy: "query", resultCode: result.resultCode, resultDesc: result.resultDesc, note })) settled++;
        } else if (age > this.#config.promptTimeoutSeconds) {
          if (this.#store.settle(payment.id, { status: "timed_out", settledBy: "timeout", note: `Still pending after ${this.#config.promptTimeoutSeconds} seconds.` })) settled++;
        }
      }
    } finally {
      this.#reconciling = false;
    }
    if (settled) this.#log(`reconcile: checked ${checked}, settled ${settled}`);
    return { checked, settled };
  }
}
