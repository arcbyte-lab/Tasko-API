```txt
bun install
bun run db:migrate   # schema into the local D1
bun run db:seed      # FakeTasksApi's world, then seed/cases.sql: every role, visibility and status case
bun run seed:variants # or: the v2 seed base from seed/variants.json (wipes the local DB first)
bun scripts/variants-sql.ts ../Tasko-Flutter   # also export it to the app's fixtures/variants.json
echo 'MEDIA_URL_KEY=dev-media-key' > .dev.vars   # signs media links locally
bun run dev
bun run test         # vitest in workerd, fresh seeded DB per test
```

Once per Cloudflare account, before the first deploy with media (A5):

```txt
npx wrangler r2 bucket create tasko-media
npx wrangler secret put MEDIA_URL_KEY   # any long random string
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
