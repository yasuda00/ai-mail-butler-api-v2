const allowedBaseUrls = new Set(['https://openrouter.ai/api/v1']);

export function openRouterBaseUrl() {
  const url = process.env.OPENROUTER_BASE_URL ?? 'https://openrouter.ai/api/v1';
  if (!allowedBaseUrls.has(url)) throw new Error('OpenRouter base URL is not allowed.');
  return url;
}
