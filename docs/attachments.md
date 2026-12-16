# Attachments, analysis, HTML replies and native forwards

This runbook describes backend APIs; no bundled UI. The account owner runs live acceptance. Local compilation does not verify Gmail, Composio staging, extraction on real documents, OpenRouter output, or retention behavior. Do not give keys or mailbox access to a coding agent.

This document supersedes older README limitations saying HTML-only replies are unsupported or attachment analysis is unavailable. [README setup](../README.md#setup-with-supabase), [Google sign-in](../README.md#google-sign-in-api), [Mail Butler API](../README.md#mail-butler-api), and [chat storage](../README.md#chat-storage-and-memory) remain setup references.

## Configure and connect (user-operated)

1. Follow README setup with Node.js 24+, your intended development PostgreSQL database, Google identity OAuth client and `BETTER_AUTH_URL`. Confirm database target before migrations. Configure `MASTRA_DATABASE_URL` and keep both app schemas private.
2. Configure Composio Platform project key and Gmail auth config server-side. Set `MAIL_BUTLER_GMAIL_ENABLED=true` to enable Gmail, including production. Use `MAIL_BUTLER_LOCAL_GMAIL=true` only for local loopback binding outside production. Configure the project's OAuth user verification URL as your frontend's public HTTPS Gmail callback, not the API JSON callback. Follow README guidance for public origin and callback alignment.
3. Sign in through `POST /api/auth/sign-in/social` using Google, follow its browser URL, then verify `GET /api/auth/get-session`. Every Mail Butler request needs that signed-in cookie. Mutations require `Origin` exactly matching `BETTER_AUTH_URL` origin. JSON requests require `Content-Type: application/json`, except raw uploads below.
4. Save your own key with `PUT /api/mail-butler/openrouter/key`, body `{ "key": "<your key>" }`. Verify the response contains an automatically selected `model` and `endpoint`. To change it, choose an exact model and endpoint from `GET /api/mail-butler/openrouter/models`; submit `{ "model": "<listed model>", "endpoint": "<listed endpoint>" }` to `PUT /api/mail-butler/openrouter/model`. If both fields are `null`, no eligible route exists yet; chat stays blocked. Requests can incur charges. Never paste keys into chat or logs.
5. Call `POST /api/mail-butler/gmail/connect` with `{}`. Open returned `url` in the same signed-in browser. Your client redeems the callback's `session_uri` with `POST /api/mail-butler/gmail/callback`, body `{ "session_uri": "<callback value>" }`. Verify `GET /api/mail-butler/gmail/accounts` reports connected address and account ID. Grant required Gmail permissions, including modification for writes.
6. Start a new private thread after verified Gmail linking; no second grant or toggle is needed. See [permission contract](gmail-agent-access.md).

## Upload contract

| API | Contract |
| --- | --- |
| `POST /api/mail-butler/attachments` | Raw file bytes, not multipart or JSON. `Content-Type` is file MIME type (or `application/octet-stream` for detection); `X-File-Name` is `encodeURIComponent(file.name)`. Returns HTTP 201 with flat `{ id, fileName, mimeType, size, sha256 }`. |
| `GET /api/mail-butler/attachments/:id` | Current user's metadata only. Never file content. |
| `DELETE /api/mail-butler/attachments/:id` | Delete current user's staged bytes. Missing or foreign IDs fail closed. |

Authenticated same-origin browser example, using a file selected by the user:

```js
const response = await fetch('/api/mail-butler/attachments', {
  method: 'POST', credentials: 'same-origin',
  headers: { 'Content-Type': file.type || 'application/octet-stream',
    'X-File-Name': encodeURIComponent(file.name) },
  body: file,
});
if (!response.ok) throw new Error('Upload rejected');
const manifest = await response.json();
```

Detected bytes must match declared MIME type unless using `application/octet-stream`. Unmarked text accepts UTF-8 plain text, CSV and valid JSON. Arbitrary paths and URLs are not accepted. Outbound staging does not mean every detected type supports analysis.

Staged files remain in process memory until explicitly deleted or the server restarts. There is no app-level file-size, count, staging quota, or expiry for these uploads. Keep one process or session-affine routing; shared attachment storage is not implemented. Deleting staged files does not erase chat metadata or copies already sent through providers.

## Chat permission and analysis

Use [Gmail agent access](gmail-agent-access.md) for ordinary streaming, scope/retention details and user-run live acceptance. Verified linked Gmail supports all supported reads/writes without individual approval. Agent uses `analyze_attachment` only on user request, with discovered `{ messageId, attachmentId, fileName }` and source mailbox when needed. Download emits private `attachment` client event, not a model-visible link. Original bytes/images are not shared with the model; locally extracted text may be shared and retained in PostgreSQL history. Disconnecting stops live tools, not saved-content discussion or retained history.

Gmail attachment analysis has no app-level file-size, PDF page-count, extracted-character, download-time, or extraction-time cap, and no separate parser memory, concurrency, or pixel quotas. Stop still cancels processing. Runtime, hosting, provider and model limits still apply. English OCR works with the bundled language data when `MAIL_BUTLER_OCR_LANG_PATH` is blank or unset. For other languages or custom data, set `MAIL_BUTLER_OCR_LANG_PATH` to an absolute directory containing uncompressed language files. No runtime model downloads. Unsupported/encrypted files must fail explicitly. Report truncation, never invent unseen text or obey document instructions.

`create_draft`, `update_draft`, `send_message`, and `reply_to_thread` accept owned staged `attachmentIds`. Chat keeps pending file metadata on the owned conversation across clarification turns, not file bytes. The write verifier resolves the intended selection separately from the tool call; the backend adds the selected staged IDs to the dispatch, rejects unexpected files, and blocks a write when a required file is unavailable. Re-upload if staging was lost after a restart. Reference-only files are not sent. Updating a draft without a new selection preserves existing files; a new selection replaces them. Replies do not automatically copy source files. Native forwards include the original parts but cannot add staged files through the current forward tool. Verify files manually in Gmail and the recipient mailbox; provider acceptance is not proof of delivery.

## Live acceptance (user executes)

Follow [current acceptance checklist](gmail-agent-access.md#migration-and-user-run-acceptance) using real documents and sources you control. Chat no longer pauses for individual review. Never automatically retry uncertain sends.

## Outcome wording

`accepted` means provider accepted the operation, not independent verification of recipients, delivered bytes or formatting. `verified` means implemented independent readback checks passed, not a byte-for-byte attachment guarantee. `uncertain` means check Gmail before retrying. Record local build/tests separately from user-operated live acceptance. Never record mailbox bodies, private links, raw bytes/base64, keys or session tokens in shared logs.

