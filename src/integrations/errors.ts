export class IntegrationError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
  }
}

export function providerHttpStatus(error: unknown): number | undefined {
  // Composio wraps HTTP failures; never log the error or its cause directly.
  for (let depth = 0; depth < 4 && error && typeof error === 'object'; depth++) {
    const info = error as Record<string, unknown>;
    for (const status of [info.status, info.statusCode]) {
      if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599) return status;
    }
    error = info.cause;
  }
}
