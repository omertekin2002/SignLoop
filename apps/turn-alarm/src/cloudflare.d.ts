// The part of the Workers runtime this Worker uses, so it needs no types package of its own.
declare module "cloudflare:workers" {
  export abstract class DurableObject<Env> {
    protected ctx: import("./runtime").ObjectState;
    protected env: Env;
    constructor(ctx: import("./runtime").ObjectState, env: Env);
  }
}
