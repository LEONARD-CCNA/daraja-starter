import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.ts";
import { DarajaClient, DarajaError } from "../src/daraja.ts";
import { FakeDaraja } from "../src/fake-daraja.ts";
import { PHONE, SANDBOX } from "./helpers.ts";

async function client(options: { tokenSeconds?: number } = {}) {
  const fake = new FakeDaraja({ consumerKey: "key", consumerSecret: "secret", ...SANDBOX, ...options });
  const baseUrl = await fake.start();
  let clock = Date.now();
  const config = loadConfig({
    DARAJA_BASE_URL: baseUrl,
    DARAJA_CONSUMER_KEY: "key",
    DARAJA_CONSUMER_SECRET: "secret",
    DARAJA_SHORTCODE: SANDBOX.shortcode,
    DARAJA_PASSKEY: SANDBOX.passkey,
    PUBLIC_URL: "http://127.0.0.1:9",
    CALLBACK_SECRET: "c".repeat(40),
  });
  const daraja = new DarajaClient(config, { now: () => clock });
  return { fake, daraja, config, advance: (s: number) => (clock += s * 1000) };
}

const push = { phone: PHONE, amount: 1, accountReference: "Order1042", description: "Coffee", callbackUrl: "http://127.0.0.1:9/callbacks/stk/x" };

test("one token serves many requests, even ones made at the same moment", async (t) => {
  const { fake, daraja } = await client();
  t.after(() => fake.stop());
  await Promise.all([daraja.token(), daraja.token(), daraja.token()]);
  await daraja.stkPush(push);
  assert.equal(fake.tokensIssued, 1);
});

test("a new token is fetched a minute before the old one expires", async (t) => {
  const { fake, daraja, advance } = await client();
  t.after(() => fake.stop());
  await daraja.token();
  advance(3599 - 61);
  await daraja.token();
  assert.equal(fake.tokensIssued, 1);
  advance(2);
  await daraja.token();
  assert.equal(fake.tokensIssued, 2);
});

test("a token Daraja refuses is replaced and the request retried once", async (t) => {
  const { fake, daraja } = await client();
  t.after(() => fake.stop());
  await daraja.token();
  fake.revokeNext = 1;
  const accepted = await daraja.stkPush(push);
  assert.match(accepted.checkoutRequestId, /^ws_CO_/);
  assert.equal(fake.tokensIssued, 2);
});

test("the push carries everything Daraja documents, with a password it accepts", async (t) => {
  const { fake, daraja } = await client();
  t.after(() => fake.stop());
  await daraja.stkPush(push);
  const sent = fake.requests.at(-1)!.body;
  assert.equal(sent["TransactionType"], "CustomerPayBillOnline");
  assert.equal(sent["PartyA"], PHONE);
  assert.equal(sent["PartyB"], "174379");
  assert.equal(sent["PhoneNumber"], PHONE);
  assert.equal(sent["CallBackURL"], push.callbackUrl);
  assert.match(String(sent["Timestamp"]), /^\d{14}$/);
});

test("wrong credentials and bad requests come back as DarajaError with Daraja's code", async (t) => {
  const { fake, config } = await client();
  t.after(() => fake.stop());
  const wrong = new DarajaClient({ ...config, consumerSecret: "nope" });
  await assert.rejects(wrong.token(), (e: DarajaError) => e instanceof DarajaError && e.code === "400.008.01");
  const daraja = new DarajaClient(config);
  await assert.rejects(daraja.stkPush({ ...push, accountReference: "far-too-long-ref" }), (e: DarajaError) => e.code === "400.002.02");
});

test("the status query says pending while the prompt is open, then how it ended", async (t) => {
  const { fake, daraja } = await client();
  t.after(() => fake.stop());
  const { checkoutRequestId } = await daraja.stkPush(push);
  assert.deepEqual(await daraja.stkQuery(checkoutRequestId), { state: "pending" });
  await fake.respond(checkoutRequestId, "cancel", { sendCallback: false });
  assert.deepEqual(await daraja.stkQuery(checkoutRequestId), { state: "done", resultCode: 1032, resultDesc: "Request cancelled by user" });
});

test("a second push to a phone with an open prompt is refused by Daraja", async (t) => {
  const { fake, daraja } = await client();
  t.after(() => fake.stop());
  await daraja.stkPush(push);
  await assert.rejects(daraja.stkPush(push), (e: DarajaError) => e.code === "500.001.1001");
});
