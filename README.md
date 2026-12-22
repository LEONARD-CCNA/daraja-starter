# daraja-starter

A small, careful starting point for taking M-Pesa payments through Safaricom's Daraja API. It sends the STK Push
(M-Pesa Express) prompt, trusts a callback only after checking it, and still settles payments whose callback never
arrives. TypeScript on Node 22, with no dependencies beyond Node itself: `node:http`, `fetch` and `node:sqlite`.

![A checkout laid out like a till receipt, waiting for the customer's PIN, beside a pretend phone showing the payment prompt](docs/waiting.png)

Try it without a Safaricom account: `npm run demo` runs the whole flow on your machine, with a fake Daraja playing
M-Pesa and a pretend phone on the page where you answer the prompt.

## Why

Most STK Push examples stop at "send the request, print the callback". The hard parts come after:

- **The callback isn't signed.** Daraja posts plain JSON to your URL, with no signature to check. Anyone who learns
  the URL can post "paid".
- **The callback can get lost.** If your server is down or slow when Safaricom calls, the customer has paid and you
  never hear about it.
- **Requests get retried.** A customer taps Pay twice, or their connection drops and the page resends, and they get
  two prompts.
- **Prompts get abandoned.** The customer walks away and the payment sits at "pending" for ever.

This handles each of those, in about 1,200 lines of TypeScript, not counting the fake Daraja and the demo.

## How it works

```text
checkout page ──POST /payments──▶ server ──STK push──▶ Daraja ──prompt──▶ customer's phone
      │                              ▲                     │
      │ polls GET /payments/:id      │ callback            │ customer enters PIN
      └──────────────────────────────┤◀────────────────────┘
                                     │
                         every 15 s: status query for payments
                         still pending 30 s on (lost callbacks)
```

1. **Start.** `POST /payments` checks the phone number (any common way of typing it), the amount, the account
   reference (12 characters at most) and the description (13 at most), saves the payment as pending and sends the
   push. An `Idempotency-Key` header makes a resent request return the same payment instead of a second prompt,
   and a phone that already has a prompt open can't be sent another. If Daraja doesn't answer the push, the prompt
   may still have gone out, so the customer isn't told to try again: the payment is held in `review`, a second prompt
   is refused for two minutes, and a callback that turns up is matched to it by phone, amount and time.
2. **Callback.** The callback URL carries a long random secret; a wrong one gets a 404. The raw body is written to
   the database before anything else, then Safaricom gets its acknowledgement at once so it doesn't retry. Then the
   payment it names is settled, once: a second copy of the same callback changes nothing.
3. **Trust, after checking.** A "paid" callback is held for review if the amount differs from what was asked or the
   receipt number is missing. In production it is also confirmed with Daraja's own status query before it counts.
   A forged callback can't make Daraja's query agree.
4. **Reconcile.** Payments still pending 30 seconds after the push are checked with the status query, which settles
   the ones whose callback was lost. A prompt nobody answers is marked timed out after three minutes.

| Status | Meaning |
|---|---|
| `pending` | The prompt is on the customer's phone. |
| `paid` | Paid, with the M-Pesa receipt number (unless only the status query saw it). |
| `cancelled` | The customer cancelled the prompt. |
| `timed_out` | The phone couldn't be reached, or nobody answered in time. |
| `failed` | Wrong PIN, not enough money, or Daraja refused the request. |
| `review` | Something didn't add up: money may have moved, so a person should check. |

## Security

- **No secrets in code.** Keys come from the environment, checked at start-up with a message that says exactly
  what to fix. `.env` is ignored by git.
- **The callback URL is a secret.** At least 32 random characters, compared in constant time.
- **Callbacks are confirmed, not believed.** `VERIFY_CALLBACKS` asks Daraja whether each "paid" really happened.
  It is on by default in production and off in the sandbox, because developers have found the sandbox's status
  query reporting successful payments as failed. Either way, a status query only ever settles payments that are
  still pending: it never overturns a callback.
- **Optional IP allowlist.** `CALLBACK_ALLOWED_IPS` takes addresses and IPv4 blocks. Safaricom doesn't publish an
  official list, so it's off until you've confirmed yours with Safaricom support or your own logs.
- **No prompt spam.** Anyone can type any phone number into a checkout, so payment requests are limited to five a
  minute per address and one open prompt per phone.
- **Logs don't hold phone numbers.** They show `254712***678`, and the checkout page never sees full numbers or
  raw result codes.
- **Daraja's URL rules are checked at start-up.** Safaricom's documentation says not to use words like M-PESA,
  Safaricom, exe, cmd, SQL or query in callback URLs. The check covers the random secret too, where `sql` or `exe`
  can turn up by chance.

## Run it

You need Node 22.18 or newer.

```bash
npm install          # only TypeScript and Node's types, for the typecheck
npm run demo         # the whole flow with a fake Daraja: open http://localhost:3000
npm test             # 45 tests, no network
npm run typecheck
```

### Against Safaricom's sandbox

1. Create an app on [developer.safaricom.co.ke](https://developer.safaricom.co.ke) and copy its consumer key and
   secret.
2. `cp .env.example .env` and fill it in. The sandbox shortcode `174379` and its passkey are already there.
3. Safaricom has to reach your callback URL, so put the server on the internet: a small VPS, or a tunnel while
   developing. Set `PUBLIC_URL` to that address.
4. `npm start`, open the page, and pay with the sandbox test number from the Daraja portal.

### Going live

- Set `DARAJA_ENV=production`, your own shortcode and the passkey Safaricom emails you, and an https `PUBLIC_URL`.
  Safaricom's documentation says not to use tunnelling services for production URLs.
- For a till, use `DARAJA_TRANSACTION_TYPE=CustomerBuyGoodsOnline` with the till number in `DARAJA_PARTY_B`.
- Run behind a reverse proxy with `TRUST_PROXY=true`, and back up `data/payments.db`.
- Look at payments in `review` every day. They are the ones where money may have moved but something didn't match.

## API

```http
POST /payments
Content-Type: application/json
Idempotency-Key: order-1042-attempt-1

{ "phone": "0712 345 678", "amount": 1, "accountReference": "Order1042", "description": "Coffee" }
```

Returns `201` with the payment, `400` with a message for the customer if the input is wrong, `409` if the phone
already has a prompt open, `429` after five requests in a minute, and `502` if Daraja refused the push or didn't answer it.

```http
GET /payments/{id}
```

```json
{
  "id": "6a60754f-70d2-4546-b7d5-f1379ba668fc",
  "status": "paid",
  "message": "Payment received. Thank you.",
  "amount": 1,
  "phone": "254708***149",
  "receipt": "GNRDBE1JPX"
}
```

`POST /callbacks/stk/{secret}` is for Safaricom, and `GET /health` is for uptime checks.

## How it's built

```text
src/
  config.ts       settings from the environment, checked once at start-up
  phone.ts        Kenyan phone numbers to 2547XXXXXXXX, and masking for logs
  daraja.ts       the Daraja client: token cache, STK push, status query, Daraja's error codes
  callback.ts     reading Safaricom's callback JSON
  store.ts        payments and raw callbacks in SQLite; a payment leaves "pending" exactly once
  payments.ts     start, settle from a callback, reconcile lost callbacks and abandoned prompts
  server.ts       the HTTP API, the callback endpoint, the rate limit and security headers
  fake-daraja.ts  a local stand-in for Daraja and the customer's phone, for tests and the demo
  main.ts         npm start
  demo.ts         npm run demo
public/           the checkout page: plain HTML, CSS and JavaScript, no build step
```

TypeScript runs directly through Node's type stripping, so there's no build step, and `tsc` checks the types in
CI. Every settling update says `WHERE status = 'pending'`, which is what makes duplicate callbacks, and callbacks
racing a status query, harmless.

## Tests

`npm test` runs 45 tests against the fake Daraja, with no network and no Safaricom account:

- the STK password matches the example in Safaricom's documentation, and the timestamp is Nairobi time
- one token shared by concurrent requests, renewed before it expires, replaced when Daraja refuses it
- every way a prompt can end: paid, cancelled, wrong PIN, not enough money, unreachable, abandoned
- a duplicate callback, a forged one, one for the wrong amount, one with the wrong secret, one from an address
  outside the allowlist, and one that isn't JSON at all
- a push Daraja never answers: no second prompt, and its late callback finds the right payment
- a lost callback settled by the status query, and a status query that never overturns a callback
- idempotent retries, one open prompt per phone, the rate limit, and input a customer might get wrong
- settings that Daraja would reject, caught at start-up

CI runs the typecheck and the tests on Node 22 and 24, then starts the demo and pays through it.

## What I practised

- **Secure integration of a payment API**: unsigned webhooks, secrets in URLs, verifying with the source, and what
  to do when the money and the records disagree.
- **Reliability**: idempotency, exactly-once state changes in SQL, and reconciliation for lost messages.
- **Network programming**: HTTP from scratch on `node:http`, timeouts, retries, and status codes that mean something.
- **Testing**: a fake of the external service that checks requests the way the real one does, so tests can play
  every ending.

## Known limits

- Only STK Push and its status query. No C2B, B2C or reversals.
- The fake Daraja follows Safaricom's documentation, not every quirk of the real sandbox. Test against the sandbox
  before going live.
- When Daraja doesn't answer a push and the customer then cancels or ignores the prompt, the callback says nothing
  about whose it was, so the payment stays in `review` for a person to close.
- One server process: the rate limit lives in memory, and SQLite suits one machine.

## Licence

MIT. Not affiliated with Safaricom. M-Pesa and Daraja are Safaricom's names.
