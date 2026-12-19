import type { AddressInfo } from "node:net";
import { loadConfig } from "../src/config.ts";
import type { Config } from "../src/config.ts";
import { DarajaClient } from "../src/daraja.ts";
import { FakeDaraja } from "../src/fake-daraja.ts";
import type { FakeOptions } from "../src/fake-daraja.ts";
import { PaymentService } from "../src/payments.ts";
import { createApp } from "../src/server.ts";
import type { ServerOptions } from "../src/server.ts";
import { Store } from "../src/store.ts";

export const SANDBOX = { shortcode: "174379", passkey: "bfb279f9aa9bdbcf158e97dd71a467cd2e0c893059b10f78e6b72ada1ed2c919" };
export const SECRET = "test-callback-secret-0123456789abcdefABCDEF";
export const PHONE = "254708374149";

export interface Harness {
  fake: FakeDaraja;
  config: Config;
  store: Store;
  service: PaymentService;
  url: string;
  logs: string[];
  /** Moves the shared clock forward. Network timing stays real; only the payment logic's idea of "now" moves. */
  advance(seconds: number): void;
  pay(body?: Record<string, unknown>, headers?: Record<string, string>): Promise<{ status: number; body: Record<string, any> }>;
  status(id: string): Promise<Record<string, any>>;
  close(): Promise<void>;
}

export async function harness(env: Record<string, string> = {}, fakeOptions: Partial<FakeOptions> = {}, serverOptions: ServerOptions = {}): Promise<Harness> {
  const fake = new FakeDaraja({ consumerKey: "key", consumerSecret: "secret", ...SANDBOX, ...fakeOptions });
  const fakeUrl = await fake.start();
  let clock = Date.now();
  const now = (): Date => new Date(clock);
  const config = loadConfig({
    DARAJA_BASE_URL: fakeUrl,
    DARAJA_CONSUMER_KEY: "key",
    DARAJA_CONSUMER_SECRET: "secret",
    DARAJA_SHORTCODE: SANDBOX.shortcode,
    DARAJA_PASSKEY: SANDBOX.passkey,
    PUBLIC_URL: "http://127.0.0.1:1",
    CALLBACK_SECRET: SECRET,
    DATABASE_PATH: ":memory:",
    ...env,
  });
  const logs: string[] = [];
  const log = (message: string): void => void logs.push(message);
  const store = new Store(":memory:", now);
  const service = new PaymentService(store, new DarajaClient(config, { now: () => clock }), config, log, now);
  const server = createApp(service, config, { log, ...serverOptions });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  config.publicUrl = url; // The callback URL Daraja is given now points at this server.

  return {
    fake,
    config,
    store,
    service,
    url,
    logs,
    advance(seconds) {
      clock += seconds * 1000;
    },
    async pay(body = {}, headers = {}) {
      const response = await fetch(`${url}/payments`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ phone: "0708 374 149", amount: 1, accountReference: "Order1042", description: "Coffee", ...body }),
      });
      return { status: response.status, body: (await response.json()) as Record<string, any> };
    },
    async status(id) {
      return (await (await fetch(`${url}/payments/${id}`)).json()) as Record<string, any>;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fake.stop();
      store.close();
    },
  };
}

/** Waits until the check passes, for things that happen after the callback has been acknowledged. */
export async function eventually<T>(check: () => T | Promise<T>, timeoutMs = 2000): Promise<Exclude<T, false | null | undefined | "">> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value as Exclude<T, false | null | undefined | "">;
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw last ?? new Error("Timed out waiting.");
}

export function onlyPrompt(fake: FakeDaraja): string {
  const open = [...fake.prompts.values()].filter((p) => p.state === "open");
  if (open.length !== 1) throw new Error(`Expected one open prompt, found ${open.length}.`);
  return open[0]!.checkoutRequestId;
}
