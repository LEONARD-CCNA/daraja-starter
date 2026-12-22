import { test } from "node:test";
import assert from "node:assert/strict";
import { callbackBody } from "../src/fake-daraja.ts";
import { eventually, harness, onlyPrompt, PHONE, SECRET } from "./helpers.ts";

async function postCallback(url: string, body: unknown, secret = SECRET): Promise<Response> {
  return fetch(`${url}/callbacks/stk/${secret}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

test("pay: prompt, PIN, callback, confirmed by a status query, paid with the receipt", async (t) => {
  const h = await harness({ VERIFY_CALLBACKS: "true" });
  t.after(() => h.close());
  const started = await h.pay();
  assert.equal(started.status, 201);
  assert.equal(started.body["status"], "pending");
  assert.equal(started.body["phone"], "254708***149");

  const checkout = onlyPrompt(h.fake);
  const ack = await h.fake.respond(checkout, "pay");
  assert.deepEqual(await ack!.json(), { ResultCode: 0, ResultDesc: "Accepted" });

  const paid = await eventually(async () => {
    const s = await h.status(started.body["id"]);
    return s["status"] === "paid" && s;
  });
  assert.equal(paid["receipt"], h.fake.prompts.get(checkout)!.receipt);
  const stored = h.store.get(started.body["id"])!;
  assert.equal(stored.settledBy, "callback");
  assert.equal(stored.paidAmount, 1);
  assert.equal(stored.paidPhone, PHONE);
  assert.equal(stored.note, "Confirmed by Daraja's status query.");
  assert.ok(h.fake.requests.some((r) => r.path === "/mpesa/stkpushquery/v1/query"));
});

test("cancel, wrong PIN, not enough money and an unreachable phone each settle the right way", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const expected = { cancel: "cancelled", "wrong-pin": "failed", insufficient: "failed", unreachable: "timed_out" } as const;
  const seen: Record<string, Record<string, any>> = {};
  for (const [action, status] of Object.entries(expected)) {
    const started = await h.pay();
    await h.fake.respond(onlyPrompt(h.fake), action as keyof typeof expected);
    seen[action] = await eventually(async () => {
      const s = await h.status(started.body["id"]);
      return s["status"] === status && s;
    });
  }
  // A failure tells the customer why, in Daraja's words; a cancellation needs no explanation.
  assert.equal(seen["insufficient"]!["detail"], "The balance is insufficient for the transaction.");
  assert.equal(seen["cancel"]!["detail"], null);
});

test("a callback that arrives twice settles the payment once", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const started = await h.pay();
  const checkout = onlyPrompt(h.fake);
  await h.fake.respond(checkout, "pay");
  await eventually(async () => (await h.status(started.body["id"]))["status"] === "paid");
  const again = await postCallback(h.url, callbackBody(h.fake.prompts.get(checkout)!));
  assert.equal(again.status, 200);
  await eventually(() => h.store.callbacks().length === 2 && h.store.callbacks()[1]!.outcome);
  assert.deepEqual(h.store.callbacks().map((c) => c.outcome), ["paid", "already paid"]);
});

test("a forged 'paid' callback is held for review when Daraja's own status query disagrees", async (t) => {
  const h = await harness({ VERIFY_CALLBACKS: "true" });
  t.after(() => h.close());
  const started = await h.pay();
  const prompt = h.fake.prompts.get(onlyPrompt(h.fake))!;
  // Someone who learned the callback URL claims the payment went through. The customer hasn't paid.
  await postCallback(h.url, callbackBody({ ...prompt, resultCode: 0, resultDesc: "ok", receipt: "FAKE123456" }));
  const held = await eventually(async () => {
    const s = await h.status(started.body["id"]);
    return s["status"] === "review" && s;
  });
  assert.equal(held["receipt"], "FAKE123456");
  assert.match(h.store.get(started.body["id"])!.note!, /status query says still pending/);
});

test("a callback for a different amount is held for review", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const started = await h.pay();
  await h.fake.respond(onlyPrompt(h.fake), "pay", { paidAmount: 10 });
  await eventually(async () => (await h.status(started.body["id"]))["status"] === "review");
  assert.match(h.store.get(started.body["id"])!.note!, /KES 10 was paid, not KES 1/);
});

test("a wrong callback secret gets a 404 and nothing is recorded", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  await h.pay();
  const response = await postCallback(h.url, { Body: { stkCallback: {} } }, "wrong-secret-0123456789abcdefABCDEF0123");
  assert.equal(response.status, 404);
  assert.equal(h.store.callbacks().length, 0);
});

test("with an IP allowlist, callbacks from other addresses are refused", async (t) => {
  const h = await harness({ CALLBACK_ALLOWED_IPS: "196.201.214.0/24" });
  t.after(() => h.close());
  const started = await h.pay();
  const response = await h.fake.respond(onlyPrompt(h.fake), "pay");
  assert.equal(response!.status, 403);
  assert.equal((await h.status(started.body["id"]))["status"], "pending");
});

test("rubbish posted to the callback URL is kept and acknowledged, and changes nothing", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const response = await fetch(`${h.url}/callbacks/stk/${SECRET}`, { method: "POST", body: "not json" });
  assert.equal(response.status, 200);
  await eventually(() => h.store.callbacks()[0]?.outcome === "not an STK callback");
});

test("lost callback: the status query settles the payment, without a receipt", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const started = await h.pay();
  await h.fake.respond(onlyPrompt(h.fake), "pay", { sendCallback: false });
  assert.deepEqual(await h.service.reconcile(), { checked: 0, settled: 0 }); // Too soon: the callback may still come.
  h.advance(31);
  assert.deepEqual(await h.service.reconcile(), { checked: 1, settled: 1 });
  const stored = h.store.get(started.body["id"])!;
  assert.equal(stored.status, "paid");
  assert.equal(stored.settledBy, "query");
  assert.equal(stored.receipt, null);
});

test("an abandoned prompt is marked timed out once PROMPT_TIMEOUT_SECONDS has passed", async (t) => {
  const h = await harness({ PROMPT_TIMEOUT_SECONDS: "180" });
  t.after(() => h.close());
  const started = await h.pay();
  h.advance(60);
  await h.service.reconcile();
  assert.equal(h.store.get(started.body["id"])!.status, "pending");
  h.advance(121);
  await h.service.reconcile();
  assert.equal(h.store.get(started.body["id"])!.status, "timed_out");
  assert.equal(h.store.get(started.body["id"])!.settledBy, "timeout");
});

test("a status query never overrides a callback, even one the sandbox's query would contradict", async (t) => {
  const h = await harness(); // The sandbox default: callbacks aren't confirmed by query.
  t.after(() => h.close());
  h.fake.queryAlwaysFails = true;
  const started = await h.pay();
  await h.fake.respond(onlyPrompt(h.fake), "pay");
  await eventually(async () => (await h.status(started.body["id"]))["status"] === "paid");
  h.advance(600);
  await h.service.reconcile();
  assert.equal(h.store.get(started.body["id"])!.status, "paid");
});

test("a retried request with the same Idempotency-Key gets the same payment, not a second prompt", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const first = await h.pay({}, { "Idempotency-Key": "order-1042-attempt-1" });
  const second = await h.pay({}, { "Idempotency-Key": "order-1042-attempt-1" });
  assert.equal(second.body["id"], first.body["id"]);
  assert.equal(h.fake.prompts.size, 1);
});

test("a second payment to a phone with a prompt open is refused before it reaches Daraja", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const first = await h.pay();
  const second = await h.pay({ phone: "+254 708 374 149" });
  assert.equal(second.status, 409);
  assert.equal(second.body["payment"]["id"], first.body["id"]);
  assert.equal(h.fake.prompts.size, 1);
});

test("if Daraja says a prompt is still open on the phone, the customer is told plainly", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  await h.pay();
  h.advance(121); // Past our own check; the fake still has the prompt open.
  const second = await h.pay();
  assert.equal(second.status, 502);
  assert.match(second.body["error"], /already has an M-Pesa prompt open/);
  assert.equal(second.body["payment"]["status"], "failed");
});

test("bad input is refused with a message a customer can act on", async (t) => {
  const h = await harness({}, {}, { paymentsPerMinute: 50 }); // Refused requests count towards the limit too.
  t.after(() => h.close());
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ phone: "0812345678" }, /Kenyan mobile number/],
    [{ amount: 0 }, /whole number of shillings from 1/],
    [{ amount: 1.5 }, /whole number/],
    [{ amount: "abc" }, /whole number/],
    [{ amount: 250_001 }, /250,000/],
    [{ accountReference: "much-too-long-reference" }, /1 to 12/],
    [{ description: "<script>" }, /1 to 13/],
  ];
  for (const [body, message] of cases) {
    const response = await h.pay(body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.match(response.body["error"], message);
  }
  assert.equal(h.fake.prompts.size, 0);
});

test("no more than five payment requests a minute from one address", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const statuses: number[] = [];
  for (let i = 0; i < 6; i++) statuses.push((await h.pay({ phone: `07120000${String(i).padStart(2, "0")}` })).status);
  assert.deepEqual(statuses, [201, 201, 201, 201, 201, 429]);
});

test("the checkout page is sent with a strict content security policy", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const response = await fetch(h.url);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-security-policy")!, /default-src 'self'/);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal((await fetch(`${h.url}/payments/not-a-real-id`)).status, 404);
});

test("a push with no answer never says 'no payment was taken', and its late callback still settles it", async (t) => {
  const h = await harness({ VERIFY_CALLBACKS: "true" });
  t.after(() => h.close());
  h.fake.dropAnswers = 1;
  const started = await h.pay();
  assert.equal(started.status, 502);
  assert.match(started.body["error"], /can't tell whether the request reached your phone/);
  const id = started.body["payment"]["id"] as string;
  assert.equal(started.body["payment"]["status"], "review");
  assert.equal((await h.pay()).status, 409, "a second prompt could charge the customer twice");

  await h.fake.respond(onlyPrompt(h.fake), "pay");
  const paid = await eventually(async () => {
    const s = await h.status(id);
    return s["status"] === "paid" && s;
  });
  assert.match(paid["receipt"], /^[A-Z0-9]{10}$/);
});

test("a callback for an unknown prompt isn't matched to a payment it doesn't fit", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  h.fake.dropAnswers = 1;
  const { body } = await h.pay({ amount: 5 });
  await h.fake.respond(onlyPrompt(h.fake), "pay", { paidAmount: 4 });
  await eventually(() => h.store.callbacks()[0]?.outcome === "unknown payment");
  assert.equal((await h.status(body["payment"]["id"]))["status"], "review");
});

test("a callback that beats Daraja's own answer to the push is matched", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const p = h.store.create({ phone: PHONE, amount: 7, accountReference: "A", description: "B" }); // sent, not yet answered
  const outcome = await h.service.handleCallback(JSON.stringify({ Body: { stkCallback: {
    MerchantRequestID: "m-1", CheckoutRequestID: "ws_CO_early", ResultCode: 0, ResultDesc: "ok",
    CallbackMetadata: { Item: [{ Name: "Amount", Value: 7 }, { Name: "MpesaReceiptNumber", Value: "TLK0000001" },
      { Name: "PhoneNumber", Value: Number(PHONE) }] } } } }), "127.0.0.1");
  assert.equal(outcome, "paid");
  h.store.accepted(p.id, "ws_CO_early", "m-1"); // the answer arrives afterwards
  assert.equal(h.store.get(p.id)!.status, "paid");
});

test("if no token could be fetched, no prompt was sent and trying again is safe", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  await h.fake.stop();
  const { status, body } = await h.pay();
  assert.equal(status, 502);
  assert.match(body["error"], /no prompt was sent/);
  assert.equal(body["payment"]["status"], "failed");
});
