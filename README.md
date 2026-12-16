# ai-mail-butler-api-v2
REST API for a Mastra agent using OpenRouter, Gemini, and Composio Gmail. No bundled UI.

## Setup with Supabase

Requires Node.js 24 or newer.

```sh
npm ci
cp .env.example .env
```

Set `BETTER_AUTH_SECRET` to a high-entropy secret of at least 32 characters (for example, generate one with `openssl rand -base64 32`). Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` from a Google OAuth **Web application** client. Register `http://localhost:3000/api/auth/callback/google` as its authorized redirect URI. If you change the public origin, update both `BETTER_AUTH_URL` and the registered redirect URI. Use HTTPS in production.

In Supabase, open **Connect → Session pooler** and use the PostgreSQL URI (port `5432`) to fill in `DATABASE_URL` in `.env`. Keep the query parameters from `.env.example`. Download the Supabase CA certificate from **Database Settings → SSL Configuration** and set both `sslcert` (Prisma CLI) and `sslrootcert` (Node driver) to its absolute path. URL-encode special characters in the password and certificate path. Keep the URL server-side and do not add `mail_butler` to Supabase's exposed API schemas.

Confirm the URL points to the intended Supabase project and back up any existing data before deploying the migration. The initial migration creates the Better Auth tables; it does not copy existing SQLite data. If those tables already exist in the target schema, reconcile or baseline them before deploying.

```sh
npx prisma migrate deploy
npm run dev
```

The API listens on port `3000` by default. Set `PORT` to override it.

- `GET /healthz` returns `200` when the process can serve HTTP.
- `GET /readyz` returns `200` once the API is accepting requests. It does not check Supabase or Google.

## Google sign-in API

Google OAuth still requires a browser. Use a same-origin client, or use `/api/auth/get-session` as the sign-in landing path for an API-only setup.

| Endpoint | Behavior |
| --- | --- |
| `POST /api/auth/sign-in/social` | Send JSON with `provider: "google"`, `disableRedirect: true`, and `callbackURL` set to your same-origin landing path. Navigate the browser to the returned `url`. |
| `GET /api/auth/callback/google` | Google calls this endpoint. Better Auth completes OAuth, sets the session cookie, and redirects to the landing path. |
| `GET /api/auth/get-session` | Returns `{ user, expiresAt }` for a valid cookie session, otherwise `401`. |
| `POST /api/auth/sign-out` | Invalidates the session and clears its cookie. |

Google redirect-based sign-in is identity-only and does not request Gmail permissions or expose Google tokens. Gmail linking is a separate settings action.

For a live smoke check, sign in with Google, verify `GET /api/auth/get-session` returns `200`, then sign out and verify it returns `401`.

## Mail Butler API

All routes below are under `/api/mail-butler`. Use the Better Auth session cookie, send `Origin` matching the origin of `BETTER_AUTH_URL` on mutations, and send `Content-Type: application/json` for `POST` and `PUT`.

| Endpoint | Request / behavior |
| --- | --- |
| `GET /openrouter` | Read key and route status without returning the key. |
| `PUT /openrouter/key` / `DELETE /openrouter/key` | Validate and save `{ "key": "…" }`, auto-selecting the first eligible model and exact endpoint in catalog order, or remove the saved key. |
| `GET /openrouter/models` | List eligible models, exact endpoints, and pricing. |
| `PUT /openrouter/model` | Save `{ "model": "…", "endpoint": "…" }` from that list. |
| `POST /gmail/connect` | Send `{}` to add a mailbox without replacing existing ones. Open the returned `url` in the browser holding the sign-in session. Only one link may be pending at a time. |
| `POST /gmail/callback` | Send `{ "session_uri": "…" }` from the signed-in client that started the link. Returns `{ "linked": true }` or a JSON error; the client owns navigation. |
| `GET /gmail/accounts` | Returns `{ configured, accounts, pending }`. Each account has `accountId`, `state`, and `email` when `state` is `connected`. `pending` is `null`, `link_pending`, `link_expired`, or `disconnect_pending`. |
| `DELETE /gmail/accounts/:accountId` | Disconnect only this mailbox. If revocation fails, refresh and retry that account. |
| `DELETE /gmail/connect` | Cancel or retry cleanup of the pending link without disconnecting any linked mailbox. |
| `GET /gmail` / `DELETE /gmail` | Legacy single-connection endpoints. If more than one connection or link exists, they return `409` with `gmail_account_required`. |
| `GET /gmail/operations` | List direct Gmail operations and their input schemas. Attachment analysis is available only in chat. |
| `POST /gmail/operations` | Send `{ "accountId": "…", "name": "…", "args": { … } }`. Reads return data directly; writes return a review pinned to that account. You can omit `accountId` only when exactly one mailbox is linked. |
| `POST /gmail/reviews/:id` | Submit `{ "approve": true }` (or `false`) for a direct Gmail review. |
| `POST /chat` | Send `{ "threadId": "<UUID>", "message": "…" }` to use verified Gmail accounts without a picker, including in a chat started before linking. Send `accountId` to pin an unbound chat to one linked mailbox, or `accountId: null` for a turn without live Gmail. |
| `POST /chat/resume` | Retired: valid old decisions return `409 chat_review_stale`; never dispatch. |
| `GET /chat/threads` | List authenticated user's threads, with public UUIDs and safe display fields. |
| `GET /chat/threads/:threadId` | Read privacy-shaped history; `pending` is always `null`. Public UUID only. Both reads accept `page=0&perPage=30`. See [history API contract and live acceptance](docs/chat-history.md). |

