# nwfl-mensa-api

The gRPC API behind the NW Florida Mensa website.

## Ports

| Port  | Protocol | Serves |
|-------|----------|--------|
| 50051 | gRPC over h2c; Linkerd adds mTLS on the mesh hop | the RPC services and `grpc.health.v1.Health` |
| 8081  | plain HTTP/1.1 | `/healthz` (liveness, never touches Postgres) and `/readyz` (Postgres answers, not draining) |

The gRPC port speaks only the gRPC wire protocol. Only `application/grpc`
and `application/grpc+proto` get in; anything else, `+json` included, is
refused with 415 before Connect sees it, and Connect itself has the Connect
and gRPC-Web protocols switched off (`test/grpc/transport-rule.test.ts`).
HTTP/1.1 is not spoken on that port at all.

Bounds, so one caller cannot pin the pod's memory: 16 concurrent streams per
connection, 32 active streams across connections (more get
RESOURCE_EXHAUSTED), 4 MiB per message, and 10 s for a request body to
arrive before its stream is cancelled. A call refused before the
interceptors run still gets an access-log line (request id, method, code)
and a fixed `grpc-message` per code that never repeats the caller's input.

Request messages are never logged. The access log carries the method, the
outcome and the duration only, and an unexpected error reaches the caller as
INTERNAL with no text.

On SIGTERM the process drains: readiness flips to draining, the gRPC listener
stops accepting, open sessions get GOAWAY, and running calls have
`DRAIN_TIMEOUT_MS` (default 20 s) to finish before they are cancelled. If
Postgres hangs during the drain, closing the pool can hang too; a backstop
then exits with code 1, 5 s after the drain deadline and before the kubelet's
SIGKILL. That exit code is accepted: the pod is going away either way.

## The database connection

`DATABASE_URL`, or `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER` and
`PGPASSWORD`; `PGSSLMODE` and `PGSSLROOTCERT` say how it is encrypted
(`src/db/pool.ts`).

With `NODE_ENV=production`, which the image sets, the connection is verified:
`PGSSLMODE` must be `verify-full` and `PGSSLROOTCERT` a file that holds the
CA's certificate, and `DATABASE_URL` carries no `ssl` setting of its own. The
server, the PDF worker, the issue loader, the links command and the seed each
refuse to start otherwise and say so. Outside production `disable` and
`require` work too, for tests and local runs: to run the image against a plain
local database, pass `-e NODE_ENV=test`.

## Trace export

Off by default. The API always makes a span per call, so that log lines carry
a trace id; the spans go nowhere unless an endpoint is set
(`src/platform/telemetry.ts`).

| Variable | Meaning |
|----------|---------|
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | The OTLP gRPC collector for traces, as `http://host:port` (plain; the mesh adds mTLS) or `https://host:port`. Wins when both are set. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | The same, read when the traces one is unset or blank. |
| `OTEL_SDK_DISABLED` | `true`, in any case: export is off whatever the endpoint says. Spans are still made, for the trace ids in the log. |
| `OTEL_TRACES_EXPORTER` | Unset or `otlp`: as the endpoint says. Anything else, `none` included: off. |
| `SERVICE_VERSION` | Sent as `service.version` when set. |

Unset, empty or made only of characters that draw nothing means off: no span
processor, nothing sent. The first of the two that is set decides. A value
that is not a bare http or https URL (another scheme, a user, a path, a query,
a fragment, a hidden character) is refused with one warning at start,
`trace export refused: nothing is exported`, naming the variable and the
reason but not the value; the API then runs without export. A URL with no
port gets its scheme's (80 or 443). When export is on, one line at start says
`trace export on` with the endpoint; when a switch turned it off, one line
says `trace export off` and names the variable. The exporter library also reads the
other `OTEL_EXPORTER_OTLP_*` variables (headers, certificates, compression);
none is needed on the mesh.

Leave both unset until the receiver for this tenant exists on the app
cluster's gateway. Until then the image ships with export dark.

What is sent (`src/platform/span-redaction.ts`). No free text leaves: a mask
can spot an address or a number, never a name, so a text is sent only in a
fixed form that a sentence cannot have.

- Span name: only in the gRPC form `package.Service/Method`; anything else
  is sent as `span`.
- Status: the code. Never the message.
- Span attributes, three keys, each only with a value of its own kind:
  `rpc.system` (`grpc`), `rpc.method` (a method name in that same form) and
  `rpc.grpc.status_code` (a number, 0 to 16). Any other key is left out. To
  export a new attribute, add its key and a rule for its value there.
- Events: the name `exception`, or `event` for any other. Of the attributes
  only `exception.type`, as an identifier. No message and no stack trace.
- Scope: the tracer's name and version in an identifier form, else `scope`.
- Ids and flags only from a span context: no `tracestate`, no baggage, no
  link attributes.
- The resource is `service.name`, and `service.version` when it looks like a
  release or a commit id. No host name, no process or environment detail.
- What is kept still goes through the log redaction
  (`src/platform/shared.ts`) and, after percent-decoding and Unicode
  folding, has query strings, `token=` style pairs, anything around an at
  sign and runs of four or more digits masked.

Export never holds a call up. Ending a span puts it on a queue of 2,048;
batches of up to 512 go out every 5 s, each with a 5 s deadline. A full queue
drops the span; a collector that is down, slow or refusing costs that batch.
Nothing is retried. After three failed batches in a row the exporter is
replaced by a new one (a new gRPC client) and the old one is closed, since a
client can stay unusable after the collector recovers (seen with an answer
over the client's size limit). The new client may share the old one's
connection while that is still open, so a rebuild does not promise a new
connection. On shutdown the queue is flushed for at most 2 s, and one
line, `trace export stopped`, gives the counts: `accepted`, `exported`,
`dropped_queue_full`, `dropped_export_failed`, `dropped_at_shutdown`. It is a
warning when anything was dropped. A caller that sends `traceparent` with the
sampled flag off gets no exported span.

## Testing

    npm run lint && npm run typecheck && npm run test:coverage

Coverage is gated at 85 % lines, branches, functions and statements, per file
(`vitest.config.ts`).

The live suites need a throwaway Postgres. It is the image the site's cluster
runs, made with the cluster's locale (`scripts/live-pg.sh`, which also names
the live major in one place). Start one, run, then remove it by the id the
script printed:

    sh scripts/test-db.sh start > .testdb.env   # or anywhere outside the repo
    set -a; . ./.testdb.env; set +a
    npm run test:coverage
    sh scripts/test-db.sh stop "$NWFL_TEST_PG_CONTAINER"

Without `NWFL_TEST_DATABASE_URL` and `NWFL_TEST_PG_CONTAINER` the live suites
skip locally; with `CI=true` they fail instead. The migration suites run
`scripts/migrate.sh` inside that container (`docker exec`), against the repo
mounted read-only at `/repo`, each in a database of its own.

Run the tests with Node 24 (`.nvmrc`, as CI does). The PDF children start
`.ts` stand-ins with `--experimental-transform-types`, which a newer Node a
host may default to does not accept, so with another Node they fail to start.
The per-copy children also need util-linux `prlimit` and `choom` at
`/usr/bin` (Debian and Ubuntu ship both).

Mutants the BOXLABEL challengers ran that no test kills, accepted with the
reason:

- M18 (the gate's policy walk not rerun without quotes after a quote is
  found only in a label): equivalent. Every picture that walk refuses, the
  rules (`readRules`) refuse first; ten probes gave `rules` with and without
  it.
- Na4 (a label's font read from the page's own `/Resources`, not inherited):
  stricter only. It can take fewer labels out, never more.
