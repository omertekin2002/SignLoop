/** Next.js instrumentation hook: wires AI SDK telemetry to Langfuse when credentials are configured. */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  // In a single-process local deployment the queue is in memory. Opening the
  // SQLite store alone does not re-arm waits left by a previous process.
  // Vercel provides its own queue and must never bootstrap a local worker.
  if (!process.env.VERCEL_ENV && process.env.WORKFLOW_LOCAL_DATA_DIR) {
    const { getWorld } = await import("workflow/runtime");
    const world = await getWorld();
    await world.start?.();
  }
  const { getLangfuseSpanProcessor } = await import("./lib/telemetry");
  const processor = getLangfuseSpanProcessor();
  if (!processor) return;
  const [{ registerOTel }, { registerTelemetry }, { LangfuseVercelAiSdkIntegration }] =
    await Promise.all([
      import("@vercel/otel"),
      import("ai"),
      import("@langfuse/vercel-ai-sdk"),
    ]);
  registerOTel({ serviceName: "signloop-web", spanProcessors: [processor] });
  registerTelemetry(new LangfuseVercelAiSdkIntegration());
}
