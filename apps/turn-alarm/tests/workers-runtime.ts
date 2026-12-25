// Stands in for "cloudflare:workers" outside the Workers runtime.
export class DurableObject<Env> {
  constructor(
    protected ctx: unknown,
    protected env: Env,
  ) {}
}
