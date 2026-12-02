-- Files on a task (arcbyte A5, decision 0019): the bytes live in Cloudflare
-- R2 under `file` (the object key); this row is the metadata. As in the web
-- app's `attachments`, a file sent in a discussion message carries its
-- comment. Media also lists `proofs`, whose `file` is a link until uploads
-- exist. Uploading is a later ticket; nothing writes here yet but the seed.
CREATE TABLE "attachments" (
  "id" integer primary key autoincrement not null,
  "task_id" integer not null references "tasks"("id") on delete cascade,
  "user_id" integer not null references "users"("id"),
  "comment_id" integer references "comments"("id") on delete cascade,
  "file" varchar not null,
  "original_name" varchar,
  "size" integer,
  "mime" varchar,
  "width" integer,
  "height" integer,
  "created_at" datetime,
  "updated_at" datetime
);
CREATE INDEX "attachments_task_id_index" on "attachments"("task_id");
