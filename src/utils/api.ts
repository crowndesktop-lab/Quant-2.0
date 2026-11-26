export async function safeFetchJson<T = any>(
  input: RequestInfo | URL,
  init?: RequestInit & { retries?: number; timeoutMs?: number }
): Promise<T> {
  const maxRetries = init?.retries ?? 1;
  const timeoutMs = init?.timeoutMs ?? 20000;
  let lastNetworkErr: any = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(input, {
        ...init,
        signal: init?.signal ?? controller.signal,
      });
      clearTimeout(timer);

      const contentType = res.headers.get('content-type') || '';
      const rawText = await res.text();

      const looksLikeHtml =
        rawText.trimStart().toLowerCase().startsWith('<!doctype') ||
        rawText.trimStart().toLowerCase().startsWith('<html');

      if (
        looksLikeHtml ||
        (!contentType.includes('application/json') &&
          rawText.trim().length > 0 &&
          !rawText.trim().startsWith('{') &&
          !rawText.trim().startsWith('['))
      ) {
        if (attempt < maxRetries && res.status >= 500) {
          await new Promise(r => setTimeout(r, 650));
          continue;
        }
        const err: any = new Error(
          `Backend route temporarily unavailable (HTTP ${res.status}). Reconnecting automatically...`
        );
        err.isTransientNetworkError = true;
        err.status = res.status;
        throw err;
      }

      let parsed: any = {};
      if (rawText.trim().length > 0) {
        try {
          parsed = JSON.parse(rawText);
        } catch {
          throw new Error(`Invalid JSON payload returned from server (HTTP ${res.status}).`);
        }
      }

      if (!res.ok) {
        const serverMsg = parsed?.error || parsed?.message || `HTTP ${res.status} request failed`;
        const err: any = new Error(serverMsg);
        err.status = res.status;
        err.payload = parsed;
        throw err;
      }

      return parsed as T;
    } catch (err: any) {
      clearTimeout(timer);
      if (err?.status) {
        throw err;
      }
      const isNetworkFailure =
        err?.name === 'AbortError' ||
        err instanceof TypeError ||
        /failed to fetch|networkerror|load failed|network request failed/i.test(String(err?.message || ''));

      if (isNetworkFailure) {
        lastNetworkErr = err;
        if (attempt < maxRetries) {
          await new Promise(r => setTimeout(r, 650));
          continue;
        }
        const wrapped: any = new Error('Live backend momentarily unreachable (reconnecting automatically).');
        wrapped.isTransientNetworkError = true;
        throw wrapped;
      }
      throw err;
    }
  }

  const fallbackErr: any = new Error(lastNetworkErr?.message || 'Live backend momentarily unreachable.');
  fallbackErr.isTransientNetworkError = true;
  throw fallbackErr;
}
