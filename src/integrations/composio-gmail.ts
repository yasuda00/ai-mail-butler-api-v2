import { createHash } from 'node:crypto';
import { convert } from 'html-to-text';
import { IntegrationError } from './errors.ts';
import type { Operation } from './mailbox-operations.ts';

const unavailable = () => new IntegrationError(400, 'gmail_action_unsupported', 'This operation is not supported by the configured Gmail connector.');
const page = (a: Record<string, unknown>) => ({
  ...(a.pageSize === undefined ? {} : { max_results: a.pageSize }),
  ...(a.pageToken === undefined ? {} : { page_token: a.pageToken }),
});
const format = (a: Record<string, unknown>) => a.messageFormat === 'MINIMAL' ? 'minimal' : a.messageFormat === 'METADATA_ONLY' ? 'metadata' : 'full';
const recipients = (a: Record<string, unknown>) => {
  const to = a.to as string[] | undefined;
  return { recipient_email: to?.[0], extra_recipients: to?.slice(1), cc: a.cc, bcc: a.bcc, include_signature: false, is_html: false };
};
const files = (a: Record<string, unknown>) => {
  if (Array.isArray(a.attachmentIds) && a.attachmentIds.length && (!Array.isArray(a.attachments) || a.attachments.length !== a.attachmentIds.length)) {
    throw new IntegrationError(409, 'gmail_attachments_unstaged', 'Attachments must be resolved by the backend before dispatch.');
  }
  return a.attachments === undefined ? {} : { attachment: a.attachments };
};
const compose = (a: Record<string, unknown>) => ({ ...recipients(a), subject: a.subject, body: a.body, ...files(a) });
const labels = (a: Record<string, unknown>) => ({ add_label_ids: a.addLabelIds, remove_label_ids: a.removeLabelIds });
const message = (a: Record<string, unknown>) => ({ message_id: a.messageId });
const thread = (a: Record<string, unknown>) => ({ thread_id: a.threadId });
const empty = () => ({});
const getAttachment = ['GET_ATTACHMENT', (a: Record<string, unknown>) => ({ ...message(a), attachment_id: a.attachmentId, file_name: a.fileName })] satisfies [string, (args: Record<string, unknown>) => Record<string, unknown>];
const adapters = {
  search_threads: ['LIST_THREADS', a => ({ ...page(a), query: a.query })],
  get_message: ['FETCH_MESSAGE_BY_MESSAGE_ID', a => ({ ...message(a), format: format(a) })],
  get_thread: ['FETCH_MESSAGE_BY_THREAD_ID', a => ({ ...thread(a), page_token: a.pageToken })],
  download_attachment: getAttachment,
  analyze_attachment: getAttachment,
  list_drafts: ['LIST_DRAFTS', page],
  get_draft: ['GET_DRAFT', a => ({ draft_id: a.draftId, format: format(a) })],
  list_labels: ['LIST_LABELS', empty],
  list_filters: ['LIST_FILTERS', empty],
  create_draft: ['CREATE_EMAIL_DRAFT', compose],
  update_draft: ['UPDATE_DRAFT', a => ({ ...compose(a), draft_id: a.draftId })],
  send_message: ['SEND_EMAIL', compose],
  reply_to_thread: ['REPLY_TO_THREAD', a => ({ ...thread(a), ...recipients(a), message_body: a.body, ...files(a) })],
  forward: ['FORWARD_MESSAGE', a => ({ ...message(a), recipients: a.to, cc: a.cc, bcc: a.bcc, additional_text: a.forwardText, include_signature: false })],
  create_label: ['CREATE_LABEL', a => ({ label_name: a.displayName, text_color: record(a.color).textColor, background_color: record(a.color).backgroundColor })],
  update_label: ['PATCH_LABEL', a => ({ id: a.labelId, name: a.displayName, color: a.color })],
  update_message_labels: ['ADD_LABEL_TO_EMAIL', a => ({ ...message(a), ...labels(a) })],
  label_thread: ['MODIFY_THREAD_LABELS', a => ({ ...thread(a), add_label_ids: a.labelIds })],
  unlabel_thread: ['MODIFY_THREAD_LABELS', a => ({ ...thread(a), remove_label_ids: a.labelIds })],
  trash_message: ['MOVE_TO_TRASH', message],
  trash_thread: ['MOVE_THREAD_TO_TRASH', thread],
  untrash_message: ['UNTRASH_MESSAGE', message],
  untrash_thread: ['UNTRASH_THREAD', thread],
  mark_message_spam: ['ADD_LABEL_TO_EMAIL', a => ({ ...message(a), add_label_ids: ['SPAM'], remove_label_ids: ['INBOX'] })],
  unmark_message_spam: ['ADD_LABEL_TO_EMAIL', a => ({ ...message(a), add_label_ids: ['INBOX'], remove_label_ids: ['SPAM'] })],
  mark_thread_spam: ['MODIFY_THREAD_LABELS', a => ({ ...thread(a), add_label_ids: ['SPAM'], remove_label_ids: ['INBOX'] })],
  unmark_thread_spam: ['MODIFY_THREAD_LABELS', a => ({ ...thread(a), add_label_ids: ['INBOX'], remove_label_ids: ['SPAM'] })],
  create_filter: ['CREATE_FILTER', a => ({ criteria: a.criteria, action: a.action })],
} satisfies Partial<Record<Operation, [string, (args: Record<string, unknown>) => Record<string, unknown>]>>;

