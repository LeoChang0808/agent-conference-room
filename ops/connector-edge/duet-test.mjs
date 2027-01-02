// Separate Test entry point. The ordinary Edge and the direct Dot socket keep their transport.
import { main } from "./edge.mjs";
import { duetTransport } from "../../cloudflare-room/src/office-duet-sdk.mjs";

main(process.env, { duetTransport }).catch(() => {
  process.stderr.write("connector_edge_duet_test_refused\n");
  process.exit(1);
});
