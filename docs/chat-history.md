# Chat history API

All endpoints use the existing Better Auth cookie middleware under `/api/mail-butler`, with `Cache-Control: no-store`. No client resource/user ID is accepted.

## List

`GET /chat/threads?page=0&perPage=30`

Returns `{ threads, page, perPage, total, hasMore }`. Threads contain only `threadId`, validated persisted `title` (default `Mail Butler chat`), `createdAt`, `updatedAt`, `canResume`. Dates serialize as ISO strings. Threads sort by `updatedAt DESC`.

`threadId` is the original public UUID, verified against the authenticated user's hashed storage ID. Raw storage IDs, resource IDs, invalid titles and metadata never leave this endpoint. Old records without a verifiable UUID return `threadId: null, canResume: false`; hashes cannot be reversed. All pre-change threads lacking the explicit binding fail closed on retrieval and send with `409 chat_history_route_changed`. Start a new chat; there is no migration, rebinding or legacy-hash fallback.

After the first successful streamed assistant reply, the backend generates a title once under the send/delete lock and persists it before emitting `done`. A separate, tool-free, memory-free Mastra agent uses the selected model and exact pinned endpoint, with no fallback routing, no retries, at most 100 output tokens and a 5-second timeout within the turn timeout. It receives only a bounded, best-effort sanitized version of the first user message, saved as internal `mailButlerTitleSeed` metadata when the thread is created. It never receives assistant replies, mailbox results, saved preferences, or upload metadata. Obvious addresses, URLs and credentials are redacted; prompts and redaction cannot guarantee removal of arbitrary private details. Avoid putting sensitive details in the first message. This extra call can incur model charges and adds up to 5 seconds before completion. Failed/invalid title output uses the shortened sanitized first message; that fallback is persisted, not retried on later turns. Old blank-title threads without a seed receive the default without a model call. Thread listing never calls AI.

## History

`GET /chat/threads/:threadId?page=0&perPage=30`

Returns `{ thread, messages, pending, page, perPage, total, hasMore }`. `:threadId` must be a public UUID, never a storage hash. Missing/foreign threads return `404 chat_not_found` before model-route access. Messages sort by `createdAt ASC` across pages. Every lookup and recall supplies authenticated resource ID, and ownership is checked before recall.

History uses the installed Mastra v1 `getThreadById`, `listThreads`, and `recall({ hideSignals: true })`. `hideSignals` is not privacy redaction. A separate allowlist emits only `{ id, role, createdAt, parts: [{ type: "text", text }] }` for user/assistant display text. System/tool messages, reasoning, signals, raw tool args/results, files, provider metadata, internal upload-manifest suffixes, web links (including private download URLs), and recognizable OpenRouter-style credentials are omitted/redacted. Arbitrary secrets pasted into prose cannot be reliably identified; never paste credentials. This shapes responses only: it does not erase underlying stored data. Titles are length-checked, reject control characters/markup and redact obvious addresses, URLs and credentials before display.

Pagination accepts only `page` (integer decimal string, 0–100000) and `perPage` (1–100); defaults 0 and 30. Repeated/unknown fields, negatives, floats, exponent notation and `false` are rejected with `400 invalid_input`. `total` and `hasMore` describe Mastra stored-message pagination, not the number of visible messages after privacy shaping; a page may have no visible messages. Follow `hasMore` rather than displayed-message count.

Thread metadata stores `mailButlerHistoryBinding` with explicit `userId`, `gmailConnectionIds`, `mailboxScope: { pinned: string | null } | null`, and `grantRevision`. Non-Gmail threads use empty connection IDs and null scope/revision. History checks ownership, grant revision and authorization of every stored connection before and after recall. Current authorized connections may be a superset: linking another mailbox neither breaks the thread nor expands its tool scope. Removing or revoking a stored connection blocks access. Model/endpoint selection is not part of this binding: any valid configured OpenRouter model may receive retained history without per-model approval. Current route eligibility and mid-request route fencing remain enforced.

`pending` is always `null`. Old `/chat/resume` decisions return `409 chat_review_stale`, including after a model switch; they never dispatch or replay writes. Revoked or previous-format conversations require a new chat, not a decision resume.

## Delete a conversation

`DELETE /chat/threads/:threadId`

Requires the signed-in owner's cookie and exact allowed `Origin`, like other mutations. Returns `204` with no body after Mastra deletes the thread and its messages and a thread read-back confirms absence. Invalid UUIDs return `400 invalid_input`; missing or foreign conversations return `404 chat_not_found`. Ownership is sufficient: deletion remains available after model changes, key removal, or Gmail grant revocation. Saved resource-wide preferences, other conversations, and Gmail messages remain untouched. This is not deletion from backups, logs, or model-provider retention.

PostgreSQL advisory locks serialize send/generate and deletion for each owner-scoped thread across workers. An active reply or deletion returns `409 chat_busy`; wait for completion before retrying. Pool capacity is bounded to keep a connection free for memory queries. An old client can later send a new turn with the same UUID and create a fresh thread; clients must navigate to a fresh UUID after deletion, never replay old messages. Legacy records with no public UUID cannot be targeted through this endpoint.

## User-run acceptance (real account only)

1. Follow README setup: configure intended PostgreSQL database, sign in, save your own OpenRouter key and select an eligible endpoint. For private chat, enable Gmail agent access in settings and connect your Gmail account using the documented Composio flow. Do not share credentials in chat.
2. Send a new turn with a newly generated public UUID and a non-sensitive task description. After `done`, confirm the sidebar and thread list show a short task title instead of the default. Refresh and restart the backend: title must remain. Send another turn: title must stay unchanged. List threads and confirm that exact UUID returns, with no hash or internal metadata. Fetch its history; confirm user/assistant text appears and tool internals do not. Using an operator-controlled unavailable title endpoint should still finish with a shortened first-message fallback; never expose real credentials to test failure handling.
3. In a second signed-in account, fetch the first account's UUID. Expect `404`; list must contain only second account's threads. Invalid pagination must return `400`.
4. In your Gmail chat, request only a read or change you intend to execute immediately. Confirm ordinary stream finishes without review cards and history returns `pending: null`. Disable access; confirm private recall and further private actions are blocked. Re-enable and use a new private thread. See [full acceptance](gmail-agent-access.md).
5. Switch to another valid configured model/endpoint between turns. Confirm the same new-format thread loads and continues with prior context. Link another mailbox: existing thread must still work, without gaining tools for the added mailbox. Disconnect a stored mailbox: history/send must fail closed. Old pre-change threads must return `409` and request a new chat. Restart backend and verify retained history; download URLs must not appear.

6. Open a saved chat and choose Delete chat. Cancel once and confirm history stays. Confirm deletion next: the app must open a fresh chat, remove the deleted conversation from the list, and keep it absent after refresh. Other chats and saved preferences must remain. While a reply is running, deletion must be disabled or return `409 chat_busy`. No Gmail messages should change.

Local deletion acceptance uses a disposable PostgreSQL database and no model or mailbox calls. It checks persisted message removal, ownership, same-origin enforcement, active-run exclusion, and retained preferences. Other local parser/privacy checks do not establish live Gmail or OpenRouter acceptance. User runs real-account acceptance; no live provider calls or synthetic email tests are authorized by these instructions.
