import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { InMemoryStore } from '@mastra/core/storage';
import { ChatMemory } from '../dist/mastra/agents/mail-butler.js';

test('server-authored notice and attempted turn persist without recall or working-memory tools', async () => {
  const storage = new InMemoryStore({ id: 'notice-local-check' });
  const memory = new ChatMemory({ storage, options: { semanticRecall: false, observationalMemory: false } });
  const threadId = randomUUID(), resourceId = randomUUID();
  await memory.createThread({ threadId, resourceId });
  const config = { workingMemory: { enabled: false, agentManaged: false }, semanticRecall: false };
  assert.deepEqual(await memory.listTools(config), {});
  const messages = ['Attempted local turn', 'Server-authored safe notice'].map((text, index) => ({
    id: randomUUID(), threadId, resourceId, role: index ? 'assistant' : 'user',
    createdAt: new Date(1700000000000 + index), content: { format: 2, parts: [{ type: 'text', text }] },
  }));
  await memory.saveMessages({ messages, memoryConfig: config });
  const reloaded = await storage.getStore('memory');
  const result = await reloaded.listMessages({ threadId, resourceId });
  assert.deepEqual(result.messages.map(({ role, content }) => ({ role, text: content.parts[0].text })), [
    { role: 'user', text: 'Attempted local turn' }, { role: 'assistant', text: 'Server-authored safe notice' },
  ]);
});
