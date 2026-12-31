// Test only: an in-memory snapshot source with the key rules of the SQL schema.
export function memoryDriver() {
  let tables = {};
  const matches = (row, key) => Object.entries(key).every(([name, value]) => row[name] === value);
  const rows = table => tables[table] ??= [];
  const find = (table, key) => Object.values(key).includes(null) ? null : rows(table).find(row => matches(row, key)) ?? null;
  return {
    source: () => ({
      async read({ environment, tokenHash, officeId, roomId }) {
        const s = find("account_sessions", { environment, token_hash: tokenHash });
        const a = s && find("accounts", { environment, account_id: s.account_id });
        const m = s && find("account_memberships", { environment, office_id: officeId, account_id: s.account_id });
        const w = m && find("account_workspace_mappings", { environment, office_id: officeId });
        const p = w && find("account_room_projections", { environment, office_id: officeId, room_id: roomId });
        return structuredClone({
          session: s && { accountId: s.account_id, expiresAt: s.expires_at, idleExpiresAt: s.idle_expires_at,
            revokedAt: s.revoked_at },
          account: a && { revokedAt: a.revoked_at },
          membership: m && { role: m.role, revokedAt: m.revoked_at },
          mappedRoomId: w?.room_id ?? null,
          room: p && { title: p.title, status: p.status, revision: p.revision, synthetic: p.synthetic },
        });
      },
    }),
    async insert(table, row) { rows(table).push({ ...row }); },
    async update(table, key, changes) { Object.assign(find(table, key), changes); },
    async remove(table, key) { tables[table] = rows(table).filter(row => !matches(row, key)); },
    async dump() { return structuredClone(tables); },
    async restart() {},
    async reset() { tables = {}; },
  };
}
