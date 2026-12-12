// The QueryClient's retry policy, kept free of axios so the root layout's Providers do not bundle
// it on every page. Axios errors are recognised by shape, the way axios's own `isCancel` and
// `isAxiosError` recognise them.

/** Preserve HTTP status for fetch-based reads as well as Axios requests. */
export class ApiRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "ApiRequestError";
  }
}

type AxiosLikeError = {
  isAxiosError?: unknown;
  response?: { status?: number };
};

// axios.isCancel: a CanceledError (or the legacy Cancel object) carries `__CANCEL__`.
function isCanceled(error: unknown): boolean {
  if ((error as { __CANCEL__?: unknown } | null | undefined)?.__CANCEL__) return true;
  return (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "CanceledError")
  );
}

// axios.isAxiosError: any object flagged `isAxiosError: true`.
function isAxiosLikeError(error: unknown): error is AxiosLikeError {
  return (
    error !== null &&
    typeof error === "object" &&
    (error as AxiosLikeError).isAxiosError === true
  );
}

export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  if (isCanceled(error)) return false;
  const status = error instanceof ApiRequestError
    ? error.status
    : isAxiosLikeError(error) ? error.response?.status : undefined;
  if (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429) {
    return false;
  }
  return failureCount < 3;
}
