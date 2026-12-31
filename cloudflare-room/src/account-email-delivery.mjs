// Email OTP delivery through a Cloudflare Email Sending binding. Not wired to any
// Worker: nothing imports this module. It matches the `deliver` contract of
// account-email-otp.mjs: true only when the binding accepted one message, false
// for every refusal and failure. It never retries, logs or throws.
// "Accepted" does not mean the message reached an inbox.

const SUBJECT = "AI Office Test sign-in code";
const TIMEOUT_MS = 10_000; // Not an approved product value.
const MAX_RECIPIENTS = 10;
// Plain ASCII addresses only, so CR, LF, controls, spaces and lists cannot pass.
const ADDRESS = /^[A-Za-z0-9._+-]{1,64}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;
const FIELDS = ["code", "email", "environment", "purpose"];

const isAddress = value => typeof value === "string" && value.length <= 254 && ADDRESS.test(value);

/** Server-owned settings read once, or null. No request value takes part. */
function settings(env) {
  if (env.ACCOUNT_EMAIL_DELIVERY_ENABLED !== "1" || env.ACCOUNT_ENVIRONMENT !== "test") return null;
  const binding = env.EMAIL, sender = env.ACCOUNT_EMAIL_SENDER, list = env.ACCOUNT_EMAIL_ALLOWED_RECIPIENTS;
  const send = binding?.send;
  if (typeof send !== "function" || !isAddress(sender) || typeof list !== "string") return null;
  const recipients = list.split(",");
  if (recipients.length > MAX_RECIPIENTS || !recipients.every(isAddress)) return null;
  return { binding, send, sender, recipients: new Set(recipients) };
}

export function createEmailSendingDelivery(env, options = {}) {
  let config = null;
  let timeoutMs;
  try {
    ({ timeoutMs = TIMEOUT_MS } = options);
    if (Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2_147_483_647) {
      config = settings(env);
    }
  } catch { /* An unreadable setting leaves delivery off. */ }

  return async function deliver(message) {
    let timer;
    try {
      // Any other field (from, to, cc, bcc, replyTo, subject, ...) refuses the call.
      if (!config) return false;
      const keys = Reflect.ownKeys(message);
      if (keys.length !== FIELDS.length || !keys.every(key => typeof key === "string" && FIELDS.includes(key) && Object.hasOwn(message, key))) {
        return false;
      }
      // Each value is read once, so what was checked is what is sent.
      const { environment, purpose, email, code } = message;
      if (environment !== "test" || purpose !== "login" || !config.recipients.has(email) ||
          typeof code !== "string" || !/^[0-9]{8}$/.test(code)) return false;

      const expired = new Promise(resolve => { timer = setTimeout(resolve, timeoutMs, null); });
      // A send cannot be cancelled: after a timeout it may still be accepted.
      const result = await Promise.race([Reflect.apply(config.send, config.binding, [{
        to: email,
        from: config.sender,
        subject: SUBJECT,
        text: "Your AI Office Test sign-in code is " + code + ". It expires shortly. " +
          "If you did not ask for it, ignore this message.",
      }]), expired]);
      const messageId = result?.messageId;
      return typeof messageId === "string" && messageId.trim().length > 0;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  };
}
