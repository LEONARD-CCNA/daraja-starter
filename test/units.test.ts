import { test } from "node:test";
import assert from "node:assert/strict";
import { maskPhone, normalisePhone, PhoneError } from "../src/phone.ts";
import { darajaTimestamp, stkPassword } from "../src/daraja.ts";
import { bannedWord, ConfigError, loadConfig } from "../src/config.ts";
import { parseCallback, transactionTime, CallbackError } from "../src/callback.ts";
import { statusFor } from "../src/payments.ts";
import { ipAllowed, RateLimiter } from "../src/server.ts";
import { SANDBOX } from "./helpers.ts";

test("phone numbers typed any common way become 254XXXXXXXXX", () => {
  for (const typed of ["0712345678", "0712 345 678", "+254 712-345-678", "254712345678", "712345678", "(0712) 345.678"]) {
    assert.equal(normalisePhone(typed), "254712345678", typed);
  }
  assert.equal(normalisePhone("0110 123 456"), "254110123456");
});

test("numbers that aren't Kenyan mobiles are refused", () => {
  for (const typed of ["", "0812345678", "071234567", "07123456789", "+255712345678", "0712abc678", "020 1234567"]) {
    assert.throws(() => normalisePhone(typed), PhoneError, typed);
  }
});

test("logs show only part of a phone number", () => {
  assert.equal(maskPhone("254712345678"), "254712***678");
});

test("the timestamp is Nairobi time, three hours ahead of UTC", () => {
  assert.equal(darajaTimestamp(new Date("2021-06-28T06:24:08Z")), "20210628092408");
  assert.equal(darajaTimestamp(new Date("2026-12-31T22:30:00Z")), "20270101013000"); // Already new year in Nairobi.
});

test("the STK password matches the example in Safaricom's documentation", () => {
  // Safaricom's sample M-Pesa Express request: shortcode 174379, the sandbox passkey, Timestamp 20210628092408.
  const documented =
    "MTc0Mzc5YmZiMjc5ZjlhYTliZGJjZjE1OGU5N2RkNzFhNDY3Y2QyZTBjODkzMDU5YjEwZjc4ZTZiNzJhZGExZWQyYzkxOTIwMjEwNjI4MDkyNDA4";
  assert.equal(stkPassword(SANDBOX.shortcode, SANDBOX.passkey, "20210628092408"), documented);
});

const base = {
  DARAJA_CONSUMER_KEY: "key",
  DARAJA_CONSUMER_SECRET: "secret",
  DARAJA_SHORTCODE: "174379",
  DARAJA_PASSKEY: SANDBOX.passkey,
  PUBLIC_URL: "https://pay.example.co.ke",
  CALLBACK_SECRET: "a".repeat(40),
};

test("settings: every missing value is listed at once", () => {
  assert.throws(() => loadConfig({}), (error: Error) => {
    assert.ok(error instanceof ConfigError);
    for (const name of ["DARAJA_CONSUMER_KEY", "DARAJA_CONSUMER_SECRET", "DARAJA_SHORTCODE", "DARAJA_PASSKEY", "PUBLIC_URL", "CALLBACK_SECRET"]) {
      assert.match(error.message, new RegExp(name));
    }
    return true;
  });
});

test("settings: production needs https, the sandbox allows http", () => {
  assert.throws(() => loadConfig({ ...base, DARAJA_ENV: "production", PUBLIC_URL: "http://pay.example.co.ke" }), /https/);
  assert.equal(loadConfig({ ...base, PUBLIC_URL: "http://pay.example.co.ke" }).publicUrl, "http://pay.example.co.ke");
  assert.equal(loadConfig({ ...base, DARAJA_ENV: "production" }).baseUrl, "https://api.safaricom.co.ke");
});

test("settings: callback URLs with words Daraja rejects are caught, even inside the secret", () => {
  assert.equal(bannedWord("https://x.co.ke/callbacks/stk/abcSQLdef"), "sql");
  assert.throws(() => loadConfig({ ...base, CALLBACK_SECRET: "x".repeat(20) + "Exec" + "y".repeat(20) }), /exec/);
  assert.throws(() => loadConfig({ ...base, PUBLIC_URL: "https://mpesa.example.co.ke" }), /mpesa/);
});

