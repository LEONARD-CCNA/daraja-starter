/**
 * Payments and the raw callbacks behind them, in SQLite (Node's built-in node:sqlite).
 *
 * A payment only ever leaves "pending" once: every settling UPDATE says WHERE status = 'pending', so a callback
 * that arrives twice, or a callback racing a status query, can't settle the same payment two ways.
 */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

export type Status = "pending" | "paid" | "failed" | "cancelled" | "timed_out" | "review";
export type SettledBy = "push" | "callback" | "query" | "timeout";

export interface Payment {
  id: string;
  checkoutRequestId: string | null;
  merchantRequestId: string | null;
  phone: string;
  amount: number;
  accountReference: string;
  description: string;
  status: Status;
  resultCode: number | null;
  resultDesc: string | null;
  receipt: string | null;
  paidAmount: number | null;
  paidPhone: string | null;
  transactionTime: string | null;
  settledBy: SettledBy | null;
  note: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Settlement {
  status: Exclude<Status, "pending">;
  settledBy: SettledBy;
  resultCode?: number | null;
  resultDesc?: string | null;
  receipt?: string | null;
  paidAmount?: number | null;
  paidPhone?: string | null;
  transactionTime?: string | null;
  note?: string | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS payments (
  id                  TEXT PRIMARY KEY,
  idempotency_key     TEXT UNIQUE,
  checkout_request_id TEXT UNIQUE,
  merchant_request_id TEXT,
  phone               TEXT NOT NULL,
  amount              INTEGER NOT NULL CHECK (amount > 0),
  account_reference   TEXT NOT NULL,
  description         TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending', 'paid', 'failed', 'cancelled', 'timed_out', 'review')),
  result_code         INTEGER,
  result_desc         TEXT,
  receipt             TEXT UNIQUE,
  paid_amount         INTEGER,
  paid_phone          TEXT,
  transaction_time    TEXT,
  settled_by          TEXT CHECK (settled_by IN ('push', 'callback', 'query', 'timeout')),
  note                TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS payments_pending ON payments (status, created_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS payments_phone ON payments (phone, created_at);

CREATE TABLE IF NOT EXISTS callbacks (
  id                  INTEGER PRIMARY KEY,
  received_at         TEXT NOT NULL,
  checkout_request_id TEXT,
  remote_ip           TEXT,
  body                TEXT NOT NULL,
  outcome             TEXT
);
`;

/** A push that Daraja never answered: held for review, with no CheckoutRequestID to look it up by. */
const UNANSWERED = "status = 'review' AND settled_by = 'push' AND checkout_request_id IS NULL";

type Row = Record<string, string | number | null>;

function toPayment(row: Row): Payment {
  return {
    id: String(row["id"]),
    checkoutRequestId: (row["checkout_request_id"] as string | null) ?? null,
    merchantRequestId: (row["merchant_request_id"] as string | null) ?? null,
    phone: String(row["phone"]),
    amount: Number(row["amount"]),
    accountReference: String(row["account_reference"]),
    description: String(row["description"]),
    status: row["status"] as Status,
    resultCode: row["result_code"] === null ? null : Number(row["result_code"]),
    resultDesc: (row["result_desc"] as string | null) ?? null,
    receipt: (row["receipt"] as string | null) ?? null,
    paidAmount: row["paid_amount"] === null ? null : Number(row["paid_amount"]),
    paidPhone: (row["paid_phone"] as string | null) ?? null,
    transactionTime: (row["transaction_time"] as string | null) ?? null,
    settledBy: (row["settled_by"] as SettledBy | null) ?? null,
    note: (row["note"] as string | null) ?? null,
    createdAt: String(row["created_at"]),
    updatedAt: String(row["updated_at"]),
  };
}

export class Store {
  readonly #db: DatabaseSync;
  readonly #now: () => Date;

  constructor(path: string, now: () => Date = () => new Date()) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    this.#db.exec(SCHEMA);
    this.#now = now;
  }

  close(): void {
    this.#db.close();
  }

  #stamp(): string {
    return this.#now().toISOString();
  }

  create(input: { phone: string; amount: number; accountReference: string; description: string; idempotencyKey?: string | undefined }): Payment {
    const id = randomUUID();
    const now = this.#stamp();
    this.#db
      .prepare(
        `INSERT INTO payments (id, idempotency_key, phone, amount, account_reference, description, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.idempotencyKey ?? null, input.phone, input.amount, input.accountReference, input.description, now, now);
    return this.get(id)!;
  }

  /** Records what Daraja said when it accepted the push. */
  accepted(id: string, checkoutRequestId: string, merchantRequestId: string): void {
    this.#db
      .prepare("UPDATE payments SET checkout_request_id = ?, merchant_request_id = ?, updated_at = ? WHERE id = ?")
      .run(checkoutRequestId, merchantRequestId, this.#stamp(), id);
  }

  get(id: string): Payment | undefined {
    const row = this.#db.prepare("SELECT * FROM payments WHERE id = ?").get(id) as Row | undefined;
    return row ? toPayment(row) : undefined;
  }

  byCheckoutId(checkoutRequestId: string): Payment | undefined {
    const row = this.#db.prepare("SELECT * FROM payments WHERE checkout_request_id = ?").get(checkoutRequestId) as Row | undefined;
    return row ? toPayment(row) : undefined;
  }

  byIdempotencyKey(key: string): Payment | undefined {
    const row = this.#db.prepare("SELECT * FROM payments WHERE idempotency_key = ?").get(key) as Row | undefined;
    return row ? toPayment(row) : undefined;
  }

  /** The newest payment still waiting on this phone since the given time, if any. */
  openForPhone(phone: string, since: Date): Payment | undefined {
    const row = this.#db
      .prepare(`SELECT * FROM payments WHERE phone = ? AND (status = 'pending' OR (${UNANSWERED})) AND created_at >= ? ORDER BY created_at DESC LIMIT 1`)
      .get(phone, since.toISOString()) as Row | undefined;
    return row ? toPayment(row) : undefined;
  }

  /** Payments to this phone for this amount that Daraja hasn't answered for, so no CheckoutRequestID is known yet. */
  unanswered(phone: string, amount: number, since: Date): Payment[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM payments WHERE phone = ? AND amount = ? AND created_at >= ?
           AND ((${UNANSWERED}) OR (status = 'pending' AND checkout_request_id IS NULL))`,
      )
      .all(phone, amount, since.toISOString()) as Row[];
    return rows.map(toPayment);
  }

  /** Gives an unanswered payment the ids its callback came with, and makes it pending again so it can be settled. */
  adopt(id: string, checkoutRequestId: string, merchantRequestId: string): Payment | undefined {
    const result = this.#db
      .prepare(
        `UPDATE payments SET status = 'pending', settled_by = NULL, note = NULL, checkout_request_id = ?,
           merchant_request_id = ?, updated_at = ?
         WHERE id = ? AND ((${UNANSWERED}) OR (status = 'pending' AND checkout_request_id IS NULL))`,
      )
      .run(checkoutRequestId, merchantRequestId, this.#stamp(), id);
    return Number(result.changes) === 1 ? this.get(id) : undefined;
  }

  /** Pending payments that Daraja accepted before the given time: candidates for a status query. */
  pendingBefore(before: Date, limit = 50): Payment[] {
    const rows = this.#db
      .prepare(
        "SELECT * FROM payments WHERE status = 'pending' AND checkout_request_id IS NOT NULL AND created_at < ? ORDER BY created_at LIMIT ?",
      )
      .all(before.toISOString(), limit) as Row[];
    return rows.map(toPayment);
  }

  /** Settles a pending payment. Returns false, changing nothing, if it had already been settled. */
  settle(id: string, s: Settlement): boolean {
    const result = this.#db
      .prepare(
        `UPDATE payments SET status = ?, settled_by = ?, result_code = ?, result_desc = ?, receipt = ?, paid_amount = ?,
           paid_phone = ?, transaction_time = ?, note = ?, updated_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(
        s.status,
        s.settledBy,
        s.resultCode ?? null,
        s.resultDesc ?? null,
        s.receipt ?? null,
        s.paidAmount ?? null,
        s.paidPhone ?? null,
        s.transactionTime ?? null,
        s.note ?? null,
        this.#stamp(),
        id,
      );
    return Number(result.changes) === 1;
  }

  /** Keeps every callback exactly as it arrived, before anything is done with it. */
  logCallback(body: string, remoteIp: string, checkoutRequestId: string | null): number {
    const result = this.#db
      .prepare("INSERT INTO callbacks (received_at, checkout_request_id, remote_ip, body) VALUES (?, ?, ?, ?)")
      .run(this.#stamp(), checkoutRequestId, remoteIp, body);
    return Number(result.lastInsertRowid);
  }

  callbackOutcome(id: number, outcome: string): void {
    this.#db.prepare("UPDATE callbacks SET outcome = ? WHERE id = ?").run(outcome, id);
  }

  callbacks(): Array<{ id: number; checkoutRequestId: string | null; remoteIp: string; outcome: string | null }> {
    return (this.#db.prepare("SELECT id, checkout_request_id, remote_ip, outcome FROM callbacks ORDER BY id").all() as Row[]).map((r) => ({
      id: Number(r["id"]),
      checkoutRequestId: (r["checkout_request_id"] as string | null) ?? null,
      remoteIp: String(r["remote_ip"]),
      outcome: (r["outcome"] as string | null) ?? null,
    }));
  }
}