Set `OPENROUTER_KEY_ENCRYPTION_KEY` to 32 random bytes in standard base64. Saving your own OpenRouter key automatically selects and validates the first eligible route; the response includes `configured`, `model`, and `endpoint`. Use the model picker to change it. If no eligible route exists, the key is saved with `model` and `endpoint` set to `null`; chat remains blocked until an eligible route is selected. Replacing the key selects a fresh default. Catalog order does not imply cheapest or best. The server rechecks the route before inference. Requests can incur charges; catalog prices may change and no spending cap is enforced.

Gmail tools require an active mailbox linked through Composio and a configured model. Set `MAIL_BUTLER_GMAIL_ENABLED=true`, `COMPOSIO_API_KEY`, and `COMPOSIO_GMAIL_AUTH_CONFIG_ID` on the backend to enable Gmail in any environment, including `NODE_ENV=production`. Missing credentials keep Gmail unconfigured. The legacy `MAIL_BUTLER_LOCAL_GMAIL=true` opt-in still enables Gmail only outside production and binds the API to loopback; leave it unset or false on Render.

### Gemini

Apply the Prisma migration, then save a Google AI Studio API key in **Settings → Gemini**. The app encrypts it using the existing server master key. The picker uses `GEMINI_MODEL` (default `gemini-3.5-flash-lite`); after changing it, re-save the key. Billing depends on the Google project; the app does not enforce a spend cap or detect the billing tier.

`GET /gemini` returns `{ configured, model, endpoint: null }`; `PUT /gemini/key` saves `{ key }`, and `DELETE /gemini/key` removes it from the app. To select Gemini, send `provider: "gemini"` to `POST /chat`; omitting it still selects OpenRouter. Both use the same linked Gmail tools, attachments, and owned conversation history. Switching does not require relinking Gmail or starting a new chat.

