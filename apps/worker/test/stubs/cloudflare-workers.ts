// Minimal stand-in for the `cloudflare:workers` module so Durable Object
// classes can be instantiated in node tests (see test/harness.ts).
export class DurableObject<Env = unknown> {
  constructor(
    protected ctx: unknown,
    protected env: Env,
  ) {}
}
