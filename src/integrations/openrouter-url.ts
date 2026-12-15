const allowedBaseUrl = 'https://openrouter.ai/api/v1';

export function openRouterBaseUrl() {
  const url = process.env.OPENROUTER_BASE_URL ?? allowedBaseUrl;
  if (url !== allowedBaseUrl) throw new Error('OpenRouter base URL is not allowed.');
  return url;
}