When selected, Gemini can receive Gmail content and conversation history. Review the [Gemini Developer API terms](https://aistudio.google.com/docs/terms) before using private data: Google says not to submit personal or confidential information to unpaid services and describes limited abuse-monitoring logging for paid services. This adapter does not provide zero data retention.

### Render backend with a Vercel frontend

Keep `NODE_ENV=production`. Set the Gmail variables above in Render, along with the existing database, encryption, and auth settings. Set `BETTER_AUTH_URL` to the frontend's public HTTPS origin and `BETTER_AUTH_ERROR_PATH=/sign-in`. Register `<public app origin>/api/auth/callback/google` in the Google OAuth web client. Proxy `/api/auth/*` and `/api/mail-butler/*` from Vercel to the Render backend before the SPA fallback; the browser and auth callbacks must use the same frontend origin.

Redeploy the backend after changing environment variables. Sign in through the frontend, then check `/api/mail-butler/gmail/accounts`: `configured: true` means the enable flag and credentials are present, not that Composio validated them. Use Connect Gmail, complete the browser authorization, and verify the account returns `state: "connected"` with the expected email. Configure the Composio verification URL below before linking. Run the remaining live checks in [the user acceptance runbook](docs/gmail-agent-access.md) yourself; do not share your keys.

Uploads and direct-action reviews remain process-local and are lost on restarts or Render sleep. Use a single backend instance; horizontal scaling requires shared staging/review storage. Render Free memory may be insufficient for concurrent PDF/OCR parsing; production Gmail enablement does not establish attachment capacity.

Render Free instances sleep after 15 minutes without traffic. Point an external monitor at `GET /healthz` — it is public, unauthenticated, touches no database and no provider, so it is safe to hit every few minutes. UptimeRobot's free plan allows a 5-minute interval, which is enough to keep the instance warm.

```sh
curl https://api.uptimerobot.com/v3/monitors \
  -H "Authorization: Bearer $UPTIMEROBOT_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"friendlyName":"mail-butler-api","type":"HTTP","url":"https://<render-service>.onrender.com/healthz","interval":300}'
```

`interval` is in seconds with a 30-second minimum; the free plan enforces 5 minutes. The monitor only keeps the process from idling out — it does not survive deploys, crashes, or Render-side limits, and a cold start can exceed the monitor timeout and log a false downtime.

Set the Composio project's **OAuth user verification** URL to the frontend's public HTTPS callback (`<public app origin>/gmail/callback` for the Vue app), not the API endpoint. Keep the same signed-in browser session for the round trip.

### Gmail agent permission

Verified linked Gmail grants mailbox access without a separate toggle. Chat requires approval for outbound sends, replies and forwards; other operations such as drafts and Trash do not get an extra approval step. See [Gmail authority and user-run acceptance](docs/gmail-agent-access.md) for scope, model transfer and retention. Direct manual review APIs remain compatible.

## Chat storage and memory

Persistent chat requires `MASTRA_DATABASE_URL`. Use the Supabase **Session pooler** (port `5432`) with the same TLS and CA configuration as `DATABASE_URL`. Mastra initializes its tables on first use in a separate `mail_butler_mastra` schema; the connecting role needs permission to create and update these objects. Keep that schema out of Supabase's exposed API schemas. Prisma does not manage Mastra's tables. Existing local SQLite data is not imported.

`POST /api/mail-butler/chat` accepts `{ "threadId": "<UUID>", "message": "<new turn>" }` with the signed-in session and app origin. It returns newline-delimited JSON: `text` (`text`), `tool` (`id`, `name`, `status`), and either `done` (`truncated`) or `error` (`message`). Setup and validation failures before the stream use regular HTTP errors. A disconnect cancels generation; do not automatically retry an interrupted turn. Run without response buffering on this route. The API rejects overlapping turns for the same account and thread within a server process.

Mastra uses the same account-scoped thread in ordinary and Gmail chat. It recalls the full saved thread without app-level context trimming or step and output-token caps. Provider context, output and rate limits still apply; long threads can cost more or exceed the selected model's context window. The API retains its 64 KB JSON request limit. Gmail tools use Mastra's default scheduling; calls in the same step can overlap. Saved tone, signature, and VIP preferences remain available in Gmail chat, but the model cannot update account-wide preferences while Gmail tools are available. **Observational Memory is off.** Never paste credentials into chat.

Gmail tool inputs, results, extracted text and summaries may persist in PostgreSQL and be reused. An existing chat sees newly verified Gmail links on the next turn without changing its saved history or replaying requests. The assistant asks which mailbox to search if unclear, and searches all verified mailboxes only on request. With no verified mailbox, saved-content discussion remains available without live tools or writable Gmail working memory. Opaque legacy bindings still fail closed. See the [permission contract](docs/gmail-agent-access.md).

When chat prepares a send, `paused` ends the stream with the preview. Submit a new `/chat` turn with its `reviewId` and message `agree` or `cancel`. The five-minute review is process-local, single-use, and bound to the session and thread. Obsolete `/chat/resume` decisions never authorize execution. Disconnecting cancels future live access, not already dispatched Gmail changes; inspect Gmail before retrying uncertain actions. The chat route has no overall deadline; provider, tool, and proxy timeouts may still apply. New chat titles use a shortened, redacted first message instead of a separate model request; existing titles stay unchanged.

On a requested attachment download, the ordinary stream emits `{ type: "attachment", fileName, downloadUrl }`. This is a client download event, not model-generated text. Do not copy the link into chat history, analytics, or logs. Mail Butler does not persist it; [Composio stages the file](https://docs.composio.dev/kb/guide/platform-file-storage), and the signed URL expires independently of the chat.

The opt-in chat test uses a migrated disposable `mailbutler_mastra_acceptance` database on `127.0.0.1` via `MAIL_BUTLER_MASTRA_TEST_DATABASE_URL`; model traffic is intercepted. This does not verify live provider behavior.

Run `npm test` for local checks. Run `npm start` to launch the compiled server.
