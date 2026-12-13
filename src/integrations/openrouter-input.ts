import { z } from 'zod';

export const openRouterKeySchema = z.string().regex(/^sk-or-[A-Za-z0-9_-]{16,200}$/);
export const openRouterModelIdSchema = z.string().max(180).regex(/^(?!openrouter\/)[a-z0-9.-]+\/[a-z0-9._-]+(?::free)?$/);