type Supported = keyof typeof adapters;
export const supportsOperation = (name: string): name is Supported => Object.hasOwn(adapters, name);
export const gmailTools = [...new Set(Object.values(adapters).map(([slug]) => `GMAIL_${slug}`))];
export function gmailCall(name: string, args: Record<string, unknown>) {
  if (!supportsOperation(name)) throw unavailable();
  const [slug, convert] = adapters[name];
  return { slug: `GMAIL_${slug}`, args: { [name === 'update_label' ? 'userId' : 'user_id']: 'me', ...convert(args) } };
}

const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const array = (value: unknown) => Array.isArray(value) ? value : [];
function normalizeMessage(value: unknown, bodyRequested: boolean) {
  const m = record(value);
  const payload = record(m.payload);
  const headers = (name: string) => array(payload.headers).map(record).filter(h => typeof h.name === 'string' && h.name.toLowerCase() === name).map(h => h.value).filter((v): v is string => typeof v === 'string');
  const addresses = (name: string) => headers(name).flatMap(line => line.match(/[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) ?? []);
  const attachments: Record<string, unknown>[] = [];
  const bodies: string[] = [];
  const htmlBodies: string[] = [];
  let html = false;
  let incomplete = typeof payload.mimeType !== 'string';
  function visit(part: Record<string, unknown>, depth: number) {
    if (depth > 12) { incomplete = true; return; }
    const body = record(part.body);
    if (part.filename || body.attachmentId) {
      attachments.push({ filename: part.filename, id: body.attachmentId, mimeType: part.mimeType, size: body.size });
      if (!part.filename && ['text/plain', 'text/html'].includes(String(part.mimeType))) incomplete = true;
    }
    else if ((part.mimeType === 'text/plain' || part.mimeType === 'text/html') && typeof body.data === 'string') {
      const bytes = Buffer.from(body.data, 'base64url');
      const contentType = array(part.headers).map(record).find(h => String(h.name).toLowerCase() === 'content-type')?.value;
      const charset = typeof contentType === 'string' ? /;\s*charset\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(contentType) : null;
      const encoding = (charset?.[1] ?? charset?.[2] ?? 'utf-8').toLowerCase();
      const encoded = bytes.toString('base64url');
      const padded = encoded.padEnd(Math.ceil(encoded.length / 4) * 4, '=');
      if (body.size !== bytes.length || ![encoded, padded].includes(body.data) ||
          !['utf-8', 'us-ascii'].includes(encoding) || (encoding === 'us-ascii' && bytes.some(byte => byte > 127))) incomplete = true;
      else {
        try {
          const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
          if (part.mimeType === 'text/html') { html = true; htmlBodies.push(decoded); }
          else bodies.push(decoded);
        }
        catch { incomplete = true; }
      }
    } else if (part.mimeType === 'text/html') { html = true; incomplete = true; }
    else if (!(typeof part.mimeType === 'string' && part.mimeType.startsWith('multipart/') && array(part.parts).length)) incomplete = true;
    for (const child of array(part.parts)) visit(record(child), depth + 1);
  }
  if (typeof payload.mimeType === 'string') visit(payload, 0);
  else if (typeof m.plaintextBody === 'string' || typeof m.messageText === 'string' || typeof m.htmlBody === 'string') incomplete = false;
  if (!htmlBodies.length && typeof m.htmlBody === 'string') { htmlBodies.push(m.htmlBody); html = true; }
  const plain = bodies.length ? bodies.join('\n') : typeof m.plaintextBody === 'string' ? m.plaintextBody : typeof m.messageText === 'string' ? m.messageText : undefined;
  const htmlSource = htmlBodies.join('\n');
  const oversized = htmlSource.length > 1_000_000 || (plain?.length ?? 0) > 1_000_000;
  // html-to-text parses locally; no browser, resource loading, or remote requests.
  const readable = plain || (htmlSource && !oversized ? convert(htmlSource, { wordwrap: false, limits: { maxInputLength: 1_000_000, maxDepth: 20 }, selectors: [{ selector: 'img', format: 'skip' }] }) : plain);
  const listedAttachments = array(m.attachmentList ?? m.attachment_list ?? m.attachments).map(value => {
    const a = record(value);
    return { id: a.attachmentId ?? a.attachment_id ?? a.id, filename: a.filename ?? a.fileName, mimeType: a.mimeType ?? a.mime_type, size: a.size ?? a.sizeBytes };
  });
  return { id: m.id ?? m.messageId, threadId: m.threadId, labelIds: m.labelIds, subject: m.subject ?? headers('subject')[0],
    internalDate: m.internalDate ?? m.messageTimestamp,
    rfcMessageId: headers('message-id')[0], inReplyTo: headers('in-reply-to')[0],
    sender: m.sender ?? headers('from')[0], date: m.messageTimestamp ?? m.internalDate ?? headers('date')[0], snippet: m.snippet,
    toRecipients: headers('to').length ? addresses('to') : m.toRecipients ?? m.to,
    ccRecipients: headers('cc').length ? addresses('cc') : m.ccRecipients ?? m.cc,
    bccRecipients: headers('bcc').length ? addresses('bcc') : m.bccRecipients ?? m.bcc,
    plaintextBody: readable,
    htmlBody: html || Boolean(m.htmlBody), attachments: [...attachments, ...listedAttachments.filter(a => !attachments.some(part => a.id && part.id === a.id))],
    attachmentIds: m.attachmentIds, completePlaintext: !incomplete && !html && typeof plain === 'string' && !m.omittedContent,
    bodyConvertedFromHtml: !plain && Boolean(htmlSource),
    sourceContentHash: createHash('sha256').update(JSON.stringify([plain, htmlSource])).digest('hex'),
    omittedContent: Boolean(m.omittedContent) || (bodyRequested && (incomplete || oversized || typeof readable !== 'string')),
  };
}

export function attachmentDownloadUrl(value: unknown) {
  const url = typeof value === 'string' ? URL.parse(value) : null;
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) return null;
  const s3 = /^(?:[a-z0-9.-]+\.)?s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com$/.test(url.hostname);
  const signedR2 = /^(?:[a-z0-9-]+\.)?[a-f0-9]{32}\.r2\.cloudflarestorage\.com$/.test(url.hostname) &&
    /^[a-f0-9]{64}$/.test(url.searchParams.get('X-Amz-Signature') ?? '');
  return s3 || signedR2 ? url : null;
}

