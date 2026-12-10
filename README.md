# tasko-cloudflare (frozen)

**Frozen, kept for reference.** The Tasko v2 API now runs on
[tasko-go](https://github.com/arcbyte-lab/tasko-go) (Go, Fiber v3, MySQL 8),
which answers the same routes with the same JSON. Nothing new lands here;
the v2 code is on the `v.2` branch. See tasko-go's README to run the API.

```txt
bun install
bun run db:migrate   # schema into the local D1
bun run db:seed      # FakeTasksApi's world, then seed/cases.sql: every role, visibility and status case
bun run dev
bun run test         # vitest in workerd, fresh seeded DB per test
```

```txt
npm run deploy
```

[For generating/synchronizing types based on your Worker configuration run](https://developers.cloudflare.com/workers/wrangler/commands/#types):

```txt
npm run cf-typegen
```

Pass the `CloudflareBindings` as generics when instantiating `Hono`:

```ts
// src/index.ts
const app = new Hono<{ Bindings: CloudflareBindings }>()
```
