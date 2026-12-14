import { REPROCESS_PART_KEY, type OutputProcessor } from '@mastra/core/processors';
import type { ChunkType } from '@mastra/core/stream';

const markers = ['<|DSML|', '</|DSML|', '<\u200B|DSML|', '<\u200B/|DSML|'];
export const invalidToolReply = 'The reply contained an invalid tool request instead of an answer.';

export function toolMarkupFilter(notice: string) {
  let pending = '';
  let blocked = false;
  return (delta: string, final = false) => {
    if (blocked) return '';
    const text = pending + delta;
    const normalized = text.replaceAll('｜', '|');
    let start = -1;
    for (const marker of markers) {
      const index = normalized.indexOf(marker);
      if (index >= 0 && (start < 0 || index < start)) start = index;
    }
    if (start !== -1) {
      blocked = true;
      pending = '';
      const prefix = text.slice(0, start).trimEnd();
      return (prefix ? prefix + '\n\n' : '') + notice;
    }
    // Keep only a possible opening delimiter across deltas, not the whole reply.
    let hold = 0;
    if (!final) for (const marker of markers) {
      for (let n = Math.min(marker.length - 1, text.length); n > hold; n--) {
        if (normalized.endsWith(marker.slice(0, n))) { hold = n; break; }
      }
    }
    pending = hold ? text.slice(-hold) : '';
    return text.slice(0, text.length - hold);
  };
}

export function toolMarkupProcessor(notice: string): OutputProcessor {
  const filter = toolMarkupFilter(notice);
  let lastDelta: Extract<ChunkType, { type: 'text-delta' }> | undefined;
  return {
    id: 'hide-text-tool-markup',
    async processOutputStream({ part, state }) {
      if (part.type === 'text-delta') {
        lastDelta = part;
        const text = filter(part.payload.text);
        return text ? { ...part, payload: { ...part.payload, text } } : null;
      }
      if (part.type === 'text-end' && lastDelta) {
        const text = filter('', true);
        const delta = lastDelta;
        lastDelta = undefined;
        if (text) {
          state[REPROCESS_PART_KEY] = part;
          return { ...delta, payload: { ...delta.payload, text } };
        }
      }
      return part;
    },
  };
}
