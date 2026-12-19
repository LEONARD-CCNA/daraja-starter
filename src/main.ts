/** Starts the server and the reconcile loop from environment variables. See .env.example. */
import { ConfigError, loadConfig } from "./config.ts";
import { DarajaClient } from "./daraja.ts";
import { PaymentService } from "./payments.ts";
import { createApp } from "./server.ts";
import { Store } from "./store.ts";

const log = (message: string): void => console.log(`${new Date().toISOString()} ${message}`);

try {
  process.loadEnvFile?.(".env");
} catch {
  // No .env file: the settings come from the environment.
}

let config;
try {
  config = loadConfig();
} catch (error) {
  if (error instanceof ConfigError) {
    console.error(error.message);
    process.exit(1);
  }
  throw error;
}

const store = new Store(config.databasePath);
const service = new PaymentService(store, new DarajaClient(config), config, log);
const server = createApp(service, config, { log });

const timer = setInterval(() => {
  service.reconcile().catch((error: unknown) => log(`reconcile failed: ${(error as Error).message}`));
}, config.reconcileEverySeconds * 1000);

server.listen(config.port, () => {
  log(`listening on port ${config.port}, ${config.environment}, callbacks verified: ${config.verifyCallbacks ? "yes" : "no"}`);
});

function stop(): void {
  clearInterval(timer);
  server.close(() => {
    store.close();
    process.exit(0);
  });
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