- Nf3d (a box's path not required to end where it began): equivalent.
  PDFium's `h` adds a sixth segment, so an open path is still refused.
- R2b (a label op's font name looked up undecoded): equivalent. The label op
  admits only letters and digits, and no copy holding a name with `#` once
  decoded reaches the label check. The decode is pinned by `opFontName`'s
  own test.

## Secrets and fixtures

This repository's whole history is meant to be publishable.

- `npm install` (its `prepare` script; `npm run prepare` by hand) points git
  at the repository root's `.githooks`, whose pre-commit hook runs gitleaks
  over the staged changes and refuses a commit that adds a secret. CI and the
  Docker build install with `--ignore-scripts`, so they never touch git
  config. The root's `secrets` workflow runs it over every commit
  (`npm run secrets:scan` does the same locally). The version and image digest
  are pinned in the root's `scripts/gitleaks.sh`; a local gitleaks is used
  only if it is exactly that version, otherwise the image runs (Docker
  needed).
- Fixtures and tests use made-up people only: no real officer or member
  names, emails, phones or addresses. The root's `scripts/made-up-people.mjs`
  (run in CI and by `test/tooling/made-up-people.test.ts`) allows email
  addresses only at example domains or nwflorida.us role aliases, and phone
  numbers only in the fictional 555-01xx range, across the repository. A seed
  script takes its data from a path outside the repository, given as an
  argument.
- CI for this app is the root's `.github/workflows/api.yml`; it runs when
  `apps/api` changes. MT-06 (no FigureCollecting registry or token) is checked
  for the whole repository by the root's `scripts/no-fc-credentials.sh`.
- Commit only what you wrote or what carries a compatible open licence.
  `proto/grpc/health/v1/health.proto` is Apache-2.0 (header kept);
  `vendor/` holds fc-shared 1.7.0, MIT (its LICENSE is inside the tarball).

## Contract

A kind of piece the API does not know is on no list, page, search, issue or
officers' screen of it: the reads take only the kinds on one list
(`src/content/readable.ts` `LISTED_KINDS`), so rolling the API back past the
release that brought a kind shows nothing of it
(`test/content/unknown-kinds.test.ts`).

`proto/media/pictures/v1/picture_store.proto` is the picture store's contract,
vendored as agreed with its service: never edited here, and pinned by its hash
in `test/pictures/store-contract.test.ts`. The tests use a store in memory in
its place (`test/helpers/picture-store.ts`).

`PICTURE_STORE_ADDRESS` (`http://host:port`; the mesh adds mTLS) says where that
store answers. Without it the site shows no picture and takes none. The calls
that carry a picture have places of their own beside those of every other call
(`src/grpc/picture-calls.ts`). `ReadPicture` asks the database at every read
whether this reader may have the picture, and answers one they may not have like
one that does not exist.

`TakeDownPicture` takes one picture away from every reader at once and for good,
and its texts out of every version; who may, and for which reasons, is decided in
the database (`picture_take_down`). Its file is deleted in the store right after.
Whatever is still there is found by the nightly clearing
(`src/pictures/clearing.ts`), which this process runs from three in the morning
on, Central. The file of every removed or never used picture is deleted each
night. Then the store's list is compared with the database, and what the
database does not know is deleted on the third night. When the list cannot be
right, only the comparison stops, with one line at `error`, "the picture store
was not compared", and the reason in `why`: `list`, `strangers`, `missing` or
`shorter`. Then somebody has to look; with `strangers` the line says how many and
since which night.

`proto/nwfl/mensa/v1` holds the API: `EventService`, `ContentService`,
`MembershipService`, `NewsletterService`, `MembershipVerifierService`,
`PictureService` and `SearchService`. The
generated code under `src/gen` is committed; CI regenerates it and fails on a
diff. `test/proto/contract.test.ts` walks the generated descriptors and holds
the rules a handler cannot be trusted to keep:

- no RPC takes an audience from the caller except `ExportEdition`, and no
  read RPC takes a visibility filter;
- the membership number reaches only `ListPendingVerifications` (out),
  `SubmitSignup` (in), the approvers' `ListSignupRequests` and
  `ListRejectedSignups` (out) and the owner's `GetMyAccount` (out); no request
  takes it in to change it (`UpdateMyProfile` takes the two names only);
- no message has a phone, birthday or home-address field, and the membership
  messages have no free-text note.

Roll order (MEMBERS-PAGE): roll the API before a site that uses ListMembers'
`query` or `filter`, or a members-page call such as GetMember. An older API
ignores the two new fields, so it lists everyone (or, for RECHECK_DUE with
`recheck_due_only` sent too, everyone due), and answers a call it does not
have UNIMPLEMENTED.

## Callers, tokens and the audience

A bearer token is verified with jose against the JWKS of the client it names
(`src/auth/jwt.ts`), and the caller and audience come from it alone
(`src/auth/caller.ts`):

| Client | Env (issuer turns it on) | Caller | Reaches |
|---|---|---|---|
| `nwfl-site` | `SITE_OIDC_ISSUER`, `SITE_OIDC_AUDIENCE`, `SITE_OIDC_JWKS_URL`, `SITE_GROUP_PREFIX` | a user: officers by the `<prefix>officers` group, members by `member_account` | every service but the three below |
| `nwfl-agent` | `AGENT_OIDC_*`, `AGENT_SCOPE`, `AGENT_SUBJECT` | the newsletter agent | `NewsletterService` only |
| `nwfl-verifier` | `VERIFIER_OIDC_*`, `VERIFIER_SCOPE`, `VERIFIER_SUBJECT` | the membership verifier | `MembershipVerifierService` only |
| `nwfl-linkcheck` | `LINKCHECK_OIDC_*`, `LINKCHECK_SCOPE` (`links.check`), `LINKCHECK_SUBJECT` (`svc-nwfl-linkcheck`) | the link checker, at the officers' audience: addresses only | `LinkCheckService` only |

No token is public; a token that does not verify is refused. Member-level
reading comes from `member_account` on each call (AC6 b), not from the
token's groups; an account unverified for 13 months reads as public.
`src/auth/roles.ts` holds the own-office rule and the approver checks for the
write handlers. A call that arrived through the edge (its `l5d-client-id` is
in `EDGE_CLIENT_IDS`) reaches only the agent, verifier and link checker
services; the header never grants anything. Every client's audience must
differ from every other's, or the service refuses to start. With no issuer set, every token is refused.

One deployment serves one chapter (CF-ISO-0). A site token is this chapter's
only by its issuer and audience (`SITE_OIDC_ISSUER`, `SITE_OIDC_AUDIENCE`),
with no other audience beside ours. Its groups count only under
`SITE_GROUP_PREFIX` (default `nwfl-`; e.g. `mensa-nwfl-`), renamed to the
internal `nwfl-<role>` names the code and SQL use (`src/auth/groups.ts`); the
web takes the same variable. `TENANT` (default `nwflorida`) names the chapter
(`src/tenant.ts`). Both processes check it in the background. While the
database is down the API runs but reports not ready (`/readyz` shows
`tenant: unverified`) and the worker claims no job. Each failed attempt logs a
plain line and retries, waiting 1 s at first and doubling up to 15 s. Only a
positive mismatch (another tenant's row, no row, or several rows) logs the
reason and exits 1.

CHECK_ID_REQUIRED: each question `ListPendingVerifications` gives out has an
id (`check_id`, migration `0052`), and `ReportVerification` answers the question
it names (`src/membership/check-question.ts`). `on`, a report without one is
refused with INVALID_ARGUMENT, nothing is recorded and the sign-up is still
listed; the log line `a report without check_id is refused` counts them in
`refused_without_id`. Default off: a report without one is taken as before.
Any other value refuses to start; the start-up line `check_id_required` names
the state. The API is released first, then the membership verification service,
then the switch goes on; before a service without ids comes back, it goes off.

OFFICER-VERIFY: an officer power (officers, a seat, Admin, Webmaster,
membership approvers) needs member standing as well as its group once
`OFFICER_VERIFY=on` (default off; unset or empty is off; any other value
refuses to start). The caller gate (`src/auth/caller.ts`) then withholds every
power group from a holder without a chapter member's or an affiliate's
standing (`src/auth/standing-policy.ts`), so no role check and no SQL function
sees one. Either standing holds a power only once the membership check
confirmed the holder's number, last name and first name: a check that did not
confirm them (not found, an error, a duplicate claim) says nothing about them,
whatever it carried, and an approver's hand approval is no check. A holder who
is already approved asks for a fresh check from /account (`SubmitSignup`
again), and a confirmed guest member's tools open on the Admin's affiliate
grant. `CHAPTER_GROUP_NAME` (e.g. `Northwest Florida Mensa`, one of
`src/membership/local-groups.ts`; required when the switch is on, ignored
when off) tells a chapter member from a guest by the local group the
membership check reported, compared each time a standing is read
(`src/auth/standing.ts`): only the reported group is stored. Guests follow one
policy (`guestPolicy`): they read what members read, and hold no officer
power but by that grant. Every rule of the unit (the invite route for officers, the first
name, the hand-approval rule, guest approval, approval by the report) applies
only with the switch on; off, the API behaves as before. One startup line
names the mode.

Members-only content is filtered in one place (`src/content/tree.ts`,
`bodyFor` in `src/content/service.ts`): a members passage becomes a bare
placeholder with no text, length, link or image; a node the API cannot vouch
for, or a broken members marker, is treated as members-only. Anonymous reads
load `public_ast` only. `test/canary.test.ts` seeds a random token into every
members-only place, calls every read RPC anonymously, and fails if the token
appears; a read RPC without a canary request fails it too.

## The officers' writes

Every write is one transaction, audited in `audit_event`, and checked twice:
by the handler for a precise answer, and by the database (`0007`).

- **Content** (`src/content/workflow.ts`): a holder of the office creates,
  saves and marks ready ("Posting as" an office they hold; the Admin may post
  for any office, audited as such). Markup is parsed on save
  (`src/content/markup.ts`); a version with problems cannot be marked ready.
  "Mark ready" records the content hash (`src/content/hash.ts`), with website
  and newsletter on and email off by default. Approving and publishing are two
  steps (EDITOR A1, `0029`). A reviewer (any officer, the Admin or the
  Webmaster) approves only with the hash they saw, never a version they
  edited, except the Admin's break-glass with a written reason (`approve_self`
  in the history) or, under one approver, a publisher's own edit; and records
  the office they act for, one they hold. Approval derives the public tree and
  both search indexes and makes the version "approved, ready to publish"
  (`cleared`); nothing goes live. The Webmaster, or the Admin as backup,
  publishes it with the hash they saw: never their own break-glass or
  one-approver approval, and a taken-down item only when told to put it back.
  Publishing repoints the live version before superseding the old one. An
  edit, a send-back or a withdraw voids an approval waiting to be published.
  Withdraw is 410 at once; restore makes a draft that stays withdrawn until
  published.
- **The link gate** (EDITOR A3b, `src/content/link-gate.ts`, `0030`):
  `GetItemLinks` lists the working version's links (those in its text, and
  the web addresses of its office's upcoming events and their venues) with a
  hash of the list, for a reviewer or a holder of the item's office. The
  list is the one the reader's lens shows, and the hash is SHA-256 of the JSON
  array `[ready_at, pairs]`: the version's ready time in RFC 3339, UTC, to the
  microsecond (null for a draft), then the `[url, where]` pairs. A reviewer
  who did not edit a ready version answers each link yes or no with
  `ConfirmLinks`, sending the hash they read: a hash read before the list
  changed, or before the version was marked ready again, is refused. Each
  answer is stored at once, bound to the version's ready time, so any edit
  voids it. Approve is refused while a reviewer's latest answer on any link is
  no, or a link that needs a sign-in (Facebook and the like) has no yes. The
  refusal names or counts only links the caller's lens shows whole; any other
  is one sentence, "Some links that only officers can see need an officer's
  answer before this is approved.", with no URL and no count.
- **Events** (`src/events/writes.ts`): live on save. Venues by any officer,
  series by their host office, a one-off event by its owning office, and the
  Admin for any.
- **Editions** (`src/content/editions.ts`): the Editor or the Admin sets them
  up; the freeze moves one to proof and pins the live version of each
  approved newsletter item in it.
- Officers read drafts, ready items and each item's history.
- **Reopening a rejected sign-up** (REOPEN, `src/membership/service.ts`): the
  Admin or the Membership Officer (the `nwfl-office-membership` seat, not
  every membership approver), never on their own sign-up, lists the
  rejections that can be reopened and reopens one. The rejected row stays,
  marked reopened by whom and when; the account the rejection closed is
  deleted, so the person can sign up again, and
  both steps are audited. Not rejected, already reopened, or an account no
  longer closed is FAILED_PRECONDITION. Authentik is not touched: a rejection
  changes no group or account there. The list holds the latest 50 rejections,
  with no paging (`MAX_REJECTED_LISTED`); when it is full the site says
  "Showing the latest 50", so an older one is never hidden without a word.
- **A sign-up the check has not answered** (`src/membership/late-check.ts`,
  migration `0048`), while `OFFICER_VERIFY` is on: for its first 24 hours no
  one approves or grants it by hand (`awaiting_check`; FAILED_PRECONDITION);
  after that an approver may, with `confirmed_warning`. A report that arrives
  after such an approval is kept in `signup_late_check` and listed for the
  approvers (`late_checks`) until one of them has seen it
  (`MarkLateCheckSeen`). It changes neither the sign-up nor the account, and
  goes with the person's record. When the name was changed after the approval,
  the list says so (`name_changed`): the answer is about the name before.
  A report names the sign-up, not the question it answers. So while that first
  answer may still come, a fresh check is taken for the names of the sign-up
  only (`openQuestion`), and a report answers a fresh check only once the
  checker was given it (`givenSinceAsked`).
- **A decision is on what its card showed** (`src/membership/seen-card.ts`):
  each open sign-up is listed with `seen`, a digest of the whole card and of
  what its decision rests on. ApproveSignup, RejectSignup and GrantAffiliate
  send it back; it is compared under the sign-up's lock, and one that has
  changed since is refused (ABORTED), with nothing written. Without `seen` (an
  earlier site) all is as before, but an unanswered sign-up is then never
  approved or granted while `OFFICER_VERIFY` is on.
- **Erasing a sign-up record, and correcting a number** (PROFILE-ERASE,
  `src/membership/service.ts`, migration `0036`): the Admin alone, never on
  their own sign-up. `ListSignupRecords` lists the decided sign-ups not yet
  erased. `EraseSignup` erases a person's record when they ask: the display
  name, the email, the first and last name and the membership number of every
  decided sign-up of theirs, with what the membership check reported (the
  local group and the first-name answer, `0033`) and any fresh check. The
  check's outcome and date, the date and the decision stay, an approved
  member's account is removed with it, and a pending sign-up is decided first.
  `CorrectMembershipNumber` is the one way a stored number changes: the
  number is checked as at sign-up, and the reason is one of three fixed
  choices (typed wrong at sign-up, the member's card shows a different number,
  Mensa issued a new number), kept in the audit log as its code with who and
  when. There is no free text, so the log never holds a number or a name. A
  number already on another sign-up that is waiting or approved is refused.
- **Removing a member** (`RemoveMember`): the removal erases the first name,
  the last name, the membership number and what the check reported (the
  local group and the first-name answer, and any fresh check, `0033`) on
  every decided sign-up of the member, a reopened earlier one included, in
  the same statement (a trigger of
  `0036`), audited by each sign-up's id. A person removed while still waiting
  is rejected and keeps what was typed, until the Admin erases it on request.
  `0036` itself erased the members removed before it. Each erasure analyses
  the table again, so `pg_stats` holds no erased value (and since `0037`
  only a superuser is shown that table's statistics at all).
- **Earlier names** (NAME-HISTORY, `src/membership/name-history.ts`, migration
  `0047`): when a member changes their name, a trigger keeps the names before
  the change in `member_name_history`, in the same transaction, with whether
  the check had confirmed them (`signup_request.names_confirmed` says it of the
  names on file). The app role can only read the table. The Admin and the
  Membership Officer read it (`GetMember`, and the Admin's `ListSignupRecords`);
  where two sign-ups claim one number, every approver is told that the earlier
  name was changed after the check, and those two are told which name it
  confirmed. Both erasures empty it. The same names again change nothing, and a
  person makes at most five changes a day (RESOURCE_EXHAUSTED).

## Seeding the calendar and roster

    node dist/seed/cli.js /path/outside/the/repo/seed.json

The file holds offices, terms, business or virtual venues, series and
occurrences (`test/fixtures/seed.example.json` shows the shape with made-up
people). A path inside the repository is refused, as are a member's home and
any unknown field. It runs in one transaction, is idempotent, records each
row in `audit_event`, and prints counts only.

## Loading a newsletter issue

    node dist/load/cli.js -        # the bundle on stdin, never a path

One issue becomes one public DOCUMENT item, `Pensa Mensa, October-November
2026` with `Volume 30, Number 5` as its summary (slug `pensa-mensa-2026-10`),
holding a public PDF and a members PDF. The public is told "not found" for
the members file. The writer, approver and publisher is `system:issue-loader`,
with a self_breakglass reason that names the approval tag and both hashes; it
approves and publishes in its one transaction, the only way `0029` lets an
approver publish their own break-glass approval. No token may carry a
`system:` subject.

The bundle is JSON, in the format `nwfl-issue/3`:

- `issue`: `period` (the first month, YYYY-MM), `months` (1 or 2), and only
  where the issue prints them `volume` and `number`, as printed. `extra`
  (`{"kind": "flyer", "n": 2}`) is a second document of the same period:
  `calendar`, `errata`, `flyer`, `party-notice`, `proposed-bylaws` or
  `special-edition`, with `n` from the second of its kind on. `Pensa Mensa,
  March 2015` is at `pensa-mensa-2015-03` and `Pensa Mensa, March 2015: Flyer 2`
  at `pensa-mensa-2015-03-flyer-2`: every address starts with the period.
- `audience`: `everyone`, or `members`. For members only, leave out
  `pdfs.public`, `approval.publicInputHash`, `cuts` and `links`. The public is
  told nothing of such an issue; its address answers as one that never existed.
- `office` (a slug), `pdfs` (`public`, `members`, base64, 10 MiB each at most)
  and `marks` (`quote`, `category`).
- `cuts`: what was cut from the public PDF (next section).
- `links`, with `approval.linksSha256`: both or neither.
- `approval`: `reference` such as `PUBCOPY`, `marksSha256`, `publicInputHash`,
  `membersSha256`, and with cuts `cutsSha256` and `captions`. With no marks,
  `nothingToMark` must be `every page was read and nothing needs a mark`.
  `notInPublic` gives how many marks the public policy withholds the public PDF
  does not hold, by category (`{"member_phone": 1}`); left out, there are none.

It is refused, with nothing applied, when:

- it has no marks and does not say so, or a mark's category is not a
  personal-data category;
- a hash is not the approved one, or a count is not the one the loader finds;
- a mark's quote is not in the text layer of the members PDF (named by its place
  in the list, never its text);
- a PDF does not open, the two have different numbers of pages, or a page breaks
  the rule of the next section;
- an item at another address already holds one of the PDFs, live or taken down,
  or the loader stored one there with the same words;
- the public copy's input hash, computed in the database, is not
  `approval.publicInputHash`. The refusal prints the computed hash.

With `NODE_ENV=production` (the image), stdin must be a pipe or a socket. A
second run of the same bundle reports `unchanged`. A different bundle, or the
same one under another approval, is refused for an issue already loaded, and
so is any run once the issue was edited or withdrawn after loading. The
command prints ids and counts only.

The earlier formats, `nwfl-issue/1` and `/2`, are no longer loaded: such a
bundle is `unchanged` when it is exactly what is live, and refused otherwise.
Images up to the build of commit `bc3d347c` still load them; every image with
this section does not.

### What was cut from the public PDF

On every page, the public words must be the members words without exactly the
claimed cuts: nothing else missing, nothing new. The loader reads both PDFs and
compares each page's words by how often they occur, in any order, and its
pictures by their content in the same way. `cuts` holds:

- `{"page": 3, "start": 57, "words": 120}`: that many words of the members page,
  from that word on. Pages count from 1, words from 0. A word is a run of letters
  and digits. `readPages` in `src/load/files.ts` gives each page's words and
  pictures in the order they count in, with their places on the page. Ranges do
  not overlap.
- `{"page": 5, "picture": 0}`: that picture of the members page, from 0. With
  `"painted": [[40, 140, 540, 260]]` it was not taken out but painted over in
  these areas, in its own pixels (left, top, right, bottom, the last two not in
  it). One new picture then stands for it: as large, one colour in every area,
  and the same everywhere else. An area may vary by 2 steps a channel, the rest by
  8, because decoders of one JPEG differ by a few. So a painted picture is stored
  without loss: packed as a JPEG again, it is refused.
  An area that was one colour before proves nothing and is refused. The area must
  be one colour on the page as it is drawn too, apart from words there. The
  picture as it was may stand on no page of the public PDF. A picture with a mask
  of any kind, its own or one the page sets, cannot be claimed so, nor any picture
  on a page with one in an annotation: take it out whole.
- `{"page": 9, "noWords": true}`: that page has no word in one of the PDFs, or in
  both, and a person has looked at it. Every such page needs this. Where both
  pages are one picture and the members page has no word, it may be another one: a
  scan that had to be painted over.

The claims come from the cutting tool's own list, never from comparing the two
files: a claim made from the difference proves nothing.

`approval.cutsSha256` is the SHA-256 of `{"cuts":[...],"v":1}` with sorted keys
and no spaces, the cuts sorted by page, then ranges by `start`, then pictures
by number, then `noWords`. `approval.captions` is how many of the cutting tool's own lines
("For members only." and the others in `src/load/files.ts`) the public PDF has.
With nothing cut, in one PDF for both or in two, `approval.nothingCut` must be
`the public PDF is the whole issue: nothing was cut from it`.

A marked passage that is not claimed must still be readable as that passage in
the public PDF, not only as the same words.

The same holds for what the public PDF only stores, whether a page shows it or
not: a form, a pattern, an annotation, an object nothing refers to. Every picture
in it is one the members PDF has, or the new one of a painted claim or a painted
scan. A picture that was taken out or painted is stored nowhere, nor is anything
it brings along: its masks, its alternates, the soft mask it is drawn under. It
may stay where the members PDF draws it and nobody claims it, as a logo does on
another page (`src/load/pictures.ts`).

A picture is compared by its pixels' data, not by its packing: a JPEG without its
notes is the same picture, and so is a fax written as plain dots. Notes that the
members picture does not have are refused.

What the loader cannot see, so people look at the pages before a bundle is made:

- whether a painted area covers all it should, and what a painted scan shows;
- words drawn as lines and shapes, or as a shading;
- a passage nobody claimed and nobody cut, and a picture that stays on one page
  though it was taken out of another.

### Replacing an issue

`approval.replaces` names the issue the bundle replaces: `state` (`live` or
`withdrawn`), and the sha256 of its originals, `members` and, where it has one,
`public`. It loads the full issue in place of one for members only, other PDFs,
or a correction. The title, number and office stay, and every active mark stays.
In one transaction the old item is withdrawn, under the slug
`pensa-mensa-2026-10-replaced-<its id>`, and the issue is loaded as a new item
at its usual slug. The old item cannot be restored, edited or published again.

A mark the public policy withholds that the old public PDF held must be in the
new one. Marks the public may see can be gone from it, if `approval.goneMarks`
gives how many, by category (`{"member_name": 4}`, or `{}`). A bundle with no
links for a file that has some is refused (fewer links are not: count them), and
so is one with a link that was turned off. The new files are "not ready" until
the worker has made their copies.

To correct an issue:

1. An officer takes it down in the app, and does not press Restore: a restored
   draft stops the correction.
2. Make the new bundle, with `replaces.state` `withdrawn` and the sha256 of the
   originals taken down. A file or a mark must differ.
3. Load it. The issue is back at its address as a new item. The old item says in
   its history that it was replaced, and can never be restored.

A bundle is loaded once. After what it loaded was taken down or replaced, it is
refused, so running an old bundle again puts nothing back.

Limits, all on purpose:

- A correction that cuts out a section holding a marked passage the public
  policy withholds (a phone number, an email, an address) is refused. Two
  officers take that mark off first; the bundle then marks the passage again and
  counts it in `approval.notInPublic`.
- Once an officer edited an issue, or pressed Restore on one taken down, the
  loader never replaces it. A withdrawn issue stays down until a person deals
  with it by hand.
- An issue that had approved links cannot be loaded for members only after it
  was taken down: links are approved for two files. Correct it as a full issue.
- PDFs loaded under a wrong month stay tied to that address. Make the files
  again to load them under the right one; the same words saved anew are refused too.

The marks are file marks (`0020_file_marks.sql`): each is anchored in the
PDFs whose text layer holds its quote, so the issue is listed for everyone
while the PDF engine withholds the marked passages. The public gets the
redacted public copy, members a members copy without home addresses, and
officers the originals. Anchoring reads the originals as officers do, so the
load fails, with nothing applied, while the officers' policy hides or
redacts any category.

### Approved links (LINKS)

A bundle may carry `links` (`public` and
`members`, each a list of the checker's approved links: `id`, `page`, `rect`,
`url`, `kind`, `confirm`) and `approval.linksSha256`. The links' hash covers
the links and both PDFs' sha256, so links approved for one issue never attach
to another. It is checked before the database (`linksSha256` in
`src/load/links.ts`, whose header pins the canonical form), and the approval
reason names it. A link is an https URL to a DNS name (no IP address, dotless
name, port or credentials) or `mailto:` one address with no query, exactly as
the checker writes it; `test/load/fixtures/links-contract.json`, shared with
`apps/linkcheck`, pins the forms. A link whose URL holds one of the issue's
withheld quotes is refused, in any form it decodes to (percent, `%u` and HTML
escapes until stable, each decoder on its own and all in turn, punycode labels
anywhere, base64 and base64url, NFKC-folded, with any separator; `targetHolds`
lists them). One still decoding after eight passes, or decoding to more than
256 forms, is refused too. The links are attached as the loader in the same
transaction, before the public input hash is checked. A repeated run compares
the links too.

A link to the group's earlier site (`src/links/old-site.ts`) is not taken
over: the approval is checked over the whole list, then the loader and the
links command leave such a link out, load the rest and say how many
("left out: old site 2"). The leaving page never follows one either. An email
address there is kept.

Officers may type such an address, and it is saved. It is never a link for a
reader: in a piece it is given as the link's words and the address in plain
text, on the site and in the newsletter; an event's or a venue's `url` is given
as text (`url_as_text`) only when nothing else says where or what, and else
left out. Whoever may change the event reads it as typed, so that a save keeps
it. The preview's `hints` name each such address of a piece, by line.

For an issue already loaded, the links command attaches its links and
nothing else:

    node dist/load/links-cli.js -   # nwfl-links/1 on stdin, never a path

Its bundle names the issue by slug (`pensa-mensa-YYYY-MM`, or an extra's), both files by
`sha256`, the `links`, and `approval` (`reference`, `linksSha256`,
`publicInputHash`). It runs in one transaction and prints ids and counts
only. A second run of the same bundle reports `unchanged`. It is refused,
with nothing applied, for a slug the loader did not write or never loaded,
an issue edited or withdrawn since, files other than the bundle's (the
stored originals' sha256), a link whose URL holds a withheld quote, a file
that already has other links, or a public input hash other than the
approved one.

`0024_pdf_links.sql` keeps the links (`pdf_link`, kept as written), their
status (`pdf_link_status`, appended to at the ledger stamp, so as-of reads
hold) and the links each copy holds (`pdf_copy_link`, written with the copy
from L3). `pdf_links_attach` is the one writer of links, for the loader;
`pdf_link_disable` only turns a link off. Each link or status write queues
its file.

A copy's links (L3) are written fresh by the engine, from the approved list
only, in one shape: a `/Link` with a `/URI` action to
`https://<LINK_ORIGIN>/out/<id>` and the label `Link to <host>`. Nothing of
the original's annotations is copied. A link is dropped when its rect meets
a drawn box, removed ink or the box of any glyph the copy lacks, or, under
`blur` and `hide`, any picture PDFium reads. Removed ink is that of glyphs
the removal took; a character PDFium generates (a line end, an inserted
space) draws nothing and is never withheld, so a link at a line's end on a
page with a redaction is kept (LINKS-LINEEND; `ENGINE_VERSION` gained
`+lineend-1`, so the boot sweep makes every copy again). Under `blur` and
`hide`, a picture drawn on the page, in a form at any depth, or in an
annotation's appearance is withheld too. A picture painted by a tiling
pattern, or drawn in a soft mask's group (an ExtGState's `/SMask`; the name
`/None`, which InDesign, Illustrator and Acrobat write, is no soft mask, and
since BOXLABEL's NOTE-1 fix no longer stops the sanitizer; any other soft
mask that is not a dictionary, or an ExtGState that is not one, still means
no copy, and the gate refuses it, `rules`), has no
place PDFium gives, so under those policies a page whose resources (or its
forms', patterns', soft masks', Type 3 glyphs' or annotation appearances')
reach a tiling pattern or a soft mask's group that draws a picture XObject
or an inline picture, itself or through forms or patterns, keeps no link at
all. So does a page whose walk needs more than `WALK_BUDGET` (65,536)
resource reads, and every page that needs a read once the file has spent
`FILE_WALK_BUDGET` (16 times that): both fail safe. A Type 3 font's glyphs are
read as a pattern's are (BOXLABEL, NOTE-4): PDFium lists none of their
objects, so under those policies a page whose Type 3 glyphs draw a picture
(their own resources' or, with none of their own, the page's) keeps no link. A link is dropped too
when its target holds a quote the audience withholds (`targetHolds`) or its
rect rounds to under a hundredth of a point. The gate accepts only that
shape and refuses the whole copy when
pdf.js reads other text under a link than the original's, or a kept link
meets what the link guard (`src/pdf/link-guard.ts`: PDFium, and pdf-lib for
the patterns) reads as withheld. A copy refused with its links, or whose
engine fails on them (an error, a timeout, a memory cap), is made again with
none, and the worker logs the file and the reason (never a URL); the ledger
records that reason and makes such a copy again the same way. A ledger row
made before links has no origin; it is rebuilt with the engine it names, no
links and the old input hash, so it still verifies. `LINK_ORIGIN` (default
`https://nwflmensa.us`) is part of every input hash, so the API, the loader
and the worker must share it; a bad one stops the server and the worker at
boot, and production (`NODE_ENV=production`) refuses `localhost`. `0025`
records each copy's links with it (`pdf_copy_put`'s seventh argument) and
lets the worker read the links; at boot the worker queues every file with
no copy for its current inputs.

### Box labels (BOXLABEL)

Each passage a copy withholds is removed and covered by an opaque black box
exactly its width, one line tall. A box says, in white Helvetica, who may
read what it covers:

- in the public copy, a passage members can see: `Members Only` where it
  fits at a readable size, else `Mbrs Only` (no period), else no label;
- a passage members cannot see either, in the public copy or in the members
  copy (and the officers' copy, if one is ever made): `Private` where it
  fits, else no label.

"Fits" is the readable-size rule: 0.8 of the passage's type size, smaller
for the box's height or width (a point clear each side), never below 7 pt or
0.6 of the type size, each string measured from Helvetica's own widths. A box
too narrow is black alone. The engine decides per box: a box is `Private`
when any passage glyph in it is matched by a quote members withhold too (or
when it holds no passage glyph at all), else a members label. For the public,
a quote is withheld from members when a mark hides the file's item from them,
or any active mark of that text is in a category the members' policy does not
show. The engine request says so per quote (`membersWithhold`, one boolean
per quote, protocol v3), so no request gains any text: the public's holds
only the public's quotes, the members' only theirs. The input hash (v3)
covers which quotes members withhold, so a change to the members' policy
remakes the public copy; `ENGINE_VERSION` gained `+labels-1`, so every copy
labelled `withheld` is made again. The labels change no box: each region,
and every pixel outside the boxes, is what the engine made before
(`test/pdf/box-regions.golden.json`, recorded from main at b3668e4).

The gate takes exactly the three strings, inside boxes, in the label style
(`src/pdf/gate-labels.ts`): a label in a form or where no box drawn before it
holds it, any other text in the labels' font and colour inside a box (the old
`withheld` included), a label not upright, filled, opaque and at least 7 pt,
two labels in one box, or any other glyph drawn over a box refuses the copy
(`rules`). A box is one rectangle drawn round its corners and closed, as
`re` draws it. A glyph under a box is hidden by it and is not refused for
being there; the leak checks read it as before. A rectangle in that style
that the original draws on the same page at exactly the same bounds is the
newsletter's own layout (a calendar's header cell, a rule), not a box, one
for one (GATE-LAYOUT): the gate opens the original itself and flattens each
page as the engine does. Text nobody can see on such a rectangle refuses
the copy (`rules`), as before GATE-LAYOUT all text on it did: a glyph half
or more on such rectangles, or whose box's centre is on one, must be
painted opaque (a Type 3 glyph in the one colour PDFium paints it), be
4 pt or more, not lie under another glyph drawn after it, and show over at
least half its ink once its clips, whatever is drawn after it and (for one
half on the rectangles or more) whatever under it is under 3:1 against its
paint are taken away. PDFium's drawing of the page must also show it:
without its text object and every other drawing the same text there, at
least half as much of its inner ink box must change by 3:1 as PDFium
paints solid drawing it alone (to a pixel row), and 5 % at least, so a
text object drawn over it or a pattern fill, whose paint is not read,
cannot hide it. Only pixels inside the crop box and the media box count,
and not those in the ink of other glyphs that drawing takes away; a glyph
drawn with other glyphs of a Type 3 text object is not seen (such a
glyph's box is only what its font claims), and drawing the copy for this
check may take 20 s at most before the page is refused as too much to
check, as is one drawing whose paths, weighed before it is drawn (segments
times the pixel rows they meet), would take more than about 5 s. This proves that paint shows where the glyph is, not that the
letter can be read: a font may draw any shape for a letter. A stroke's mitred corner is taken to reach as far as its
angle lets (PDFium gives no miter limit); PDFium, drawing the glyph's text
object alone, must paint 5 % or more of its ink box (a glyph its font draws
nothing for is not seen); and on a page that draws text as a clip no glyph
on such a rectangle is seen. A glyph not seen where it is drawn passes only
when the same glyph drawn again there is seen: the same text, each ink box
over half of the other, at a font size within a tenth. An original that cannot be
opened refuses the
copy too; `ENGINE_VERSION` gained `+layout-2`, so files refused before for
those rectangles are made again. No label's own text counts
as withheld text: a leak check that finds a quote is run once more on the
copy with exactly those labels' strings turned to spaces, each in the very
bytes PDFium writes for a label at that label's place, as many as PDFium
read and no more, and only when the label's op names its font in letters
and digits, as PDFium does, and the font pdf-lib finds under that name is
exactly PDFium's own (non-embedded Helvetica, `/WinAnsiEncoding`, no other
key: no `/Differences`, `/ToUnicode`, `/Widths` or `/FontDescriptor`) and its
content stream is plain `/FlateDecode`. pdf-lib decodes a name's `#XX`
escapes twice where pdf.js and PDFium decode once, so before any label is
read the gate refuses (`rules`), and the engine gives no copy, when a name
anywhere in the copy still holds `#` once decoded, or a dictionary has a key
twice (BOXLABEL fix round 3, R3-1), or when its names nest more than 256
deep (round 4, B1). Only that nesting is `rules` before any label is read; a
copy pdf-lib cannot read at all is refused as before (`withheld` when there
are quotes, otherwise `rules` or `unfinished`). PDFium renames the fonts of a
page it rewrites; a `#` name it carries through, on a page or object it does
not rewrite, makes the gate refuse the copy. So the font pdf-lib finds is
the one the readers draw with. The glyph check reruns on the copy
itself and skips only text whose drawn glyphs and text both spell a label.
So a passage that is itself `Private` gets a copy, while the same word
anywhere outside a box is still refused (`withheld`). A label that fails
these tests, such as one whose font draws other glyphs than its codes read
as (BOXLABEL fix round 1, F1), loses the exemption, and the copy is judged
by the ordinary checks.

### Untrusted PDFs (UNTRUSTED-PDF-GATE)

The loader is the only way a PDF reaches the engine, and the editor runs it by
hand. An officer upload, the archive importer, or any new RPC that stores an
original, waits for two things: the engine as a sidecar with its own uid and
no secrets, and the output gate re-run outside the engine on every copy. Two
tests in the normal suite enforce this, and both aim at accidental and lazy
paths.

`test/gates/untrusted-pdf.test.ts` reads text, with nothing blanked. It fails
when:

- `storeOriginal`, or any word holding `original_put`, appears outside
  `src/pdf/store.ts` and `src/load/load.ts`;
- another word holding `pdf_original` appears outside `src/pdf/` beyond a
  frozen count;
- a module outside a frozen list imports `pdf/store`, or any module imports
  it whole;
- an `import()` or `require()` takes anything but a plain string;
- a migration grants EXECUTE on `pdf_original_put` or a write on
  `pdf_original` to a role other than `nwfl`, adds a member to `nwfl`, or
  changes an owner;
- an RPC's request message carries a `bytes` field, even nested
  (`ApproveRequest.content_hash` and `PublishRequest.content_hash`, hashes,
  are the frozen exemptions);
- an RPC's request tree differs from `test/gates/untrusted-pdf.requests.json`.
  Review the change against the gate, then refresh the file in the same PR
  with `UPDATE_REQUEST_SNAPSHOT=1`.

`test/gates/untrusted-pdf-catalog.test.ts` is the backstop. It migrates a
fresh database and freezes five things: who can write `pdf_original`; every
function that names it, with its owner, SECURITY DEFINER and executors; every
SECURITY DEFINER function; the members of `nwfl`; and the owner of
`pdf_original_put`. The database's grants are what make a call work, so this
check catches what text cannot: a name built at run time for a new role or a
new function, a grant built with `format()`, a role that joins `nwfl`. What it
does not catch is code running as `nwfl`, which already holds EXECUTE on
`pdf_original_put`, calling it under a name spelled at run time. The text
check flags the usual spellings; a deliberate split is out of scope, as the
gate is for accidents.

`UNTRUSTED_PDF_READY` in `src/pdf/untrusted.ts` lifts the text rules. It does
so only when both test files pinned in the gate test
(`test/pdf/engine-sidecar.test.ts` and `test/pdf/gate-rerun.test.ts`) exist,
each holding a real, unskipped test under its pinned title. Setting it to true
without them fails. The request snapshot and the catalog are never lifted.

Both pieces now exist (below) and both tests pass, but `UNTRUSTED_PDF_READY`
stays false until fc's manifest runs both sidecars as their own uids and
validate-nwfl checks them.

### The engine sidecar

The PDF engine can run as a sidecar process in a container of its own beside
the worker, from the same image, with node as PID 1 and no init:
`command: ["node", "--disable-sigusr1", "dist/pdf/engine-sidecar.js"]`
(`src/pdf/sidecar.ts`). It listens on one unix socket, by default
`/run/pdf-engine/engine.sock`, mode 0660, and still forks one child per copy
with an empty environment. It opens no other socket and makes no connection.

It will not start (exit 2) when:

- its environment holds any name off its allow-list (`ALLOWED_ENV`: what the
  image and the runtime set, the locale, the two socket paths, and the
  `KUBERNETES_*` address the kubelet always injects). It names the variables,
  never their values;
- `--socket` is not directly in `/run/pdf-engine`, or holds anything but
  letters, digits and `. _ - /`;
- it runs as root;
- it is not PID 1 of its container (dumb-init or any other init in front of
  it, which is what `args` instead of `command` gives);
- `NODE_ENV=production` (the image sets it) and Node was started without
  `--disable-sigusr1`.

What keeps a subverted copy's processes from outliving it (fix round 2, after
the round-2 challenge froze a sidecar with SIGSTOP from a fork-and-exit chain
and took its socket over), most load-bearing first:

1. PID 1. The kernel does not deliver SIGKILL or SIGSTOP to a namespace's PID
   1 from inside the namespace, nor any signal it has no handler for, so no
   child can freeze the sidecar. As PID 1 it still gets SIGUSR1, which would
   start Node's inspector on 127.0.0.1:9229, reachable from a child even with
   no network (measured); `--disable-sigusr1` and a listener of its own take
   it (`holdSignals`). The same listener-that-does-nothing takes every other
   signal that would end it by default and that Node lets it hold (SIGHUP,
   SIGUSR2, SIGALRM and the rest, `HELD_SIGNALS`): the round-3 challenge
   ended PID 1 with a burst of SIGCHLD, which Node handles, followed by one
   of those. A child can still make the sidecar exit (a real-time signal,
   SIGTERM): it fails closed, with no reply, and the job is retried.
2. No fork. Every per-copy child preloads a guard (`src/pdf/child-guard.ts`,
   `src/pdf/no-fork.ts`) that starts the threads it needs and says it is
   ready; the sidecar then sets the child's RLIMIT_NPROC to 1 with util-linux
   `prlimit` (in the base image), and the guard tries a spawn on purpose. The
   copy is sent only when that spawn failed; a limit that cannot be set, or a
   spawn that works, refuses the copy. Every child also runs under Node's
   permission model with read access only (`--permission --allow-fs-read=*`,
   fix round 4): through `node:fs` it cannot write, create, rename, remove or
   chmod a file (so it cannot squat on or lock its sidecar's socket), and it
   cannot load native code, or start a process, a worker or a WASI instance.
   The model does not check every writer (fix round 5, measured on node
   24.22.1): `node:sqlite`, V8 flags set at run time, Web Storage and a listen
   on a unix socket each wrote a file. So the child also gets
   `--no-experimental-sqlite --freeze-flags-after-init
   --no-experimental-webstorage`, after the flags it keeps of its parent's,
   and its guard refuses any listen while the model is on (net.Server's
   `listen` and `_listen2`, and `net._createServerHandle`, which a child
   called itself to leave a socket file: fix round 6). A child keeps only an
   allowlist of its parent's flags, each name read with `_` as `-`, as Node
   reads it (fix round 6: `--permission-audit` and `--allow_fs_write=*` got
   past a list of what to drop): `--disable-sigusr1`,
   `--enable-source-maps`, `--no-warnings`, `--disable-warning`, and the test
   runner's and TypeScript loader's `--import`, `--require`, `--conditions`,
   `--experimental-import-meta-resolve`, `--experimental-strip-types` and
   `--experimental-transform-types`. A flag fc adds to a sidecar's command
   reaches its children only once it is on that list. Network is outside the model; the pod's NetworkPolicy
   bounds it. Node then refuses the guard's spawn itself
   (`ERR_ACCESS_DENIED`), which the parent accepts as it accepts the limit's
   `EAGAIN`; the limit stays beneath it. In a capped
   container spawn, exec and fork then all fail, and zlib, crypto and the real
   engine and gate still run. pdf.js's optional canvas would need threads
   later, which is one more reason it is not in the image. Each child is also
   started through util-linux `choom` with `oom_score_adj` 1000 (fix round 3),
   the kernel's first pick when a container's memory runs out; the guard ends a
   child whose score is not 1000. On k3s with cgroup v2 the kernel kills the
   whole container then (fix round 4): if the kernel acts, the container
   restarts and the job is retried under the attempt cap. Node cannot set it
   itself: the image makes `node` execute-only (0711), which leaves every node
   process non-dumpable, so a child cannot read the worker's environment or
   memory through `/proc` (and its own `/proc/self` files belong to root). Its
   stdout is dropped and its stderr reaches the log only up to 64 KiB.
3. Before every reply, `kill(-1, SIGKILL)` (everything but PID 1), then `/proc`
   re-read until the sidecar is alone, in bounded passes. Anything left, or
   any zombie (its own children are reaped by then, so a zombie is an
   orphan), is doubt: it exits 1 without the reply, and the kernel kills the
   whole namespace with it. The `/proc` reading is best-effort on its own;
   1 and 2 are what make it hold.
4. Then the socket's device and inode are checked, before the reply, at each
   connection, and every second, and so are its mode (0660), owner and group
   as bound (fix round 3: a child of the sidecar's uid could `chmod 0` it in
   place and lock the worker out). A socket replaced, removed or changed
   stops it with exit 1 and no reply, and the job fails closed.

At start it empties its socket directory (its own emptyDir) and logs each
entry it removed (fix round 4): a socket a dead sidecar left, and whatever
else is there, so a directory left at the socket's path cannot keep it from
starting. SIGTERM and SIGINT kill the copy in flight, close the
listener, remove the socket and exit 0; one that comes while the sidecar's code
still loads exits 0 before it listens (`src/pdf/sidecar-entry.ts`, all three
sidecars). Arguments: `--socket <path>`,
`--timeout-ms <ms>` (per copy, default 300000) and `--engine <module>`
(another engine child; tests use it, and production accepts it). Three more are
for tests and refused when `NODE_ENV=production`: `--socket-dir <dir>` (bind
outside `/run/pdf-engine`) and `--shared-pid-namespace` (run on a test host,
not as PID 1, clearing nothing, since `kill(-1)` there would reach the host's
processes). The third, `--no-child-permission`, runs the children without the
permission model, so the hostile tests can reach the layers behind it. Every hostile, process-starting or memory-heavy test runs the
sidecar as PID 1 of a capped container instead (`test/helpers/contained.ts`).

The worker picks the engine with `PDF_ENGINE_SOCKET`:

- unset: the in-pod child, as before;
- an absolute path directly in `/run/pdf-engine`: the sidecar only, never
  the child, and `PDF_GATE_SOCKET` must be set too;
- anything else, including a trailing newline: the worker refuses to start.

Each copy uses one connection carrying one length-prefixed frame each way
(`src/pdf/engine-protocol.ts`, version 3 from BOXLABEL: the request says,
one boolean per quote, which quotes members withhold too; a frame of version
1 or 2 is refused). The request carries the original (at most
10 MiB) and the typed request (header at most 1 MiB). The reply carries the
copy (at most 20 MiB) and a small typed result. Neither side sends an
environment, a path or a credential. Each side stops reading at a declared
size over its cap. The sidecar drops a connection whose first bytes take more
than 5 s, or whose request takes more than 30 s, without a reply.

A missing socket, a dead sidecar, a malformed reply, or no reply within
330 s fails the job closed with `RetryableEngineError`. No copy is stored,
the file stays queued, and the next run takes it once the lease (600 s)
ends. After 5 such failures for one file (`MAX_ENGINE_ATTEMPTS`) the copies
are stored refused, with the fixed reason "the engine could not be reached
in 5 attempts". The count is kept in the database (`pdf_regen.attempts`,
migration 0021, fix round 3): each claim counts before any engine reads the
file, so a restart does not start it again, and a run that never finishes (a
child of the worker's uid could kill the worker mid-job) still counts. Past 5
claims the copies are refused without asking the engine. A file queued again
while a run works starts again at 0. If the engine itself fails on the file inside the sidecar (its child
crashed or ran past 300 s), or the request cannot be sent at all (over a
cap), the copy is refused, as it is in the pod.

What fc's manifest gives the sidecar container:

- its own `runAsUser` and `runAsGroup` (10002), different from the worker's;
- `runAsNonRoot: true`, `readOnlyRootFilesystem: true`,
  `allowPrivilegeEscalation: false`, capabilities `drop: [ALL]`;
- no env from Secrets (no `envFrom` secret, no `secretKeyRef`), no secret
  volume, and no service account token (`automountServiceAccountToken:
  false` on the pod);
- `shareProcessNamespace: false` and `enableServiceLinks: false` on the pod
  (with a shared namespace the sidecar would not be PID 1);
- an emptyDir mounted at `/run/pdf-engine` in the worker and this sidecar
  only, with the pod's `fsGroup` (10003) as the socket's shared group;
- no ports, and no egress: the pod's NetworkPolicy allows only what the
  worker needs, and the sidecar's uid gets no network;
- CPU and memory requests and limits;
- `command: ["node", "--disable-sigusr1", "dist/pdf/engine-sidecar.js"]` and
  no `args`, so node is PID 1 and dumb-init does not run (this reverses round
  1's `args`, for point 1 above);
- a uid (10002) no other workload on the node uses: RLIMIT_NPROC is counted per
  uid across the node, and with a limit of 1 the child can start nothing
  whatever the count, so this is hygiene, not what the limit rests on;
- in the worker, `PDF_ENGINE_SOCKET=/run/pdf-engine/engine.sock`.

### The gate sidecar

The output gate is re-run on every copy before `pdf_copy_put`
(`src/pdf/rerun.ts`), and never in the worker, which holds the database
login. A subverted engine's copy is attacker-made bytes, such as a Flate
stream that inflates to gigabytes, millions of strings or 100,000 pages, so
every check runs in a child forked for it alone (`src/pdf/gate-isolated.ts`).
The child has an empty environment, a 512 MiB heap, a watchdog that kills it
past 768 MiB resident (640 MiB in the worker's own pod, fix round 4: 384
refused ordinary photo copies),
and a 120 s deadline, and its process group is killed after it. A crash, a
kill or a timeout means the copy is refused, never passed; a child that ends
because V8 ran out of heap is logged as memory. A child that passes and then
exits non-zero or is killed is unfinished too.

With `PDF_GATE_SOCKET`, that child runs in a sidecar of its own:
`command: ["node", "--disable-sigusr1", "dist/pdf/gate-sidecar.js"]`
(`src/pdf/gate-service.ts`), uid 10004, its socket `/run/pdf-gate/gate.sock`
in an emptyDir only it and the worker mount, mode 0660, group 10003. It shares
the engine sidecar's code: the env allow-list, the directory rule (it will not
bind in `/run/pdf-engine`), the framing, caps and deadlines, PID 1, the no-fork
children, the namespace cleared and the socket checked before every reply, and
the socket watch. It logs why a check was unfinished (memory, deadline,
signal, crash or no-fork). Extra arguments: `--max-rss-mb <MiB>` (each child's
memory cap) and `--gate <module>` (another gate child; tests use it, and
production accepts it).

The worker sends the copy and its original with their sha256s, the quotes and
the picture policy. The gate refuses bytes that do not match their hash
before any child reads them. Its child reads the copy with pdf-lib, writes
it again with pdf-lib's writer (as the sanitizer does: no object streams, no
incremental update), and checks those bytes, read afresh. It replies with a
verdict naming the copy's sha256 and, on a pass, those bytes with their own
sha256 (fix round 3, M1). **What is stored is the gate's bytes, never the
engine's copy:** the worker stores them only on a pass naming the copy's hash,
once their sha256 is the one named: the bytes stored are the bytes the gate
checked. Anything
else stores a refused copy with a fixed reason per outcome (withheld text, a
broken rule, unfinished, other bytes). A missing or dead gate sidecar fails
the job closed and retryably, under the same cap of 5.

Without either socket (the in-pod mode) the worker forks the same capped
child itself. This is the pre-sidecar mode only: the child is still the
worker's uid, beside its login. With `PDF_ENGINE_SOCKET` set,
`PDF_GATE_SOCKET` is required, in another directory, or the worker refuses to
start. Once `UNTRUSTED_PDF_READY` is true, the worker refuses to start
without both sockets, so the in-pod mode cannot read an uploaded PDF.

Besides withheld text (`src/pdf/gate.ts`), the gate re-checks the
sanitizer's work on the copy (`src/pdf/gate-rules.ts`):

- no JavaScript, OpenAction, additional actions, Launch, URI or any other
  action, no embedded or attached file, no XFA, no AcroForm, no annotation
  (an empty annotation list is let through), no encryption;
- no `/Linearized` key (fix round 5): pdf.js takes page 1 of a linearized
  file from its `/O`, which need not be in the page tree, where other
  viewers show the tree's page. The sanitizer writes none, a copy holding
  one is refused as it comes, and the gate's own writing drops the key;
- forms, tiling patterns, Type 3 fonts and soft masks drawn more than 32
  deep, or in a loop, are refused under every policy (fix round 5: forms
  nested 1,500 deep ran pdf.js's stack out), before pdf.js reads the copy at
  all. Names are read as pdf.js reads them (fix round 6): over a page's
  `/Contents` joined, and for a tiling pattern in its resources, then its
  parent's; a name is looked up in a kind only when the content holds an
  operator that draws from it (`Do`, `scn` or `SCN`, `Tf`, `gs`). A copy
  whose drawers are reached in more than 100,000 ways is refused too. pdf.js reads the text twice, past errors as a viewer does and
  with `stopAtErrors`; a page it does not read to the end is refused;
- under "blur" or "hide", each picture is exactly what the policy draws
  (the 1 x 1 grey fill, or under "blur" a Flate grey or RGB picture at most
  24 pixels a side), with no inline picture in any content stream (BI read
  as pdf.js's lexer reads it, so `qBI` and `BI%` count, and a page's
  `/Contents` array read joined, as pdf.js joins it) and no `/DecodeParms`
  on a stream that is not a picture (fix round 4); a soft mask's group is
  read as content too (fix round 5);
- under "blur" or "hide", no axial or radial gradient drawn from a sampled
  function, or from a list or stitching of functions with one in it (fix
  round 5: 64 of them, one per row of pixels, drew a photo). A copy with an
  honest gradient drawn so is refused under these policies too;
- under "blur" or "hide", refused by class wherever it is in the file (fix
  round 6, since each can carry a picture): a shading other than axial or
  radial (function-based and the mesh types 4 to 7); a gradient whose
  colour space has a table or program of its own (an Indexed one of more
  than 4 colours or from a stream, a Separation or DeviceN one whose tint is
  not a type 2 function, DeviceN attributes, a named space); a PostScript
  (type 4) function; a `/TR`, `/TR2`, `/BG`, `/BG2`, `/UCR` or `/UCR2`
  other than `/Identity` or `/Default`; and a content operator given more
  operands than it takes, an unknown one given any, or operands left over,
  read as pdf.js reads it and as MuPDF and poppler read it (which keep a
  different one of two names). Honest copies with any of these are refused
  under these policies too;
- under "blur" or "hide", what pdf.js draws (`src/pdf/drawn.ts`, fix round
  4): the gate reads the operator list of every page of its own writing of
  the copy, tiling patterns and Type 3 glyphs included, and refuses any
  inline picture, any picture or stencil larger than the policy draws, any
  shading drawn as a lattice or mesh of colours (function-based, types 4 to
  7), and pages other than pdf-lib's tree gives (fix round 5: the count, and
  each page's object). pdf.js reads with `stopAtErrors`, and a page it does
  not read to the end, a font it could not load or a Type 3 glyph it could
  not read refuses the copy (fix round 5), where a viewer that recovers
  would draw them. The glyphs drawn are matched against the withheld quotes
  too, so a `/ToUnicode` that lies to the text layer does not hide them.
  Under "show" this pass runs only when there are quotes, and judges no
  picture (fix round 6b: the public copy is "show");
- the text the glyph names draw (GLYPHMAP, `src/pdf/glyph-names.ts`), read
  by the engine before it gives a copy and by the gate: pdf.js's glyphs give
  a name's letter only in a font that is not embedded and only for a name
  pdf.js knows, while PDFium (Chrome) draws by the name in every simple font
  and drops a suffix (`Q.alt`, `a.sc` and `uni0051.alt` draw Q, a and Q). So
  each copy is also read with PDFium once the `/ToUnicode` is taken out of
  its fonts, and a quote found there is `withheld`. Left as they are: Type0
  and Type3 fonts, and a TrueType font with no `/Encoding` (as LibreOffice
  embeds them), which draws by code through its own program. PDFium reads no
  text inside a tiling pattern, so a tiling pattern that shows text, itself
  or through what it draws, or holds content pdf-lib cannot decode, is
  refused as `rules` under every policy, by the engine too (fix round 2).
  `ENGINE_VERSION` gained `+glyphs-1`, so every stored copy is made again and
  passes these checks; the engine's bytes are as they were;
- the box labels (BOXLABEL, above): exactly `Members Only`, `Mbrs Only` or
  `Private`, one to a box, inside a box drawn before it, in the label
  style; no other glyph drawn over a box. Read with PDFium;
- every ExtGState is a dictionary, and its `/SMask` is `/None` or a
  dictionary (BOXLABEL fix round 1, F4);
- the page tree is one pdf.js and pdf-lib read alike: every node `/Type
  /Pages` with its `/Kids` and their `/Count`, every leaf `/Type /Page`,
  each once (fix round 4), and every page's `/Contents` a stream or a list
  of streams, under every policy (GLYPHMAP: a list that held itself passed);
- no run of an original picture's samples is kept, and no picture has the
  very samples of an original that blurring would change;
- one reading (`src/pdf/pdf-structure.ts`, fix round 3): pdf-lib keeps the
  last definition of an object and ignores the xref, while a viewer follows
  the xref. So, as defence in depth beside storing the gate's own bytes, a
  copy is refused when it has more than one xref section or startxref, a
  trailer with anything beside `/Size` and `/Root`, an object defined twice,
  an xref entry that does not land on its object, or an object or xref
  stream. Every value a rule reads is resolved as a viewer resolves it, and
  `/S`, `/Subtype`, `/Type`, `/PatternType` or `/Filter` given by reference
  is refused. One reading of each name too (BOXLABEL fix round 3, R3-1):
  pdf-lib decodes a name's `#XX` escapes twice, pdf.js and PDFium once, so
  raw `/FXF#2332` is `FXF2` to pdf-lib and `FXF#32` to a viewer, and the
  gate's own writing of a name pdf-lib reads as `FXF#32` is `/FXF#2332`. A
  copy is refused, as it comes and in every verdict, when any name in its
  objects (key or value) or in a content stream the rules read still holds
  `#` once decoded, or a dictionary has a key twice, and when its names
  cannot all be read: pdf-lib's parser cannot read it to the end, or its
  dictionaries and arrays nest more than 256 deep (round 4, B1), so where the
  check stops depends on no stack size.

Its limits, as for any text gate: text written so it does not read as text
(reversed, encoded, drawn as curves or as a picture, or drawn by a font
program whose own cmap or outlines give a code another letter than its
name or `/ToUnicode` reads, a symbolic TrueType font's (3,0) cmap among
them); under a `/ToUnicode` that lies, a Type 3 glyph that draws its letter
with a font of its own, and a Type0 font's glyph ids (GLYPHMAP fix round 1:
PDFium reads no Type 3 glyph name and no letter for a glyph id, so the
glyph-name reading cannot see them; `test/pdf/glyph-names.test.ts` pins both
as known limits); a picture rebuilt from
many small tiles or from vector shapes, gradients among them (fix round 5
refuses only gradients drawn from sampled functions: a photo drawn row by
row from 4,095 linear pieces passes); a tiny inline picture of the
original (under 64 bytes) kept as a picture object; and a picture of a single
grey, which is its own blur and so may come through unchanged. A soft mask
given as a stream (no dictionary) is not read as content; pdf.js and the
other readers measured draw nothing from it.

What fc's manifest gives the gate container: what the engine's gets, with
uid and gid 10004, its own emptyDir at `/run/pdf-gate` (never mounted in the
engine), limits of 1 CPU and 1Gi,
`command: ["node", "--disable-sigusr1", "dist/pdf/gate-sidecar.js"]` and no
`args` (so node is PID 1), and in the worker
`PDF_GATE_SOCKET=/run/pdf-gate/gate.sock`. Both emptyDirs are
`medium: Memory` with a 16Mi `sizeLimit`; their pages count against the
memory of the container that writes them. No HEALTHCHECK or exec probe runs
in either sidecar: any process exec'd into its namespace makes it exit 1.

### The render sidecar (NEWS-RENDER)

The printed issue is rendered by [Typst](https://typst.app) 0.15.1, built in
the image from its release tag (the tag's commit checked) with `cargo
auditable`, so the binary carries its crate list (`Dockerfile`, typst stage).
The template is `render/issue.typ` and the fonts `render/fonts/`: Atkinson
Hyperlegible and Lexend, then DejaVu Sans and monochrome Noto Emoji as
fallbacks, each family beside its licence file.

`src/render/render.ts` renders one `issue-render/1` input
(`src/render/prepare.ts`: validated to the field, every tree rebuilt by
`src/content/tree.ts`) into a PDF, or refuses it with a named code (input,
timeout, output, limit, typst, aborted, unavailable, root, busy). The masthead
and edition title keep their stored cap of 120 characters and a piece or
ballot title 200 (they are set as headings); longer is refused as input. On
the way:

- control characters (C0 and C1 but tab and newline), the bidi embeddings,
  overrides and isolates, U+FEFF and the Unicode tag characters are removed
  from every printed string (`src/content/controls.ts`, the one rule the save
  path also refuses by, U+FEFF and the tags excepted), and the text is
  composed (NFC);
- a character no shipped font draws prints as a visible `[U+XXXX]` and the
  render warns `glyph-missing` with the code points (`src/render/fonts.ts`;
  the table of what each font draws is read from the shipped font files on
  the first render); a word over 24 characters is set as unbreakable
  24-character boxes (8 in a calendar cell), adding no character, with a
  `long-word` warning; an image that is not a uuid the caller gave as PNG
  bytes is not drawn, with an `image-refused` warning; quotes nested past 12
  join their parent, with a `quote-depth` warning (Typst stops at 15). A
  warning names a code, a count and code points, never text;
- every link goes through one `safe-link()`, https: and mailto: only, to the
  link's percent-encoded form (non-ASCII, controls and bidi characters are
  never raw in a link target); an event url prints as stored, through the
  same normalising and marking as any text;
- where a part is withheld from every copy (a redacted node), both copies
  say what the web reader says: "(not shown)" in a line, "Part of this text
  is not shown." for a block; the public copy's "Members-only passage, in
  the members' copy." stands only for a members passage;
- officers' text reaches the page only as Typst strings, never markup: the
  template loads one file, `/issue.json`, and builds every image path itself
  (`test/render/template.test.ts`).

Each render has a job folder of its own (root: `issue.json`, `issue.typ`,
`img/<uuid>.png`, checked before the compile; an empty read-only package
folder), removed after. Typst runs with `--jobs 1 --pdf-standard ua-1`, only
the shipped fonts, the creation time fixed (the edition's `frozen_at`, so a
re-render is byte-identical), under prlimit (`src/render/typst.ts`): 256 MiB
of address space, no thread or process, no file written, CPU seconds, 64 open
files, no core; a 20 s wall timeout; and an environment of nothing but
`TYPST_IGNORE_EMBEDDED_FONTS` and proxy variables pointing at a closed local
port. The PDF streams back on stdout, and past 20 MB Typst is killed. A
refusal's detail is error and warning counts and template locations only. The
image has no CA store, so Typst's TLS setup fails before any connection.

The sidecar: `command: ["node", "--disable-sigusr1",
"dist/render/render-sidecar.js"]` (`src/render/service.ts`), the PDF
sidecars' code (env allow-list, directory rule, framing and caps, PID 1, the
namespace cleared and the socket checked before every reply). What fc's
manifest gives it (infra request, D6), a third container in the worker's pod:

- uid 10006 and gid 10006, group 10003 (the pod's fsGroup), no Secret, no
  env beyond the allow-list, a read-only root, no ports;
- an emptyDir at `/run/news-render` that only it and the worker mount (the
  socket `render.sock`, mode 0660, group 10003); the worker gets
  `NEWS_RENDER_SOCKET=/run/news-render/render.sock`;
- a memory-backed emptyDir (`medium: Memory`, `sizeLimit: 160Mi`) at
  `/run/news-render-scratch` for its job folders, emptied when it starts: at
  least twice what it holds, two requests' inputs (4 MiB header and 32 MiB
  body caps each); the PDF never touches it;
- a memory limit of 960 Mi (1.5 times the measured peak below) and 2 CPUs at
  most, 1 requested.

It holds at most 2 requests at once, the one rendering included; a third
connection is answered `busy` without being read, and the worker's call fails
retryably (`socketRender`). It renders one issue at a time. The wall time, 20 s,
covers preparing the input as well as Typst; past it the render is refused as
`limit`. The worker refuses as input, without asking, an input over the 4 MiB
header cap. A render that hits a limit is refused and the sidecar serves the
next one; a request within every cap gets a PDF or a refusal, never a crash
of the sidecar (`test/render/sidecar.test.ts`, at the caps, in a container
held to that limit).

Measured (fix round 1, the image's Typst, uid 10006, the scratch as above, in a
2 GB container, sampled every 100 ms): 5 stress editions, the 74-case corpus
in 10 fields, 6 editions at the 4 MiB cap and 32 MiB of images, back to back,
peaked at 625 MiB (memory.peak; anon 502 MiB), CPU 1.54 cores at most and
1.04 at p95, scratch 32 MiB at most. Each at the cap alone, in a fresh
sidecar, peaked at 275-489 MiB (Thaana, no font draws it, the worst), refused
as `limit`; two held at once at 495 MiB; three at once at 486 MiB, the third
answered busy. The contained test holds the sidecar to 768 Mi.

Tracked: Typst 0.15.1 locks the `time` crate at 0.3.37 (CVE-2026-25727, a
stack exhaustion in its RFC 2822 parser; fixed in 0.3.47). Typst never parses
RFC 2822 and the renderer hands it no date string (NEWS-RENDER R0 challenge),
so it is not reachable; it goes with the next Typst release, with no lock
change here.

Tracked (TYPST-DOUBLED-CLUSTER): Typst 0.15.1 doubles, in the PDF text layer,
a letter with two or more marks that has no composed form, when one font draws
it glyph by glyph (Lexend, the headings). The page looks right; copy and
screen readers get the letter twice. Text is printed composed (NFC), which
covers every letter Unicode composes; the rest is pinned as KNOWN_DOUBLED in
the corpus test, so a Typst that fixes it fails that test and drops the pin.

Arguments: `--typst <binary>` (default `/usr/local/bin/typst`), `--scratch
<dir>`, `--max-memory-mb <MiB>`, `--timeout-ms <ms>`. CI runs it from the image
(`scripts/smoke-render-image.sh`); the render tests run the 0.15.1 release
binary, installed by checksum, as `NWFL_TYPST`.

#### The issue's input, per audience (NEWS-RENDER R1)

`src/render/issue-input.ts` builds the `issue-render/1` input for one
edition and one audience from the export's view
(`src/newsletter/export.ts` `issueView`, the build `ExportEdition` and
`GetEditionIssue` use): every piece, title and event through that audience's
lens, never the stored text. The public copy reads each piece's public tree;
a members piece there is its summary and the members placeholder; a members
event is its date and area only. The members copy is lensed too: a mark the
members cell redacts (a member's address, 0012) is withheld from it. Until
R2's layout, a piece's place follows its kind, and a minutes piece is an
outline (I., A., 1., a.). Every event in the grids is listed and drawn, with
no per-day cap; one that runs over several days prints on its first day with
"(through Sun Feb 22)", and one still running when the grids begin prints on
their first day with both its dates (the reader is asked from 92 days
earlier; the web's calendar is unchanged). Each picture is decoded and written again as a plain PNG
(`src/render/issue-images.ts`: no EXIF, GPS, XMP or text chunk survives),
under the audience's `image` cell: shown, blurred (the PDF copies' blur) or
left out; only from a stored JPEG or PNG of the piece's own version that
the audience may read (as the site serves files), at most
4000 pixels a side and 20 MP. Only the Editor and the Admin build an issue,
and the members copy only for a caller in the members audience; the render
that uses it (R5a) records the audit row.

### The issue text in the search index (ARCHIVE-SEARCH S2)

The worker also keeps the search index's issue text: the tables
`search_page_public` and `search_page_members` (0032), one per audience with
no audience column. What is indexed for an audience is the text of the
**copy** that audience is served now, and nothing else
(`src/search/pages.ts`). An audience served the original, nothing or a
refusal has no issue text. Nothing reads `content_version`'s own search
columns: they are derived at approval and hold passages a mark withholds.

The worker parses no PDF for this either. It sends the stored copy, with its
sha256 and what the audience withholds, to the gate as a request of kind
`text` (`src/pdf/text-protocol.ts`): the gate sidecar's socket when
`PDF_GATE_SOCKET` is set, else the gate's capped in-pod child. The same child,
under the same limits, reads the pages with pdf.js as a check reads them and
joins words split at a line end (`src/search/text.ts`). It looks for the
withheld passages again, with the gate's own test and then in the joined text
it would hand over, and answers no text at all if it finds one, so a fault
upstream cannot put a withheld passage in an index. It answers by code
only when there is no text: `withheld`, `over-cap` (more than 300 pages,
64 KiB a page, or 4 MiB in all), `unfinished` or `mismatch`. A check's
frames are unchanged, so the protocol version stays 3; a gate that does not
know `text` gives no answer, and the worker logs a reading that failed.

The rows are written only by `search_page_put`, which takes them only while
the publication ledger says this audience is served the copy with this
sha256, and only for a file the public or members may open at all
(`search_page_servable`, 0034: a PDF on its item's live version, the item
published and not officers-only, or a PDF of a published edition). A mark, a policy change or a new link deletes a file's rows in its
own transaction (0032), before the worker has made the next copy.

When it runs: after each regeneration run that finished, and in a sweep
after each drain. Each step deletes every row whose copy its audience is
served no longer, or whose file is not one the public or members may open at
all: an item not published, officers-only or no longer live, an edition not
published (`search_page_sweep`, which asks `search_page_servable`). It does
not ask whether a mark or the policy hides the file from that audience
(`search_file_servable`): the page writer refuses those, and the search
refuses any such row it meets (below). From each boot it
also reads each served copy with no rows at this `TEXT_VERSION`
(`search_page_lacking`, 0034), ten copies a step. Raising `TEXT_VERSION` reads
every copy again. A reading that fails writes and deletes nothing, and is
logged by file, audience and code, never by content: `a PDF copy was not
indexed`. Both functions are the worker's alone; it reads no index table and
no ledger row.

A policy cell written outside the API queues every file but re-records no
version, so a run that finishes before the app's boot backfill re-records the
item has its put refused. After each batch it re-records, the backfill calls
`search_page_requeue` (0034, the app's): each of those items' files that an
audience is served a copy of and may open, but that has no rows of that copy,
is queued again, without marking its copies stale. The run finds its copies
made and indexes them.

### Searching the index (ARCHIVE-SEARCH S3)

`SearchService.Search` (`proto/nwfl/mensa/v1/search.proto`, `src/search/`)
answers a query with ten hits a page: pages of issues and published items.

- **Audience.** From the verified caller only; the request has no such
  field. No token reads the public tables. A member or an officer reads the
  members tables; officers have none of their own.
- **What is a hit** (`sql.ts`). A row counts only while the publication
  ledger's current output for its subject and that audience is the row's own
  sha, and, for a page, the ledger says the audience is served a copy. Its
  item must be the live version of a published item that is not
  officers-only, or its file a published edition's. For members, an issue's
  hits come from the members file alone.
- **The lens** (`service.ts`). Each hit is then put to the lens as the served
  reads put it (`servableFile`, `itemHidden`, `slugFor`). A hit it hides is
  left out before the page is cut, so neither a page's length nor `has_more`
  says that something withheld matched.
- **Current now, not only when recorded** (`service.ts`). The ledger's row
  can outlive what it describes: a deploy that changes the lens or the
  engine, or a mark or policy cell written by SQL with no re-record. So a
  page counts only while the copy its audience is served now is ready and is
  the copy (by its sha) the row was read from, under this `TEXT_VERSION`; an
  item only while a render of its version now is the row's own sha. This
  check reads no re-record stamp, so a reset `rerecord_seq` makes no row a
  hit.
- **Two hundred issues** (`sql.ts`, `copy-shas.ts`). What makes a page a hit
  is asked once a file, not once a page, and the live checks are asked for
  all the files of a page of hits together. A stored copy's bytes are hashed
  once: the hash is kept in the process under the row's id, its `xmin` and
  the time the database server started. Any write to the row changes the
  `xmin`, and a restore or a failover changes the start, so
  a copy that changed is hashed again.
  `startCopyWarmer` hashes the copies served now after a start, and new ones
  each minute, ahead of the first search.
- **Order.** Best match first; equal matches newest first, a loaded
  newsletter issue by the month in its slug (`content/issue-order.ts`), as an
  older issue is loaded long after it was printed.
- **Stale rows cost nothing to refuse** (`sql.ts`). A row is no row of the
  statement while its item has an active mark, in a category the audience is
  not shown, written after the row (after the version's last re-record for
  an item, 0035 `version_rerecorded.at`; after the file's newest ready copy
  for a page, an edition's file taking the marks of every item it prints).
  Nor is an item's row while its version has not been re-recorded since the
  last write to a policy cell (0032 `version_rerecorded.seq` against
  `policy_change_epoch`): a cell written by SQL, or by the app role through
  `redaction_propose`, re-records nothing. No live check runs for such a
  row, so a search's time does not say that a word it withholds matched.
  That holds only until the next put for that version: `search_item_put`,
  which the app role holds, stamps the re-record on any put whose sha is
  still the ledger's current output, so after a mark written by SQL a put of
  the stale row (by the app role, or a render taken before the mark and put
  after it) brings it back to the live check (time only; the check still
  refuses it) until the next re-record replaces it.
  And the refusal holds only while the stamps rise. An owner who resets
  `rerecord_seq`, or a ledger head stamp ahead of the clock (two
  transactions then share a stamp), can let such a row reach the live
  check again (time only; the check still refuses it) or keep a current one
  out, never make it a hit. No role the app or the worker holds can do
  either.
- **How stale rows come back.** The worker's boot sweep makes and reads each
  copy of a new engine or `TEXT_VERSION`. The boot backfill renders every
  published item for both audiences and re-records each whose render is not
  its ledger row's output (a lens change, bumped or not, or a mark or cell
  written by SQL), then each not re-recorded since a policy cell was last
  written. Until then such an item is not found; after a cell written
  outside the API that is until the next boot.
- **Snippets.** `ts_headline` over the row's own text, for the page answered
  only. The words found sit between U+E000 and U+E001; the text is plain,
  never markup.
- **Limits** (`query.ts`, `limits.ts`). 2 to 100 characters after trimming
  and NFKC, at most 8 words, pages 1 to 10. Ten searches a second with a
  burst of twenty and four at once, for the whole API, else
  `RESOURCE_EXHAUSTED`. One read-only snapshot whose statements end after two
  seconds (`DEADLINE_EXCEEDED`).
- **Query language.** `websearch_to_tsquery`: words, a quoted phrase, `or`
  and a leading hyphen. No prefix or wildcard. A query of stop words only,
  or one that only leaves words out, finds nothing.
- **Log.** One line a search: audience, query length, word count, hits and
  milliseconds. Never the query. No audit row.

### The api-gate check

`.github/workflows/api-gate.yml` runs every test in `test/gates` on every push
and pull request, whatever it touches, as the check run `api-gate`, which the
branch ruleset requires. It has no paths filter, so it always reports. It runs
the tests on a throwaway Postgres, then `scripts/gate-results.ts` fails the job
unless every gate test file ran and every test passed: vitest alone passes a
skipped test, and the catalog test skips without its database.
`test/gates/api-gate-workflow.test.ts` fails if the workflow gains a filter, is
renamed, or stops running or checking the gate tests.

## Schema

Raw SQL in `migrations/NNNN_*.sql`, applied by `scripts/migrate.sh` (ported
from fc-coordinator: psql, one transaction per file with its ledger row, a
sha256 provenance check, an advisory lock). An applied file is never edited:
fixes go forward in a new file (`0007_a2_fix.sql` carries the A2 challenge).
Two roles: `nwfl_migrator` owns the schema; `nwfl`, the role the service
connects as, reads and writes rows only, with no TRUNCATE and no temporary
tables.

The rules the database itself enforces:

- the publishing workflow moves only along its transitions (a version:
  draft, ready, cleared (approved, not yet published), approved (published),
  superseded or discarded, never ready straight to approved; an item: draft,
  ready, published, withdrawn), everything starts as a draft, a version's
  authored content freezes at ready and everything freezes once it is
  approved, but for a cleared version going back to draft without its
  approval, and an item's live version is always a published one; an editor
  of a version approves it only by break-glass or under one approver, and a
  version so approved is published by someone else (`0029`);
- `content_link_check` (0030) is append-only the same way, and takes a
  reviewer's answer only for a ready version at its ready time as it stands,
  from someone who did not edit it;
- `audit_event` is append-only by grant and by trigger, the database numbers
  and times each event, and its payload never holds a membership number or a
  last name under any spelling; `content_version_editor` is append-only and a
  version is never deleted;
- a picture set (0049, event pictures) goes to ready, approval and publishing
  only while every question about each picture is answered, in texts a reader
  can see, and only at READ COMMITTED; from ready on its
  pictures, texts and places are frozen; it is never for the newsletter, an
  edition (a pin, its layout, every issue) or email; a picture that is taken down is refused to everyone at
  once and for good, and its id is never used again; a version made from the
  live one keeps its pictures but a removed one. Two open questions of the
  group (may a picture show people who were not asked; may a public text name
  anyone) are one row, `picture_rule`, which only the Admin changes
  (`picture_rule_set`, audited); it starts at the stricter answers. Sets start
  CLOSED: none becomes ready, approved or published and no picture is given out
  until the app role may call `picture_take_down` (a later migration, with the
  API's own call) and the schema's owner runs `SELECT picture_sets_open(true,
  'system:<the release>', NULL)`, a step taken once the API that shows sets is
  live; the app role cannot run it;
- a member's home has no street address, city or link; a `.docx` is
  officers-only; an edition's hosted PDF is a public file of that edition;
- a sign-up keeps the first name, last name and membership number it typed
  (0028) until a member's account is removed, which erases them from every
  decided sign-up of that person, or the Admin erases
  the record whole (0036); the number changes only by the Admin's correction,
  with its audit row, and the names change only on an approved sign-up, the
  member's profile; `affiliate` needs a recorded grant;
- a decided sign-up keeps its decision (0009); only a rejected one can be
  reopened, by whom and when recorded together, and a reopened row never
  changes again but to be erased (0026, 0036). An erased row holds no name,
  number or email, and changes no more, but that a rejected one can still be
  reopened. A person has one sign-up at most that is not
  reopened, and an account row is deleted only as a reopening deletes it: a
  rejection's closed account (removed, never approved, granted or checked).
  A sign-up row is never deleted: the app role holds no DELETE on it, and a
  trigger refuses deleting a decided one for every role (0026).

Accepted residual risks, with no code against them:

- The schema owner can disable a trigger or drop a constraint. The migrator
  role runs migrations only; the service never connects as it.
- A deleted or erased sign-up's names, number and email still exist in dead
  row versions until vacuum, in Postgres WAL and in backups until they age
  out; pg-nwfl's backup retention (fc-infra `tenants/nwfl/pg-nwfl.yaml`, `retentionPolicy: "3m"`, a daily base backup) bounds how long: about three months.
  The planner's statistics (pg_stats) are refreshed by every erasure (0036),
  so they hold none of it; since 0037 the app role and the owner are shown
  none of them for the tables of 0037 (below), only a superuser is.
- Free-text fields (an event's detail, a send-back note) could hold someone's
  contact details if an officer types them. The approval screens for members
  have no notes field at all.

### Row-level security (LGN4-RLS, 0037)

pg-nwfl logs to csvlog, which writes an error's DETAIL even under terse
verbosity, and a CHECK's DETAIL is the whole row ("Failing row contains
...") and a unique's is its key. `0037` turns row-level security on, and
FORCEs it, on every table that holds what a member or an officer types or a
member's or officer's sub, with one policy, `lgn4_grants_only`, PERMISSIVE
FOR ALL TO PUBLIC USING (true) WITH CHECK (true). Postgres then builds no
such DETAIL for any role but a superuser; the SQLSTATE and the constraint's
name stay. The policy admits every row to every role for every command, so
the grants alone decide access, as before (test/migrations/rls-0037.test.ts
checks every role, table and command before and after).

Ops notes:

- Hand writes run as `nwfl` or `nwfl_migrator`, never as `postgres`: a
  superuser bypasses RLS, so its errors still log the row.
- A logical dump runs as `postgres`, or with `pg_dump --enable-row-security
  --inserts`. As the owner, pg_dump (row_security = off) errors on these
  tables, and `COPY ... FROM` is refused for a role under RLS. CNPG's
  backups and the restore drill are physical and not affected.
- After a roll, this lists exactly the tables of `0037` and those a later
  migration forces it on (the last is `0048`, `signup_late_check`):
  `SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relrowsecurity AND relforcerowsecurity ORDER BY 1`.
- The rollback is `rollback/lgn4_rls_off.sql`, outside `migrations/` so the
  Job never applies it by itself; its header gives the steps (copy it in as
  the next number).
- Foreign-key actions run with FORCE off (SECURITY_NOFORCE_RLS). That keeps
  access the same, but an error raised inside an action would log the whole
  row: a CHECK re-checked by ON DELETE SET NULL or SET DEFAULT or by ON UPDATE
  CASCADE, or a BEFORE trigger on a table an action deletes or updates rows
  of. rls-0037.test.ts (CASCADE) checks, in schema public:
  - every foreign key on a listed table, or pointing at one, is ON DELETE
    CASCADE or NO ACTION and ON UPDATE NO ACTION, and none of its key columns
    has a name like a member-typed column's;
  - every foreign-key action in the schema is followed to the table it
    deletes or updates rows of, and each BEFORE trigger it fires there must be
    a reviewed one whose function body is pinned by md5(prosrc) (today only
    `pdf_copy_link_guard`), writes no listed table and formats only TG_OP;
  - no rule (other than a view's) sits on such a table or on a listed table.
  It does not yet check, and a later unit adds: a trigger's WHEN clause or any
  other change to its definition beyond the function body; SET NULL or SET
  DEFAULT between unlisted tables whose new value meets a DEFAULT or a domain
  CHECK; any schema but public; a function's proconfig; and key columns by
  their type (today they are checked by name only).
  Until the default-deny guard (LGN4-GUARD) lands, any new migration that
  adds or changes a foreign-key action, a trigger, a rule, a domain CHECK or
  a non-constant DEFAULT needs an explicit review, in its own challenge, of
  what runs inside a foreign-key action with row security off.
- Not covered: an input-syntax or range error (22P02, 22007, 22003) puts the
  value in the MESSAGE, and a statement with literals instead of `$n` logs
  them in STATEMENT.

### A change of the redaction policy by decision

On the site, only an officer changes what an audience is shown, and the
database holds that too: `redaction_propose` and `redaction_approve` refuse
any caller without the officers group, and any caller named `system:`.

A change the group has decided and an operator carries out has a function of
its own, which only `nwfl_migrator` may run:

    SELECT id, status FROM redaction_system_change(
      'nwflorida', 'members', 'member_address', 'show',
      'name-of-the-decision', 'Who decided it, when and why, in words.')

- Run it as `nwfl_migrator`, never as `postgres` (see above) and never by
  giving the function to `nwfl`.
- In the same transaction call `recordAll` (`src/ledger/ledger.ts`), as
  ProposeRedactionChange does, so that the ledger says what each audience is
  given. A script does both: it takes `createPool` with `nwfl_migrator`'s
  login in its environment, then `inTransaction`
  (test/redaction/system-change.test.ts runs exactly that).
- It records the change as proposed by `system:<decision>` and adds an audit
  row of its own, `redaction_system_change`, with the reason. The caller adds
  none.
- A change that shows the public more still waits for an officer's approval
  while the rule is two people.

## Versions

- Node 24 LTS (`.nvmrc`, the Dockerfile base, and the fc-shared engines floor).
- TypeScript 6.0, not 7: typescript-eslint 8.72 declares
  `typescript >=4.8.4 <6.1.0` as its peer range.
- `@types/node` follows the Node 24 runtime, not the newest major.
- fc-shared 1.7.0 is vendored; see `vendor/README.md`.
- buf comes from the `@bufbuild/buf` npm package, so CI and a laptop run the
  same version.
- yaml 2.9.1, a dev dependency, parses the workflows in the api-gate
  self-check.
- jose 6.3.1 verifies tokens: RS256 with an RSA key, ES256 with a P-256 key,
  ES384 with a P-384 key, and nothing else.
- `@opentelemetry/exporter-trace-otlp-grpc` 0.300.0 is the release built on
  sdk-trace 3.0.0 and core 3.0.0, the versions pinned here; 0.301.x needs
  sdk-trace 3.1.x, so the four move together or not at all.
