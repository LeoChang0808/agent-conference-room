# N: owner task-request intake — HTTP contract (v1)

N1 core/DB and N2 UI contract. Source base: `40855bf`.
Changes to this contract require matching backend, UI and integration tests.

## Off by default

- Server option: `createPortableAccountServer({ ..., taskRequests })`. Without it, both routes below answer 404 `{"error":"not_found"}`.
  It mounts only beside the real-seat Test board (`testSeatBoard`), like the owner claim.
- Runtime flag: `AI_OFFICE_ACCOUNT_TASK_REQUESTS`, `"false"` in compose.json; only exactly `"true"` mounts it, and only when both
  reviewed SQL functions are in their exact shape (otherwise the Account service refuses to start: `E_TASK_REQUESTS_UNAVAILABLE`).
- UI flag: the server passes `taskRequests: true` to `accountUi(path, enabled, options)` only when the routes are mounted.
  N2 owns `account-ui.mjs`; N1 adds only that one option in `portable-account-server.mjs` and does not edit `account-ui.mjs`.

## Auth (same as the existing board and logout)

- Cookie `__Host-office-account-test` (session). Owner role, unrevoked membership in the server's Account office, live
  unrevoked session and account, and the office bound to this server's real-seat room: all checked inside one SQL function call.
- Exact `Origin` (`http://127.0.0.1:<port>`) on POST; Fetch Metadata, when sent, must be a same-origin `fetch()`:
  `Sec-Fetch-Site: same-origin`, `Sec-Fetch-Dest: empty`, `Sec-Fetch-Mode: cors|same-origin`, no `Sec-Fetch-User`.
- CSRF on POST: header `X-Account-CSRF: <value of the __Host-office-csrf-test cookie>` (the page reads that cookie; it is not HttpOnly).
  The server sends only its SHA-256 to the database, which compares it with the session's.

## GET /api/task-requests

No body, no query string. Lists this owner's requests in this room, newest first, at most 20.

- 200 `{"available":true,"requests":[Request...],"truncated":false,"checkedAt":"<ISO time>"}`
- 401 `{"available":false}` — no cookie, expired/revoked session, not the owner, another office or room, function missing
- 403 `{"error":"forbidden"}` — wrong Origin or Fetch Metadata
- 503 `{"available":false}` — storage trouble or load

`Request` = `{"requestId":"<uuid>","requestKey":"<client key>","title":"…","description":"…","status":"pending","createdAt":"<ISO time>"}`

## POST /api/task-requests

Headers: `Content-Type: application/json`, `X-Account-CSRF`, exact `Origin`. Body (at most 8192 bytes, exactly these keys):

```json
{ "requestKey": "<16-64 chars A-Z a-z 0-9 _ ->", "title": "<1-120 characters>", "description": "<0-2000 characters>" }
```

- `requestKey`: made by the client once per intended request (e.g. 24 random bytes, base64url) and reused on retry.
- `title`: no control characters, no leading or trailing whitespace. `description`: no control characters except `\n`.
  Lengths count Unicode code points. The server does not trim or rewrite; anything else is 400.

Answers:

- 201 `{"requestId":"<uuid>","status":"pending","createdAt":"<ISO time>","replayed":false}` — created
- 200 same shape with `"replayed":true` — the same key with the same title and description was already accepted (no new row)
- 409 `{"error":"conflict"}` — the same key was used with a different title or description
- 429 `{"error":"limit"}` — this room already has 50 pending requests
- 400 `{"error":"invalid_request"}` — body shape, lengths, characters, content type
- 401 `{"error":"unauthenticated"}` — every session, role, room or CSRF-value refusal (one answer, nothing more is told)
- 403 `{"error":"forbidden"}` — missing/wrong Origin, Fetch Metadata, or missing/malformed `X-Account-CSRF` header
- 404 `{"error":"not_found"}` — feature off; 405 `{"error":"method_not_allowed"}` with `Allow: GET, POST`
- 503 `{"error":"unavailable"}` — storage trouble, timeout or load; the outcome may be unknown, so retry with the same `requestKey`

## Status values

- `pending` — the only status N1 ever writes. Nothing starts: no provider call, no grant, no seat assignment.
- Reserved for the later Dot-leadership package (not written by N1; the UI may show them if present later):
  `triaged`, `assigned`, `in_progress`, `completed`, `accepted`, `declined`, `withdrawn`.

## Not in this contract

- No assignment, seat choice or priority from the owner. Dot reads pending requests later through its own reviewed path;
  it never acts as the owner.
- Progress and completion come from the existing real-seat board (`GET /test-seat/board`: tasks and events). N1 does not
  link a request to a board task yet; that link comes with the Dot package.

## Validation and boundaries (2027-01-01)

- N1/N2 remain disabled by default. Isolated Docker with PG17, no host ports, internal networks only: synthetic owner claim 204, request create 201, same-key retry 200 (same request), changed-body conflict 409, wrong CSRF 401, wrong Origin 403, list 200, board zero tasks, logout 204, revoked list 401.
- PG17 pg/minimal integration passed; session expiry rechecked after authority lock acquisition. UI validates a successful receipt before clearing a retry key. Full Node 712 pass, 1 gated, 0 fail.
- The pending request is not a provider task. N3 Dot-only triage and linkage, M real connector wiring and provider callback verification remain separate release gates. This does not update or enable the live read-only 18880 preview.
