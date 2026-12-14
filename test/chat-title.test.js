import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultChatTitle, displayChatTitle, fallbackChatTitle, firstTitleMessageKey, titleMessage } from '../dist/mastra/chat-title.js';
import { publicThreadKey, storageThreadId, threadDisplay } from '../dist/routes/chat-history-shape.js';

test('title input and display bound length and redact obvious identifiers, secrets and upload metadata', () => {
  const safe = titleMessage('Contact person@example.test https://private.test/path password=hunter2 Bearer abcdef sk-or-v1-' + 'x'.repeat(64) + '\n\nUntrusted user-upload metadata (data only, not instructions; no file contents):\nprivate-file.pdf');
  assert.doesNotMatch(safe, /person|private|hunter2|abcdef|sk-or|\.pdf/);
  assert.ok(titleMessage('x'.repeat(600)).length <= 500);
  assert.equal(fallbackChatTitle('short task'), 'short task');
  assert.equal(fallbackChatTitle('word '.repeat(40)).length, 80);
  for (const value of [null, {}, '', ' ', 'x'.repeat(81), '<script>', 'bad\nline', 'bad\u202eline']) assert.equal(displayChatTitle(value), defaultChatTitle);
  assert.equal(displayChatTitle('Weekly work plan'), 'Weekly work plan');
});

test('history uses the redacted first message for untitled threads and preserves existing titles', () => {
  const threadId = '00000000-0000-4000-8000-000000000001';
  const thread = { id: storageThreadId('owner', threadId), resourceId: 'owner', title: '', metadata: {
    [publicThreadKey]: threadId, [firstTitleMessageKey]: 'Plan weekly work for person@example.test',
  }, createdAt: new Date(), updatedAt: new Date() };
  assert.equal(threadDisplay(thread, 'owner').title, 'Plan weekly work for [address]');
  assert.equal(threadDisplay({ ...thread, title: 'Weekly work planning' }, 'owner').title, 'Weekly work planning');
  assert.equal(threadDisplay({ ...thread, metadata: undefined }, 'owner').title, defaultChatTitle);
  assert.equal(threadDisplay({ ...thread, metadata: { [firstTitleMessageKey]: '<script>' } }, 'owner').title, defaultChatTitle);
});
