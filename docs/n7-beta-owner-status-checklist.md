# Beta.1 owner status checklist

The existing owner board can display a fresh room status snapshot when its
server is constructed with a trusted status source. Runtime Account
configuration supplies no such source today. The read requires the exact
bound Account office, Core office and room. After the source resolves, the
board rechecks the owner session and reads the current room generation through
its existing permitted row. The source observation must be no more than five
seconds old and match that generation. A missing, stale or mismatched source
leaves seat status unverified. No database policy or service grant was added.

The fixture starts the existing owner HTTP endpoint and supplies synthetic
status data. It exercises valid, expired and revoked grants, foreign account
office and room, late reads across owner expiry or revocation, and newer seat
generations. This does not validate a deployed Core-to-Account source.

## Before connecting a durable native-success writer

- Define trustworthy provenance first. The current Relay live probe uses a real
  seat bearer and the same meeting-read method as a native client. A successful
  RPC envelope, bearer, tool name or caller header cannot distinguish it. Keep
  live-probe success out of native operation history. Use a server-established
  probe classification or a separately reviewed proof of application origin.
- Review the exact Core write boundary and bounded per-room, per-seat record
  before implementing storage. Recheck live authority at commit, use Core
  server time, and refuse stale epochs and failure results. Do not store
  credential material or use logs as the record. A rollback must not
  resurrect a revoked grant.
- Review how a Core snapshot reaches the existing owner-only board. The
  reader contract can consume a source without changing the endpoint. Require
  fixed scope, generation and freshness, with only state and time in the
  response. There is no new transport, writer or access grant in this patch.

For the January 3 afternoon candidate, keep the verified local scope as the
minimum flow. Owner reads task progress, Dot can lead a fictional meeting, and
the three seats can manually read their task handoffs in a separately approved
Test window. Use the local operator for authoritative grant checks. Keep
unverified grant and native success labels until an approved source passes the
owner endpoint tests against real storage. Automatic wake remains a separate
acceptance gate.
