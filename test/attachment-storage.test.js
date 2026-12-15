import assert from 'node:assert/strict';
import test from 'node:test';
import { stageAttachment, attachmentManifests, attachmentFiles, deleteAttachment } from '../dist/integrations/attachments.js';

test('staged files are immutable, owned metadata references', async () => {
  const bytes = Buffer.from('document text');
  const file = await stageAttachment('owner', bytes, 'notes.txt', 'text/plain');
  bytes.fill(0);
  assert.equal(file.size, 13);
  assert.equal(file.mimeType, 'text/plain');
  assert.equal(await attachmentFiles('owner', [file.id])[0].text(), 'document text');
  assert.throws(() => attachmentManifests('other', [file.id]), { code: 'attachment_unavailable' });
  assert.throws(() => attachmentManifests('owner', [file.id, file.id]), { code: 'attachment_ids' });
  const metadata = attachmentManifests('owner', [file.id]);
  metadata[0].fileName = 'changed.txt';
  assert.equal(attachmentManifests('owner', [file.id])[0].fileName, 'notes.txt');
  assert.deepEqual(deleteAttachment('owner', file.id), { deleted: true });
  assert.throws(() => attachmentFiles('owner', [file.id]), { code: 'attachment_unavailable' });
  assert.equal('expiresAt' in file, false);
});

test('upload rejects paths, deceptive types, binary text and empty files', async () => {
  const detected = await stageAttachment('owner', Buffer.from('plain document'), 'unknown.txt', 'application/octet-stream');
  assert.equal(detected.mimeType, 'text/plain');
  deleteAttachment('owner', detected.id);
  await assert.rejects(stageAttachment('owner', Buffer.from('text'), '../notes.txt', 'text/plain'), { code: 'attachment_filename' });
  await assert.rejects(stageAttachment('owner', Buffer.from([0, 1, 2]), 'notes.txt', 'text/plain'), { code: 'attachment_type' });
  await assert.rejects(stageAttachment('owner', Buffer.from('%PDF-1.7\n'), 'notes.txt', 'text/plain'), { code: 'attachment_type_mismatch' });
  await assert.rejects(stageAttachment('owner', Buffer.alloc(0), 'notes.txt', 'text/plain'), { code: 'attachment_size' });
});
