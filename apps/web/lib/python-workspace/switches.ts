/**
 * The deterministic machine of tests (fake.ts) in place of a real one. It runs no Python and must
 * never answer a real owner, so it is refused on Vercel and with any database but a local one.
 */
export function fakeEnabled(): boolean {
  if (process.env.SIGNLOOP_SANDBOX_FAKE !== "local") return false;
  if (process.env.VERCEL_ENV || process.env.VERCEL) return false;
  const url = process.env.POSTGRES_URL ?? process.env.SIGNLOOP_TEST_DATABASE_URL ?? "";
  return URL.canParse(url) && ["localhost", "127.0.0.1"].includes(new URL(url).hostname);
}
