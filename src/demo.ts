/**
 * The whole flow on your own machine, with no Safaricom account: the fake Daraja plays M-Pesa, and the checkout
 * page shows a pretend phone where you answer the prompt.
 *
 *   npm run demo        then open http://localhost:3000
 */
import { randomBytes } from "node:crypto";
import { loadConfig } from "./config.ts";
import { DarajaClient } from "./daraja.ts";
import { FakeDaraja } from "./fake-daraja.ts";
import { PaymentService } from "./payments.ts";
import { createApp } from "./server.ts";
import { Store } from "./store.ts";

const port = Number(process.env["PORT"] ?? 3000);
const fakePort = Number(process.env["FAKE_DARAJA_PORT"] ?? 4001);
// Safaricom's published sandbox shortcode and passkey; the consumer key and secret are made up for the fake.
const sandbox = { shortcode: "174379", passkey: "bfb279f9aa9bdbcf158e97dd71a467cd2e0c893059b10f78e6b72ada1ed2c919" };
const log = (message: string): void => console.log(`  ${message}`);

let secret = randomBytes(32).toString("base64url");
while (/exe|cmd|sql|query|mpesa|safaricom/i.test(secret)) secret = randomBytes(32).toString("base64url");

const fake = new FakeDaraja({ consumerKey: "demo-key", consumerSecret: "demo-secret", ...sandbox });
const fakeUrl = await fake.start(fakePort);

const config = loadConfig({
  DARAJA_BASE_URL: fakeUrl,
  DARAJA_CONSUMER_KEY: "demo-key",
  DARAJA_CONSUMER_SECRET: "demo-secret",
  DARAJA_SHORTCODE: sandbox.shortcode,
  DARAJA_PASSKEY: sandbox.passkey,
  PUBLIC_URL: `http://127.0.0.1:${port}`,
  CALLBACK_SECRET: secret,
  VERIFY_CALLBACKS: "true",
  DATABASE_PATH: ":memory:",
  PORT: String(port),
  PROMPT_TIMEOUT_SECONDS: "60",
  RECONCILE_EVERY_SECONDS: "5",
});
const store = new Store(config.databasePath);
const service = new PaymentService(store, new DarajaClient(config), config, log);
const server = createApp(service, config, { log, demoPhoneUrl: fakeUrl, paymentsPerMinute: 30 });
const timer = setInterval(() => void service.reconcile().catch(() => {}), config.reconcileEverySeconds * 1000);

server.listen(port, () => {
  console.log(`\nDemo running. Open http://localhost:${port}\n`);
  console.log(`  The fake Daraja is at ${fakeUrl}; nothing leaves your machine.`);
  console.log("  Press Ctrl+C to stop.\n");
});

process.on("SIGINT", () => {
  clearInterval(timer);
  server.close();
  void fake.stop().then(() => process.exit(0));
});
