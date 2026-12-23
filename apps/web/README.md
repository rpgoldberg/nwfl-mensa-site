# nwfl-mensa-web

The web gateway for the Northwest Florida Mensa site: an Astro server that renders the public pages and, later, the officer and member areas. Every page is plain HTML that works with JavaScript off.

## Run it

```sh
npm ci --ignore-scripts
npm run build
npm start            # http://localhost:8080
```

`npm start` runs `server/serve.mjs`: Astro's standalone handler behind the site policy (`server/policy.mjs`), which puts the security headers and the cache rule on every response, prerendered pages and assets included. The cache rule: an anonymous page is `public, max-age=60, stale-while-revalidate=60`; a request with the session cookie, or a response that sets a cookie, is `private, no-store`; any error (4xx or 5xx) and `/healthz` are `no-store`; hashed build assets are cached for a year.

## The API

Home, Events, the calendar (`/events`, `/events/<id>`, `/calendar.ics`, also at `/events.ics`, and each event's `.ics`), Officers, Finances and News read nwfl-mensa-api when `API_URL` is set, for example `http://nwfl-mensa-api.nwfl-site.svc.cluster.local:50051`: an origin only, `http:` (h2c; the Linkerd proxy adds mTLS on the hop) or `https:`. `API_TIMEOUT_MS` (default 3000) bounds each call.

- The site speaks the gRPC wire protocol only (`@connectrpc/connect-node`'s gRPC transport over HTTP/2), never Connect or gRPC-Web, and reads only: `ListOccurrences`, `GetOccurrence`, `ListSeries`, `GetRoster`, `ListPublishedItems`, `ReadFile`, `GetLinkTarget` (`src/lib/api/client.ts`).
- Every call goes out as the public: no Authorization header and no cookie, whoever is reading. The API decides the audience from what it receives; the site never claims one.
- Public events and public items only: a members event or item never reaches a page or a feed, even if the API sent it in full (`src/data/live.ts`).
- When the API fails or does not answer in time, the page says in plain words that the section is temporarily unavailable, with status 503 and `no-store`. The API's own message is never shown, and is logged only by call and code.
- News lists the newsletter's issues as the issue loader publishes them (`../api/README.md`, "Loading a newsletter issue"): public DOCUMENT items titled `Pensa Mensa, <Month>-<Month> <Year>` (a December issue `Pensa Mensa, December <Year>-January <Year+1>`), newest first by the months the title names, each opened in the site at `/read/<id>` (PDFVIEW, below), with a small "PDF file" link to its public PDF at `/documents/<id>.pdf`. By each public copy a notice says some personal details are hidden for privacy and members can sign in for the full issue ("sign in" a link only where sign-in works). The title and summary are shown as the API sent them; the slug is never read. A members or officers file, a file's sha256 and its size are never shown. Until the API has an issue, News keeps its bundled sample and says it is one.
- The leaving page `/out/<id>` (LINKS L4): a link in our PDF copies points here by an opaque id, never by its URL. `GetLinkTarget` (with the reader's token, as for the PDFs, and again as the public when that read finds nothing: an officer is served the original) says where it leads for this reader now; anything else is one 404. The page shows the host large in ASCII, the full URL, the last check, Continue (a new tab, `rel="noopener noreferrer"`) and Back to the newsletter, the reader at `/read/<id>#page=N`. A "Next time" form posts to `/prefs` and sets `__Host-nwfl-links`: guard (the default), countdown (5 seconds, Stop; `public/scripts/out.js`; the guard with no script) or direct (303); the same choice is under Aa ("Leaving the site") on every page. Anything the reader does during the countdown but Stop (a focus, input, press or key) ends it too. A mail link always shows the page. Never stored, `Referrer-Policy: no-referrer`, `noindex`, and `Disallow: /out/` in robots.txt.
- The reader `/read/<id>` (PDFVIEW): the issue drawn in the site with pdf.js's core API (`pdfjs-dist`'s legacy build, served from `/_astro/`; never pdf.js's `viewer.html`), from the same-origin `/documents/<id>.pdf` only, never an address from the query, so the copy is whichever the site serves this reader; the page says "Public copy" or "Members copy" and is cached as that file is. Visible 48 px controls (zoom out, the zoom, zoom in, fit width, the phone's default, and fit page, the computer's; previous, the page box, next), a text layer and the copy's links (`/out/<id>` in the same tab); pages drawn as they come near (`public/scripts/viewer.js`). Open in another app links the file in a new tab; Download asks for `/documents/<id>.pdf?download=1`, the same file as an attachment. Without JavaScript it says the reader needs it. No CSP change: the worker is a same-origin module (`worker-src 'self'`); no eval, no WebAssembly, no `blob:`. `READER_PICTURES=sort` (off unless exactly that; DARKPDF-IMAGES) sorts each picture in the dark view from its drawn pixels (`public/scripts/viewer-picture.js`): ink on white and light screenshots are recoloured with the page, a dark badge on white loses the white round it, and photos, QR codes and slanted pictures stay as printed; light, high contrast and Light pages are unchanged. Off, the reader's markup and behaviour are as before.
- Without `API_URL` the pages keep their bundled content, as the public-only canary runs: no events (Home and Events say so, and who to ask), an empty `/calendar.ics`, and the sample roster and figures.
- The calendar and the newsletter moved with their nav words: `/calendar` and `/newsletter` answer 301 to `/events` and `/news` (query kept), and an old event page to `/events/<id>`. `/calendar.ics` stays, as phones subscribed to it must keep their feed (`server/redirects.mjs`). A public-only build never reads the API. A malformed `API_URL` is logged at the first read and every live page answers 503.

The client code under `src/gen` is generated from the API's protos (`../api/proto`, the one source of truth) by `npm run proto:generate` (`buf.gen.yaml`) and committed; `test/proto-gen.test.ts` regenerates it and fails on any difference, and `web.yml` also runs when the protos change. The e2e suite runs the site against `e2e/api.mjs`, a stand-in that serves made-up data from the same generated descriptors over the gRPC wire protocol only, against a second server whose API never answers, and against a third whose API has published no issue of the newsletter.

Every cookie the site sets is host-only (`__Host-` prefix, `Secure`, `Path=/`, no `Domain`). Chromium keeps such cookies on `http://localhost`, so local work in Chromium needs nothing more. WebKit (Safari) refuses them over plain http even on loopback; for it, run the test TLS edge in a second terminal (`TLS_PORT=8443 UPSTREAM=http://127.0.0.1:8080 node e2e/tls-proxy.mjs`) and open `https://localhost:8443`.

## Request limits

- Astro reads at most 64 KiB of any request body (`bodySizeLimit`; its default is 1 GB). `/prefs` reads at most 4 KiB and answers 413, whether the body is declared or chunked.
- A POST, PUT, PATCH or DELETE that carries neither an `Origin` header nor `Sec-Fetch-Site: same-origin` is refused with 403 before Astro sees it; with either, Astro's origin check decides.
- At most `MAX_CONNECTIONS` connections are open at once (`server/connection-limit.mjs`; default 256, a whole number from 32 to 4096, anything else refuses to start). All but 16 may be served at the same time, and at most 60 requests with a body. Past the limit, a new connection closes the one that has waited longest without a request, never one being served. When every place is taken, a request gets a short 503 page, "The site is very busy", with `Retry-After: 30`; `/healthz` is still answered.
- In production each visitor has a share (`server/visitor.mjs`): 120 requests in progress, 10 of them with a body, 24 MiB of large answers, 12 of them for files that are no PDF, and 400 new requests in ten seconds. A page is about 15 files, so a family or an office behind one address can open at least six at the same moment. Past the share, that visitor gets a short 429 page. The visitor is the address in `CF-Connecting-IP`, an IPv6 address by its /64, and only when the mesh names the tunnel as the caller (`l5d-client-id`). All other requests share one small share: 16 in progress, 4 with a body, 10 MiB (6 for files that are no PDF), 100 in ten seconds. As long as no request since the start has named its visitor, nobody is held to a share, only to the site's totals, and the server logs a warning, `no request names its visitor`, with a count, at once and then hourly: the tunnel's identity or the header is missing, so check the mesh. An address is held in memory for at most ten seconds after its last request, and is never logged.
- Large answers have two totals, measured together, and each answer counts in one of them until its reader has taken all of it. A PDF counts in `PDF_MEMORY` (`src/lib/pdf-answer.ts`). Any other answer over 128 KiB, such as the viewer's files, counts at its size or 4.1 MiB, whichever is less, in 24 MiB (`LARGE_BUDGET`, `server/connection-limit.mjs`). Both count in the visitor's share. Past a total, a page asks the visitor to try again in a minute. A reader who takes nothing is let go after 30 seconds and the time that 20 KiB a second needs for the file, and any reader after five minutes, or that same time for a bigger file.
- Pages are started a few at a time, after new connections have been let in, so that the health check and the refusals do not wait behind all of them.
- These refusals have no span and no access line of their own, except a large answer's: the server logs `connection limit reached` with counts, at once and then at most once a minute. Many in `unnamed` mean that some visitors reach the server without the tunnel's identity.
- A connection has 10 seconds to send its header and 30 seconds for the whole request (408 after that, checked every 5 seconds), and is closed after 120 seconds with no byte either way, unless a large answer is on it.
- The defaults suit a pod of 256 MiB. Setting `net.ipv4.tcp_wmem` to `4096 16384 131072` in the pod's `securityContext.sysctls` (a safe sysctl since Kubernetes 1.32) is optional and leaves more memory free. Raise `MAX_CONNECTIONS` only together with the pod's memory.
- The machine route (`server/machine-route.mjs`, MACHINE-ROUTE): with `API_URL` set, and never in a public-only build, the site serves `LinkCheckService` and `NewsletterService` in the Connect protocol at `/nwfl.mensa.v1.LinkCheckService/` and `/nwfl.mensa.v1.NewsletterService/`, for the machine clients on an officer's PC (the tunnel carries no gRPC). Each call is a POST to one method those services define, with a bearer and a body of at most 200 KiB, and is forwarded to the API over its gRPC client with the caller's `Authorization` header only; the API does all the auth. Anything else under the two prefixes is 404, at most 4 calls run at once, and no answer is stored or sets a cookie. A POST to the two prefixes needs no `Origin`, as those clients send none; the rule above holds everywhere else.
- Each page has one address. The server decodes a request's path once, before anything decides on it (`server/path.mjs`). A path with anything still encoded after that, an encoded `/` or `\`, a control character, a dot segment or an empty segment, or broken encoding, is the site's 404. Any other way to write an address (an encoded letter, `.html`, `/index.html`) is a 301 to the clean one for GET and HEAD, query kept, whether or not anything is there, and a 404 for any other method. A slash at the end is answered as before. `node scripts/path-table.mjs <base URL>` asks a running site a table of such spellings. Only a plain file name under `/_astro/` is cached for a year.
- Node's own HTTP parser answers a malformed request (400) or oversized headers (431) before any of this code runs, so those two responses carry none of the site's headers. Their bodies are empty, and Cloudflare fronts the site.

## Check it

```sh
npm run lint
npm run typecheck
npm run test:coverage   # unit tests, 85 % line and branch gate
npm run build && npm run e2e   # Playwright: Chromium and WebKit (iPhone), axe, over https
npm run build && npm run e2e:long   # the ten-minute sign-in test (@long), nightly in web-long.yml; fails if it was skipped or not found
```

## Secrets and people

The repository is public with its whole history, so nothing secret and no real person's contact details go in. `npm install` points git at the repository root's `.githooks/`, whose pre-commit hook runs gitleaks 8.30.1 (pinned in the root's `scripts/gitleaks.sh`, by image digest when no local copy of that exact version exists) over the staged changes. The root's `secrets` workflow scans every commit; `npm run secrets:scan` does the same by hand. Fixtures and placeholders use made-up people, example.org addresses and 555-01xx numbers; the root's `scripts/made-up-people.mjs` checks the addresses and numbers across the repository, in CI and in the unit tests.

CI for this app is the root's `.github/workflows/web.yml`; it runs when `apps/web` changes.

## Sign-in and sessions

Sign-in needs `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_REDIRECT_URI`, `OIDC_POST_LOGOUT_REDIRECT_URI` and `SESSION_KEY` (`openssl rand -base64 32`); without them the site runs with everyone signed out. In production (`NODE_ENV=production`, as in the image) it also needs `SITE_ORIGIN`, which must be exactly one of the frozen profiles in `server/auth-config.mjs` (`SITE_PROFILES`):

| `SITE_ORIGIN` | Issuer origin | `OIDC_REDIRECT_URI` | `OIDC_POST_LOGOUT_REDIRECT_URI` |
|---|---|---|---|
| `https://canary.nwflmensa.us` | `https://login.nwflmensa.us` | `https://canary.nwflmensa.us/auth/callback` | `https://canary.nwflmensa.us/signed-out` |
| `https://nwflmensa.us` | `https://login.nwflmensa.us` | `https://nwflmensa.us/auth/callback` | `https://nwflmensa.us/signed-out` |

`OIDC_ISSUER` must then be https on the profile's issuer origin at `/application/o/<slug>/` (an Authentik provider; exactly that origin and path, with no port, user, query or fragment, not even an empty `?` or `#`), and the two redirects must equal the profile's exactly. Anything else turns sign-in off; the server logs `sign-in is off` with the reason at start, naming settings and the profile's own values but never a value it was given. There is no nwflorida.us profile: the public domain waits on the ExComm, and adding it is one row and its tests. Outside production no profile is read, so the tests and the e2e suite use their local provider. A valid `SITE_ORIGIN` is also the origin the site falls back to for a Host it does not know (`server/public-hosts.mjs`). The session cookie is host-only on the callback's origin, so in production `/sign-in` asked for on any other host (www, the old domain, a host the site does not list, a trailing dot) answers the same fixed 303 to the profile's `/sign-in`, with the same return when it is a path on this site, never stored; a callback on another host is refused. The edge must pass the reader's Host unchanged, or the profile's own `/sign-in` would send the reader to itself. Outside production only the site's listed hosts are sent on, and a local run signs in where it is.

For the canary, with fc's F-D1 provider, the cluster sets exactly:

```sh
NODE_ENV=production            # the image's own
SITE_ORIGIN=https://canary.nwflmensa.us
OIDC_ISSUER=https://login.nwflmensa.us/application/o/nwfl-site-staging/
OIDC_CLIENT_ID=nwfl-site-staging
OIDC_CLIENT_SECRET=<client_secret from OpenBao secret/nwfl-mensa/site/oidc-staging>
OIDC_REDIRECT_URI=https://canary.nwflmensa.us/auth/callback
OIDC_POST_LOGOUT_REDIRECT_URI=https://canary.nwflmensa.us/signed-out
SITE_GROUP_PREFIX=mensa-nwfl-
SESSION_KEY=<32 random bytes, base64>
```

The API gets the same issuer and prefix (`SITE_OIDC_ISSUER`, `SITE_GROUP_PREFIX`) and `SITE_OIDC_AUDIENCE=nwfl-site-staging`. Sign-in pages say, in plain words, that this is not the reader's American Mensa password: the site never asks for that one. The provider must use `client_secret_post` and put the chapter's groups in the ID token. `SITE_GROUP_PREFIX` (default `nwfl-`, e.g. `mensa-nwfl-`) names them; the session keeps only those, by their internal `nwfl-` names (`server/groups.mjs`), and the API must be given the same value. A malformed prefix, or a one-word prefix other than the default, turns sign-in off. A groups claim that is not a list of strings refuses the sign-in, as the API refuses such a token. The session keeps at most 20 groups after the rename, while the API reads them all from the token, so a person with more than 20 can only get less on the web side, never more. A session lasts 8 hours from sign-in for an officer and 14 days for a member, renewed on use; the server refuses any session past those limits, whatever its cookie says. **Rotate `SESSION_KEY` whenever `SITE_GROUP_PREFIX` changes.** A session holds the role names it was given at sign-in, so without a new key an officer session from the old prefix keeps its role for up to 8 hours, and a member session for up to 14 days.

Sessions and their tokens are held in the server's memory, so **the site runs as one replica until W5a**, which moves them to a shared store behind the API; the server logs `session_store: memory (single replica)` at start. A session is valid only while its record is there: sign-out deletes it, so a copy of the cookie is dead at once, and a restart signs everyone out.

`SITE_ADMIN_CONTACT` (optional) is the Admin role's mailbox, one plain address. The sign-up form's line by the membership number (it can't be changed once sent; contact the site administrator to correct it) links it as a mailto; unset or not one plain address, the line links the officers page instead, never an empty or broken link. The sign-up's first name is prefilled from the ID token's `given_name` when the provider sends one.

The account page links to the sign-in server for Add a passkey (`SITE_PASSKEY_ADD_URL`, default `https://login.nwflmensa.us/if/flow/nwfl-authentication/?next=%2Fif%2Fflow%2Fnwfl-passkey-add%2F`: sign in there first, then on to its passkey flow) and Change password (`SITE_PASSWORD_CHANGE_URL`, the stage's `/flows/-/configure/<stage uuid>/` page; no link while unset). Each must be exactly https on `login.nwflmensa.us`, with no port or fragment: Add a passkey the default as written, `/if/flow/<slug>/` or `/flows/-/configure/<stage uuid>/`; Change password the configure page only. Any other value is refused, its link not shown, and the server logs `account link refused` at start, naming the setting, never the value.

`OIDC_TIMEOUT_MS` (default 8000; a whole number from 1000 to 30000, or sign-in is off) bounds each call to the provider, discovery and the token call; openid-client's own default is 30 s. The code is never sent twice: it is single-use. A callback with a current transaction and the right state, refused as used or failed on a timeout, a broken connection or a 5xx whose body is not an OAuth error object (an edge's page or Cloudflare's JSON error), starts one fresh sign-in instead (`/sign-in?fresh=1`), back to the reader's page and asking again if they had. No cookie of its own: the mark is sealed in the new sign-in's transaction, so that round's own refusal shows the page. A transaction missing, older than ten minutes, dated ahead or unreadable, a mismatch, or any `error=` from the provider (a cancel) never takes it: those show the page as before. The server logs one access line per request (`msg: "request"`: method, path without its query and cut to 512 characters with `path_cut`, status (499 when the client gave up first; 500, or the 5xx already sent, when a fault on our side cut the answer short), ms, and the trace id as its request id), none for `/healthz`; the calendar feed, a target that is no path and a machine call each keep their own line instead, so every request has one.

The public-only build (`npm run build:public-only`, or the image's `PUBLIC_ONLY=true` build argument) has no sign-in at all: every sign-in route is the 404 page at its one address, and the server ignores any `OIDC_*` or `SESSION_KEY` it is given, and logs that it did. The build writes `dist/build.json` so the server knows which build it is.

## Traces

Each request is one server span with the trace id its log lines carry (`server/telemetry.mjs`); the API's span for a call made while serving it is its child. The span is named by route class (`server/route-class.mjs`: a word from a fixed list, `other` for anything else, never a path) and carries three attributes: `http.request.method` (a standard method, else `OTHER`), `http.route` (the class) and `http.response.status_code`. A 5xx is an error with no message; a fault adds one `exception` event with its type only. `server/span-redaction.mjs` drops anything else at the exporter: other attributes, links, trace state, other events. The health probe has no span.

Export is off unless `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` is set (OTLP gRPC; `OTEL_SDK_DISABLED=true` or `OTEL_TRACES_EXPORTER` other than `otlp` switch it off): then no exporter is built and nothing goes on the network. With it on, the queue is bounded, a request never waits for export, shutdown flushes for at most 2 s, and the server logs one line at start (`trace export on`) and one at stop with the counts of spans exported and dropped.

## Image

`docker build --build-arg REVISION="$(git rev-parse HEAD)" -t nwfl-mensa-web .` builds a Node 24 image that runs as uid 10001 with a read-only root; mount `/tmp` writable and nothing else. It listens on 8080 and answers `/healthz`. The build fails without `REVISION`, the full commit sha, which the image carries as its `org.opencontainers.image.revision` label; CI reads it back with `apps/api/scripts/image-labels.ts` after every build.

## Fonts

Atkinson Hyperlegible (body) and Lexend (headings) are self-hosted from the `@fontsource` packages; nothing is fetched from Google at runtime. Both are under the SIL Open Font License 1.1, served beside the fonts at `/fonts/OFL-Atkinson-Hyperlegible.txt` and `/fonts/OFL-Lexend.txt`.
