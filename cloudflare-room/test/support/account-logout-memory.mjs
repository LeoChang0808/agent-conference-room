// Test only: the in-memory account tables with one logout transaction at a time.
import { memoryRefreshDriver } from "./account-refresh-memory.mjs";

export function memoryLogoutDriver() {
  const driver = memoryRefreshDriver();
  let tail = Promise.resolve();
  return Object.assign(driver, {
    store: () => ({
      revoke({ environment, tokenHash }, decide) {
        const next = tail.then(async () => {
          const rows = await driver.dump();
          const s = rows.account_sessions?.find(row => row.environment === environment && row.token_hash === tokenHash);
          const a = s && rows.accounts.find(row => row.environment === environment && row.account_id === s.account_id);
          const { value, revokeAt } = decide({
            session: s ? { accountId: s.account_id, expiresAt: s.expires_at, idleExpiresAt: s.idle_expires_at,
              revokedAt: s.revoked_at } : null,
            account: a ? { revokedAt: a.revoked_at } : null,
            csrfHash: s ? s.csrf_hash : null,
          });
          if (revokeAt !== null) {
            await driver.update("account_sessions", { environment, token_hash: tokenHash }, { revoked_at: revokeAt });
          }
          return value;
        });
        tail = next.catch(() => {});
        return next;
      },
    }),
  });
}
