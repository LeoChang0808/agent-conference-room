// The seat operator's command surface, without any connection setup: the
// caller builds the operator for one server-chosen real-seat Test room and
// passes it in. Local terminal only; never mounted on HTTP or MCP.
//
// `issue` prints the bearer exactly once, on its own line, and nothing else
// ever prints or stores it. Errors print their code only.

const HOUR = 60 * 60 * 1000;
const SEATS = ["dot", "claude", "grok"];
const USAGE = "usage: init | status | issue <dot|claude|grok> <hours 1-24> | revoke <dot|claude|grok> | reconcile | reset-all";

// Deployment values only. The Worker validates the same pair in its standalone entry point.
export function testWindowCutoff(env) {
  const { AI_OFFICE_TEST_WINDOW: profile, AI_OFFICE_TEST_CUTOFF_MS: raw } = env;
  if (profile === undefined && raw === undefined) return undefined;
  if (profile !== "bounded" || typeof raw !== "string" || !/^[1-9][0-9]{12}$/.test(raw)) {
    throw Object.assign(new Error("Invalid Test window"), { code: "E_TEST_WINDOW" });
  }
  return Number(raw);
}

/** Returns the exit code: 0 done, 1 refused or failed, 2 usage. */
export async function runSeatOperatorCommand(args, { operator, stdout, stderr }) {
  const [command, seat, hours, ...extra] = args;
  const out = line => stdout.write(line + "\n");
  const usage = () => { stderr.write(USAGE + "\n"); return 2; };
  try {
    if (command === "init" && args.length === 1) out(JSON.stringify(await operator.init()));
    else if (command === "status" && args.length === 1) out(JSON.stringify(await operator.status()));
    else if (command === "issue" && SEATS.includes(seat) && /^(?:[1-9]|1[0-9]|2[0-4])$/.test(hours ?? "") && !extra.length) {
      const { bearer, expiresAt } = await operator.issue({ seat, ttlMs: Number(hours) * HOUR });
      out(`seat ${seat} expires ${new Date(expiresAt).toISOString()}`);
      out(`bearer ${bearer}`);
      out("This bearer is shown once and is not stored. Enter it in the seat's provider now.");
    } else if (command === "revoke" && SEATS.includes(seat) && args.length === 2) out(JSON.stringify(await operator.revoke({ seat })));
    else if (command === "reconcile" && args.length === 1) out(JSON.stringify(await operator.reconcile()));
    else if (command === "reset-all" && args.length === 1) out(JSON.stringify(await operator.resetAll()));
    else return usage();
    return 0;
  } catch (error) {
    stderr.write(`refused ${typeof error?.code === "string" && /^E_[A-Z_]+$/.test(error.code) ? error.code : "E_OPERATOR_FAILED"}\n`);
    return 1;
  }
}
