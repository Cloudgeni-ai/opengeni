# Workspace capture storage

After a turn changes files, the worker records a workspace capture: one
manifest per revision (`workspace-captures/<workspace>/<session>/manifests/…`)
with the file tree, the repositories' diffs and the changed files, plus the
after-image of each changed file as a content-addressed blob
(`…/blobs/…`). Readers load only the manifest and the blobs it names. The
newest ten revisions of a session are kept; a new capture deletes the
revisions beyond that and every blob no surviving revision names.

## What older releases left behind

- **Tree-index objects** (`…/trees/…`). Older releases wrote the file tree a
  second time as its own object and recorded it in `tree_index_key`. Nothing
  reads it: the manifest carries the same tree. Current releases no longer
  write it.
- **Objects of failed captures nobody can load.** Older releases could record
  a `failed` capture that still named a manifest and blobs. The capture route
  never serves a failed capture, and the file route parses only manifests up
  to 8 MiB, so a failed capture whose manifest is larger (or gone) has no
  reachable object. Its manifest and blobs are unreachable, except the newest
  revision's blobs, which the next capture may reuse, so they stay until a
  newer revision exists. A failed capture with a readable manifest is left as
  it is. Current releases record failed captures without any objects.
- **Objects no row names**, for example the uploads of a capture whose
  commit was interrupted.

## Sweeping them

```sh
bun run operator:workspace-capture-storage-sweep           # report only
bun run operator:workspace-capture-storage-sweep --apply   # clear and delete
```

The API image ships the command; run it from `/app` in an API pod, which has
the object storage and database settings. It lists `workspace-captures/`
once, reads each session's capture rows and reports what it keeps and what is
unreachable, by kind. With `--apply` it first clears the legacy keys of each
row (only while the row still names exactly the keys it planned with), reads
the session's rows again, and deletes only objects no row names any more. An
object no row names is left alone until it is older than `--min-age-hours`
(default 24), so an in-flight capture is never touched. Sessions that have
capture objects but no capture rows are only reported: chat and account
deletion own those. Every key an available capture names is kept. Running it
again is safe.
