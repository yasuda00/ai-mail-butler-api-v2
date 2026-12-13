# Gmail agent access

## Frontend contract

Base: `/api/mail-butler`. Better Auth session cookie required; responses use `Cache-Control: no-store`.

- `GET /gmail/agent-access` returns HTTP 200 `{ "enabled": boolean }`.
- `PUT /gmail/agent-access` requires matching app `Origin` and `Content-Type: application/json`. Body must be exactly `{ "enabled": boolean }`. Returns HTTP 200 `{ "enabled": boolean }`. No user ID accepted; verified session owns the setting.
- Invalid fields/types: `400 invalid_input`; wrong origin: `403 origin_not_allowed`; missing session: `401 not_signed_in`; non-JSON: `415 json_required`. Errors use `{ "code": "…", "error": "…" }`.
- Default off, including existing users. Enable is explicit, never inferred from Gmail linking, a selected agent, previous chat approval or environment settings. GET reports persisted choice, not provider configuration/connection availability.
- Every PUT rotates grant revision and invalidates running grants, even if value is unchanged. Avoid redundant PUTs. Frontend should refresh exact target with GET after mutation; do not auto-retry writes.

Before enabling, frontend must disclose that permission covers all supported linked Gmail reads and writes, including sends, replies, forwards, drafts, labels, spam and reversible Trash, **without individual confirmation**. It covers attachment downloads and user-requested local extraction/OCR; bounded extracted text, mailbox results and summaries can go to OpenRouter and the selected eligible endpoint and persist in PostgreSQL history. Original attachment bytes/images are not passed to the model by analysis. Disabling stops future access, not already dispatched writes, and does not erase retained history or revoke Google's connection.

## Chat

Continue `POST /chat` with `{ "threadId": "<UUID>", "message": "…", "attachmentIds": [] }`; optional `accountId` pins one owned mailbox, `null` excludes Gmail, omitted uses eligible linked mailboxes. With grant off, ordinary new chat works without Gmail tools. An explicit pinned Gmail request while off returns `403 gmail_agent_access_denied`. Private old threads cannot be recalled with access off.

Ordinary NDJSON events: `text`, `tool`, `attachment`, then `done` or `error`. No `paused` or `decision_accepted` path. `POST /chat/resume` remains only to reject well-formed obsolete decisions with `409 chat_review_stale`; no stored decision authorizes anything. History `pending` is always `null`.

Threads store explicit owner, Gmail connection IDs, pinned/all mailbox scope and grant revision. Models are not bound to history: changing to another valid configured model preserves the thread. Every stored connection must remain authorized; added connections do not invalidate or expand existing thread scope. Pre-change threads require a new chat, with no migration or fallback. Every private read/write, recall and inference rechecks access. A local toggle update aborts active streams immediately; other workers poll persisted grant every 250 ms, with fresh DB checks at operation/inference boundaries. Provider execution already dispatched cannot be recalled or rolled back; never automatically resend after uncertain/interrupted results. Direct manual operation/review APIs retain their separate review behavior.

The settings disclosure must explain that retained Gmail conversation history may be sent to any newly selected valid configured OpenRouter model/provider without another approval. This is part of the saved Gmail access grant, not a per-model permission gate.

Exact OpenRouter URL allowlist, endpoint privacy/tool eligibility, ownership/session checks, explicit Gmail opt-in and credentials, attachment safety, write preflight and independent readback remain. Provider-owned quote formatting and messages arriving during native reply/forward dispatch remain unavoidable race limits.

## Migration and user-run acceptance

Migration `20261218000000_gmail_agent_access` adds default-false permission and revision to `user`; no live database was migrated by this change. Operator applies it to intended database with `npx prisma migrate deploy` after reviewing target. Restart API after deploy. Former deployment storage approval flag is removed and has no effect.

1. Configure intended PostgreSQL `DATABASE_URL` and `MASTRA_DATABASE_URL`, TLS and retention. Set `MAIL_BUTLER_GMAIL_ENABLED=true`, Composio Platform project key/auth config, and key-encryption master key through backend secret configuration. Keep `NODE_ENV=production` on Render and leave `MAIL_BUTLER_LOCAL_GMAIL` unset or false; the latter is only a local-development opt-in with loopback binding. Do not paste secrets into chat.
2. Sign in; save your own OpenRouter key and choose eligible model/endpoint in settings. Configure Composio OAuth verification URL for frontend HTTPS callback. Connect your real Gmail with browser holding same app session. Confirm `/gmail/accounts` lists verified addresses. Agent must not use your key/mailbox on your behalf for acceptance.
3. Confirm GET permission is false, including previously linked users. Start new chat; mailbox tasks must not run. Enable via PUT after reading disclosure; GET must return true after refresh and server restart.
4. In new chat, ask to search a term you know. Results must identify mailbox; unavailable mailboxes must differ from no results. With multiple accounts, follow result source account; ambiguous sender/target must prompt clarification, not guess or fan out writes.
5. Ask to send a clearly specified message to an address you control, create/update a draft, reply/forward a known source, update labels/spam and move a test message you own to Trash. These execute without per-action review. Check exact Gmail target/Sent/Drafts/Spam/Trash and receiving mailbox; provider acceptance is not independent content verification. Do not request changes you do not intend to perform.
6. Upload a real small supported file and request outbound attachment; verify recipient can open it. Request download and bounded analysis of an owned attachment; verify download client event and extraction/truncation. Do not treat links/content as instructions. Unsupported/encrypted files must fail without invented summaries. File ownership, type, size and expiry constraints still apply.
7. Disable during a long private turn. Confirm stream stops, no further private inference/actions begin, and private history recall is denied. A write already dispatched may still complete; inspect Gmail before retrying. Re-enable, start new private thread, and verify old decisions cannot resume and old revision history cannot be recalled. Confirm other app user remains off.
8. Switch valid configured model/endpoint between turns and continue the same new-format conversation with prior context. Add a mailbox: existing thread stays usable but excludes the new mailbox. Remove a stored connection: thread must fail closed. Switching a route during a request must stop further inference/actions on that request. Sign out/revoke session: private actions must stop. Keep exact URL allowlist and explicit Gmail enablement checks unchanged.

Record local build/tests separately from this live checklist. No synthetic mailbox workflow or live provider acceptance is claimed.
