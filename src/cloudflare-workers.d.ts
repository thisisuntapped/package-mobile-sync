// The part of the `cloudflare:workers` module that hub.ts uses. @cloudflare/workers-types declares it
// all, but its global types clash with the DOM lib this app is checked against.
declare module 'cloudflare:workers' {
  import type { DurableObjectState } from '@cloudflare/workers-types';

  export abstract class DurableObject<Env = unknown> {
    constructor(ctx: DurableObjectState, env: Env);
    protected ctx: DurableObjectState;
    protected env: Env;
  }
}