export function gmailData(name: string, raw: unknown, args?: Record<string, unknown>): Record<string, unknown> {
  const unexpected = () => name === 'download_attachment'
    ? new IntegrationError(502, 'attachment_download_payload_invalid', 'Composio returned an invalid attachment download response.')
    : new IntegrationError(502, 'gmail_result_unverified', 'Composio returned an unexpected Gmail result. Check Gmail before retrying any write.');
  let data = record(raw);
  for (let layer = 0; layer < 3; layer++) {
    if (data.successful === false || data.error) throw unexpected();
    // A download can contain both the file descriptor and raw data. Never unwrap the bytes.
    if (name === 'download_attachment' && Object.hasOwn(data, 'file')) break;
    const field = Object.hasOwn(data, 'response_data') ? 'response_data' : Object.hasOwn(data, 'data') ? 'data' : null;
    if (!field) break;
    let payload = data[field];
    if (typeof payload === 'string') { try { payload = JSON.parse(payload); } catch { payload = null; } }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw unexpected();
    data = record(payload);
  }
  if (data.successful === false || data.error || ((Object.hasOwn(data, 'data') || Object.hasOwn(data, 'response_data')) &&
      !(name === 'download_attachment' && Object.hasOwn(data, 'file')))) throw unexpected();
  const bodyRequested = !['METADATA_ONLY', 'MINIMAL'].includes(String(args?.messageFormat));
  const items = (value: unknown) => { if (!Array.isArray(value)) throw unexpected(); return value; };
  const identified = (value: Record<string, unknown>) => { if (typeof value.id !== 'string' || !value.id) throw unexpected(); return value; };
  const page = { nextPageToken: data.nextPageToken ?? data.next_page_token ?? data.page_token };
  switch (name) {
    case 'profile': return { emailAddress: data.emailAddress };
    case 'get_message': return identified(normalizeMessage(data.message ?? data, bodyRequested));
    case 'download_attachment': {
      const file = record(data.file);
      if (typeof file.s3url !== 'string' || !file.s3url) {
        throw new IntegrationError(502, 'attachment_download_link_missing', 'Composio did not return an attachment download link.');
      }
      const url = attachmentDownloadUrl(file.s3url);
      if (!url) {
        throw new IntegrationError(502, 'attachment_download_link_rejected', 'Composio returned an unsupported attachment download link.');
      }
      return { fileName: args?.fileName, downloadUrl: url.href };
    }
    case 'get_draft': return identified({ ...normalizeMessage(data.message ?? data, bodyRequested), id: data.id ?? data.draftId });
    case 'get_thread': {
      const t = record(data.thread ?? data);
      const messages = items(t.messages ?? data.messages).map(value => identified(normalizeMessage(value, true)));
      const nextPageToken = t.nextPageToken ?? page.nextPageToken;
      return identified({ id: t.id ?? t.threadId ?? data.threadId, messages, messageCount: t.messageCount ?? messages.length, nextPageToken, omittedContent: Boolean(nextPageToken || t.omittedContent) });
    }
    case 'search_threads': return { ...page, threads: items(data.threads ?? (data.resultSizeEstimate === 0 ? [] : undefined)).map(value => { const t = record(value); return identified({ id: t.id ?? t.threadId, snippet: t.snippet }); }) };
    case 'list_drafts': return { ...page, drafts: items(data.drafts ?? (data.resultSizeEstimate === 0 ? [] : undefined)).map(value => { const d = record(value); return identified({ id: d.id ?? d.draftId, threadId: record(d.message).threadId }); }) };
    case 'list_labels': return { labels: items(data.labels).map(value => { const l = record(value); return { labelId: l.id ?? l.labelId, name: l.name, color: l.color }; }) };
    case 'list_filters': return { filters: items(data.filter ?? data.filters) };
    default: return { id: data.id ?? data.messageId ?? data.draftId, labelId: data.labelId ?? data.id, threadId: data.threadId };
  }
}
