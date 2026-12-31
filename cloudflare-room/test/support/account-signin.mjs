// Test only: a server-side verifier that knows only the proofs it issued, and
// synthetic digests. It stands where Google or Email verification would.
import { createHash, randomBytes } from "node:crypto";
import { NOW } from "../contracts/account-read-cases.mjs";

export const sha = value => createHash("sha256").update("synthetic-test-only:" + value).digest("hex");
export const POLICY = Object.freeze({ stock: 3, window: 4, windowMs: 3_600_000 });

export function syntheticVerifier() {
  const issued = new Map();
  return {
    /** An opaque handle for one verified identity. The client sees only this. */
    issue(subject, { provider = "google", expiresAt = NOW + 60_000, priorTokenHash = null, ...extra } = {}) {
      const proof = randomBytes(32).toString("base64url");
      issued.set(proof, { provider, issuer: provider === "google" ? "https://accounts.google.com" : "email", subject,
        proofHash: sha(proof), expiresAt, priorTokenHash, ...extra });
      return proof;
    },
    verify: async proof => issued.get(proof) ?? null,
  };
}
/** Fresh token and CSRF digests for one sign-in attempt. */
export const digests = name => ({ tokenHash: sha("token:" + name), csrfHash: sha("csrf:" + name) });
