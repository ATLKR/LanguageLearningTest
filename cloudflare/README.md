# french-tutor worker

The deployed app. One Worker at `https://learning.allenlabs.org` serves the
practice page, the Allen Labs SSO session, the Colab GPU grant, the live
control/media endpoints (`gpt-live-1.2` browser-direct WebRTC audio+video with
`gpt-6-luna` delegation and WS voice fallback, or Gemini 4 Live over WebSocket)
that drive the avatar, and the writing-correction endpoint. Entry point:
`index.worker.js`.

The avatar engine itself is not here. `colab/` runs the face on a Colab GPU and
this worker only hands out the grant it needs; see [`../colab/README.md`](../colab/README.md).

## Pieces

| Path | Role |
|---|---|
| `index.worker.js` | Router, origin checks, owner gate, asset serving, CSP |
| `src/auth.js` | SSO login/callback/logout, signed session cookie, `readSession` |
| `src/link.js` | Google Colab OAuth (PKCE), sealed link cookie, KV copy of the grant |
| `src/cache.js` | Delivery of the pinned lipsync weights from R2, gated by a sealed short-lived token |
| `src/lesson.js` | `Lesson` Durable Object: one live session per owner, memory, resume, WebRTC control/lipsync |
| `src/webrtc.js` | OpenAI `gpt-live-1.2` WebRTC SDP relay (`POST /v1/live/sessions`), session config, server-side termination |
| `public/` | The practice page (`practice/`), the built face scene (`practice/dist/`) |
| `src/*.test.mjs` | Test suite |

## Routes

Everything outside `/healthz`, `/robots.txt`, `/practice/*`, `/auth/*` and
`/api/cache/*` requires a session cookie and passes the owner check below. Past
`/robots.txt` any request whose URL origin is not `PUBLIC_ORIGIN` gets
`403 invalid_origin`, and `/api/live` plus `/api/live/stop` also require an
`Origin` header that matches it.

| Route | Method | Notes |
|---|---|---|
| `/healthz` | GET | `{"ok":true}`, no auth, logs one line |
| `/robots.txt` | GET | `Disallow: /` |
| `/`, `/practice` | GET | 302 to `/practice/` |
| `/practice/*` | GET | Static assets, `no-cache` except the face photographs (1 day) |
| `/auth/login` | GET | Redirect to the SSO issuer |
| `/auth/callback` | GET | Exchange the code, set the session cookie |
| `/auth/logout` | GET | 302 to `/`, clears the session and both Colab cookies |
| `/colab/login` | GET | Start the Google grant flow (`prompt=consent`, `login_hint`) |
| `/colab/callback` | GET | Seal the link cookie, store the owner copy in KV |
| `/api/options` | GET | `{owner,openai,gemini,colab,linked,writing,renewable}`; non-owner gets `owner:false` |
| `/api/diagnostics` | GET | Runtime report from the Durable Object |
| `/api/live` | WebSocket | `?provider=openai\|gemini&gpu=0\|1&continuous=0\|1[&level=][&memory=0\|1][&transport=ws\|webrtc][&room=][&resume=1]` |
| `/api/live/webrtc` | POST | JSON `{sdp,token}`; owner-gated SDP relay to OpenAI `/v1/live/sessions` bound to active DO control session (API key stays server-side) |
| `/api/live/stop` | POST | `?room=` |
| `/api/writing` | POST | JSON `{text,topic?,level?}`; TCF writing correction via Astra, owner-only, same Origin guard as the socket; nothing stored server-side |
| `/api/cache/lips` | GET | Pinned lipsync weights; needs a 3-minute sealed token, not the session |

A voice socket needs `provider` to be configured and, when `gpu=1` without
`resume=1`, an unexpired Colab link — otherwise `403 link_colab`. Resume can only
attach to the owner's existing room, so it does not spend a new grant. Unexpected
query keys are rejected as `invalid_options` rather than ignored.

When the GPU lesson starts, the renderer is handed `{url,digest,token}` for the
lipsync weights. That token is a JWE for audience `camille-lips-v1` valid for three
minutes and the digest is pinned in `src/cache.js`, so a session cookie alone
cannot pull the bucket and a copied URL goes stale.

## Bindings and vars

Bindings (`wrangler.worker.toml`):

- `ASSETS` — `public/`, `run_worker_first = true`
- `KV` — `0ad3aa48a62148198b4074a88921dee6`
- `LESSON` — Durable Object class `Lesson`, always addressed as `owner`
- `AVATAR_CACHE` — R2 bucket `french-tutor-cache`
- `[[routes]]` — custom domain `learning.allenlabs.org`

Vars: `PUBLIC_ORIGIN`, `SELF_URL`, `AUTH_ISSUER`, `AUTH_SCOPES`,
`WAKE_COOLDOWN=300`, `COLAB_GPU=T4`, `GPU_IDLE_MINUTES=15`,
`API_DAILY_MINUTES=30`, `WRITING_DAILY_MAX=5` (daily paid-usage caps per
Seoul day; counters in KV under `usage:v1:<date>`, seconds and counts only).

