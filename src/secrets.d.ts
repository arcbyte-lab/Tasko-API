// Secrets aren't in wrangler.jsonc, so `wrangler types` can't see them.
interface CloudflareBindings {
  /** Signs media links (A5): `wrangler secret put MEDIA_URL_KEY`. */
  MEDIA_URL_KEY: string
}
