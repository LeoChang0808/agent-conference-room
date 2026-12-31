// Test only: the in-memory account tables with one transaction at a time.
import { memoryDriver } from "./account-read-memory.mjs";

export function memoryRefreshDriver() {
  const driver = memoryDriver();
  let tail = Promise.resolve();
  const session = async tokenHash => (await driver.dump()).account_sessions
    ?.find(row => row.environment === "test" && row.token_hash === tokenHash) ?? null;
  return Object.assign(driver, {
    session,
    store: () => ({
      transact(query, decide) {
        const next = tail.then(async () => {
          const { value, idleExpiresAt } = decide(await driver.source(0).read(query));
          if (idleExpiresAt !== null) {
            await driver.update("account_sessions", { environment: query.environment, token_hash: query.tokenHash },
              { idle_expires_at: idleExpiresAt });
          }
          return value;
        });
        tail = next.catch(() => {});
        return next;
      },
    }),
  });
}