Secrets, as deployed: `SSO_CLIENT_ID`, `SESSION_SECRET`, `OWNER_EMAIL`,
`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_OWNER_EMAIL`,
`OPENAI_API_KEY`, `GEMINI_API_KEY`, `ADMIN_TOKEN`. Set them with
`npx wrangler secret put <NAME> --config wrangler.worker.toml`; `secret list`
prints the names without values.

`SSO_CLIENT_ID` and `SESSION_SECRET` decide whether anyone can sign in at all.
`colab` in `/api/options` is false until the three `GOOGLE_*` values exist, so the
UI hides the GPU switch instead of failing on it. `OPENAI_API_KEY` and
`GEMINI_API_KEY` are reported as booleans, never echoed. `ADMIN_TOKEN` is only read
by the legacy gateway (`src/index.js`) and does nothing in this worker.

## Owner gate

`OWNER_SUB` wins when set; otherwise `OWNER_EMAIL` plus `emailVerified === true`.
Production sets `OWNER_EMAIL` and no `OWNER_SUB`, so the email comparison is the
live gate and the SSO must assert a verified address. Everyone else reaches
`/api/options` with `owner:false` and gets `403 owner_only` on every other API;
`ownerConfigured` tells the page whether a gate exists at all. There is exactly one
learner by design; `Lesson` also keeps a single room, so a second tab takes the
session over instead of starting a second.

## Colab link lifecycle

1. `/colab/login` sends the owner to Google with `access_type=offline` and
   `login_hint=GOOGLE_OWNER_EMAIL`, asking for the `colaboratory` scope.
2. `/colab/callback` seals the tokens into `__Host-camille_colab`, bound to the
   session `sub`, and writes the app-wide copy to KV key `colab:owner`.
3. `readLink` prefers the cookie. Without one it falls back to the KV copy and
   renews it when less than 25 minutes remain, so a new browser or a cleared
   cookie does not force a fresh sign-in.
4. The KV copy lives a year and each renewal pushes it out. A scope or credential
   rejection from Google deletes it, so a revoked grant is not retried forever; a
   network failure keeps it.

There is no revoke route: revoking at Google and letting the next renewal fail
clears the copy. Nothing else needs the browser.

## Record switch and memory

The practice page records audio and video so the avatar can mouth along. Two
socket parameters carry the learner's choices, and the page sets both on every
connection:

- `level` — `""`, `a1`, `b1`, `b2`; anything else is `400 invalid_options`.
- `memory` — `1` keeps the lesson, `0` forgets it; absent means `0`.

`memory` is not cosmetic. While it is off, `src/talk.js` calls `clearMemory` for
that learner before seeding the lesson, so the server copy is deleted rather than
merely not written. With it on, `src/memory.js` stores the last twelve messages
(400 characters each) in KV under `memory:v2:<sub>` for 14 days; the page keeps the
last 60 lines in `localStorage`. No subject means no key, so a missing `sub` fails
closed instead of reading a shared one.

Both parameters are in `LIVE_PARAMS`, the router's allow-list, which rejects
anything else on purpose. It once held only the first five keys, so every real
socket was answered `400` because the page also sends these two. Two tests in
`src/router.test.mjs` now hold that line: one signs a session cookie and pushes the
page's own URLs through the real handler, the other reads the page's builder out of
`public/practice/live.js` and fails if it ever sends a key the router would refuse.
Both fail against the previous allow-list.

## Tests

```
cd cloudflare && bun install --frozen-lockfile && node --test "src/*.test.mjs"
```

The suite covers auth, the Colab link, the cache route, the Durable Object, and
the page markup (`src/practice.test.mjs` asserts the elements and labels the
browser harnesses rely on).

## Deploy

```
export CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=9f9fdfcfb6371183304908c2de94513d
cd cloudflare && npx -y wrangler@latest deploy --config wrangler.worker.toml
```

`[build]` runs `bun run build:scene` first, so the face bundle in
`public/practice/dist/` is rebuilt on every deploy.

Verify against the live site by comparing checksums, not by looking at it: a
browser run started seconds after a deploy can read a cached `style.css`
(`CF-Cache-Status: HIT`). `md5sum public/practice/style.css` against
`curl -s https://learning.allenlabs.org/practice/style.css | md5sum` before
trusting any visual check.

## Do not deploy `wrangler.toml`

Two configs in this directory declare the same worker name, and the custom domain
follows the name, so deploying the wrong one replaces the tutor. `wrangler.toml`
points `main` at `index.js`, which exports the `ColabRunner` container-backed
Durable Object and the handler from `src/index.js`: an older gateway
(`/bundle.zip`, `/admin/backend`, `/admin/wake`, `/healthz`, gated by
`ADMIN_TOKEN`). It shares the KV namespace and the `public/` assets with the tutor
but no code, and the test suite never loads it. Deploy with
`wrangler.worker.toml` only.