test("settings: short or odd callback secrets are refused", () => {
  assert.throws(() => loadConfig({ ...base, CALLBACK_SECRET: "short" }), /at least 32/);
  assert.throws(() => loadConfig({ ...base, CALLBACK_SECRET: "a".repeat(31) + "/" }), /at least 32/);
});

test("settings: a till needs its till number", () => {
  assert.throws(() => loadConfig({ ...base, DARAJA_TRANSACTION_TYPE: "CustomerBuyGoodsOnline" }), /DARAJA_PARTY_B/);
  const till = loadConfig({ ...base, DARAJA_TRANSACTION_TYPE: "CustomerBuyGoodsOnline", DARAJA_PARTY_B: "5213451" });
  assert.equal(till.partyB, "5213451");
});

test("settings: callbacks are confirmed by status query in production and not in the sandbox, unless set", () => {
  assert.equal(loadConfig(base).verifyCallbacks, false);
  assert.equal(loadConfig({ ...base, DARAJA_ENV: "production" }).verifyCallbacks, true);
  assert.equal(loadConfig({ ...base, VERIFY_CALLBACKS: "true" }).verifyCallbacks, true);
});

const documentedSuccess = {
  Body: {
    stkCallback: {
      MerchantRequestID: "29115-34620561-1",
      CheckoutRequestID: "ws_CO_191220191020363925",
      ResultCode: 0,
      ResultDesc: "The service request is processed successfully.",
      CallbackMetadata: {
        Item: [
          { Name: "Amount", Value: 1.0 },
          { Name: "MpesaReceiptNumber", Value: "NLJ7RT61SV" },
          { Name: "TransactionDate", Value: 20191219102115 },
          { Name: "PhoneNumber", Value: 254708374149 },
        ],
      },
    },
  },
};

test("a successful callback is read in full", () => {
  assert.deepEqual(parseCallback(documentedSuccess), {
    merchantRequestId: "29115-34620561-1",
    checkoutRequestId: "ws_CO_191220191020363925",
    resultCode: 0,
    resultDesc: "The service request is processed successfully.",
    amount: 1,
    receipt: "NLJ7RT61SV",
    transactionTime: "2019-12-19T10:21:15+03:00",
    phone: "254708374149",
  });
});

test("a cancelled callback has no payment details", () => {
  const cb = parseCallback({ Body: { stkCallback: { MerchantRequestID: "1", CheckoutRequestID: "ws_CO_1", ResultCode: 1032, ResultDesc: "Request cancelled by user" } } });
  assert.equal(cb.resultCode, 1032);
  assert.equal(cb.receipt, null);
  assert.equal(cb.amount, null);
});

test("anything that isn't an STK callback is refused", () => {
  for (const body of [null, {}, { Body: {} }, { Body: { stkCallback: { ResultCode: 0 } } }, { Body: { stkCallback: { CheckoutRequestID: "x" } } }]) {
    assert.throws(() => parseCallback(body), CallbackError);
  }
  assert.equal(transactionTime("2019121910211"), null);
});

test("result codes map to what happened", () => {
  assert.equal(statusFor(0), "paid");
  assert.equal(statusFor(1032), "cancelled");
  assert.equal(statusFor(1037), "timed_out");
  assert.equal(statusFor(2001), "failed");
  assert.equal(statusFor(1), "failed");
});

test("IP allowlists take single addresses and IPv4 blocks", () => {
  const allowed = ["196.201.214.0/24", "10.0.0.7"];
  assert.ok(ipAllowed("196.201.214.200", allowed));
  assert.ok(ipAllowed("::ffff:196.201.214.9", allowed));
  assert.ok(ipAllowed("10.0.0.7", allowed));
  assert.ok(!ipAllowed("196.201.215.1", allowed));
  assert.ok(!ipAllowed("10.0.0.8", allowed));
  assert.ok(!ipAllowed("not-an-ip", allowed));
});

test("the rate limit allows a burst, then refuses until the window passes", () => {
  let now = 0;
  const limiter = new RateLimiter(2, 60_000, () => now);
  assert.deepEqual([limiter.allow("a"), limiter.allow("a"), limiter.allow("a"), limiter.allow("b")], [true, true, false, true]);
  now = 60_000;
  assert.ok(limiter.allow("a"));
});
