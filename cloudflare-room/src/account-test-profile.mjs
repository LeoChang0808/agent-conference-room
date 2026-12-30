// Configured Test is an explicit, separate entry. It cannot fall back to the
// local synthetic profile or infer its origin from a request.
export function resolveAccountTestProfile(env) {
  if (env.ACCOUNT_PROFILE !== "configured-test" || env.ACCOUNT_ENABLED !== "1" ||
      env.ACCOUNT_ENVIRONMENT !== "test" || env.ACCOUNT_LOCAL_FIXTURE !== undefined ||
      typeof env.ACCOUNT_DB?.prepare !== "function" || typeof env.ACCOUNT_DB?.batch !== "function" ||
      typeof env.ACCOUNT_GOOGLE_CLIENT_ID !== "string" ||
      !/^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(env.ACCOUNT_GOOGLE_CLIENT_ID) ||
      typeof env.ACCOUNT_GOOGLE_CLIENT_SECRET !== "string" ||
      !env.ACCOUNT_GOOGLE_CLIENT_SECRET.trim()) return null;

  try {
    const url = new URL(env.ACCOUNT_TEST_ORIGIN);
    if (url.protocol !== "https:" || url.origin !== env.ACCOUNT_TEST_ORIGIN ||
        url.hostname.endsWith(".invalid") || url.hostname === "localhost" ||
        url.hostname.endsWith(".localhost") || !url.hostname.includes(".")) return null;
    return { origin: url.origin, fixture: false };
  } catch {
    return null;
  }
}
