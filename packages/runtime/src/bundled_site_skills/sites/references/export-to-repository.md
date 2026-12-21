# Export an app to its own repository

When the user wants an app to leave Opengeni and run as its own project,
build a repository they can deploy themselves. To move the app to another
Opengeni workspace instead, use `references/app-packages.md`.

## 1. Collect what the app is

- `artifacts_get_source { artifactId }`: the editable source (or the HTML
  when it has none) and `server`, the version's server code files with
  `main`, `tools`, `egress`, `secrets` (vault references, never their values)
  and `toolResults`. Download each file without `content` from its URL.
- `app_export { appId }`: its package lists the SQL migrations in applied
  order, the named queries, the app data collections with their schemas and
  access modes, syncs and requested tools (`app_data_describe` and
  `app_sql_inspect` show the same live).
- A multi-file app without editable source still has its built files (its
  JavaScript, CSS, fonts and images): the package holds them in
  `app.assets.files`, each a relative `path` and its `base64` bytes.
  Decode each into `web/` at the same relative path, replace any
  Opengeni-specific base URL the HTML uses for them, and check every file
  loads from the standalone server, since without them the page's local
  scripts and styles return 404.
- Data is never copied unless the user asks; then export it
  (`app_data_export`, `app_sql_export`) as seed files, and ask before
  including per-person records, which belong to the people who wrote them.

## 2. Lay out the repository

```text
web/          the page: the app's source and its build (Vite or the existing setup)
server/       a small Node or Bun HTTP server: the app's routes and data API
migrations/   the app's SQL migrations, numbered in their applied order
Dockerfile    builds web/ and runs server/, serving the built page
README.md     how to run, configure and deploy it
.env.example  every setting the server reads, with no values
```

Server code moves almost as is: its `export default { fetch(request, env) }`
is a standard fetch handler, so mount it in the new server (Bun's
`Bun.serve`, or Hono on Node) and build `env` there.

## 3. Replace every Opengeni call

Search the source for `site.` and `env.` and list each call the app makes in
the README, with what replaces it:

| In the app | Outside Opengeni |
| --- | --- |
| `site.data.collection(name)` reads and writes, `site.data.batch` | A table per collection (its schema from the collection's JSON schema) behind server routes; per-person collections need the signed-in user's id on each row |
| `site.data.onChange`, `site.data.syncs` | Polling or server-sent events from the new server; a scheduled job that calls the source API for each sync |
| `site.sql.run(name, params)` | The same migrations on Postgres or SQLite, and one server route per named query; bind the viewer from the session, never from the request |
| `site.files.upload/list/url/delete` | Object storage or disk behind server routes |
| `site.server.fetch(path, init)` | `fetch("/api" + path, init)` to the new server's routes |
| `env.data` in server code | The same tables, called directly |
| `env.tools.call`, `site.tools.*` | The service's own API with the organization's credentials, or the Opengeni API with an API key (`OpenGeniClient` from `@opengeni/sdk`, `apiKey`) |
| `fetch` in server code with a vault reference in a header | The same `fetch` with the key read from an environment variable named in `.env.example` |
| `site.ai`, embedded chats, `site.client` | The organization's own model provider, or Opengeni sessions through the API with an API key |
| `site.viewer`, `site.capabilities`, `site.auth.signIn`, `env.viewer` | The organization's sign-in (their identity provider, or a session cookie); check access on the server |
| `site.connections`, `site.notify` | Removed, or the organization's own connect flow and notifications |
| `site.location`, `site.navigate`, `onLocationChange` | The browser's own routing (`location`, `history`, or a router) |

Keep behavior the same; where a replacement needs a decision (which
database, which sign-in), ask the user rather than choosing silently.

## 4. Secrets and delivery

- Never copy a secret value into the repository, a commit, the README or a
  message. For each vault reference the code used, write only an
  environment variable name (`WEATHER_API_KEY=`) in `.env.example` and the
  README, never the reference text: the sandbox fills in every unescaped
  vault reference in a file you write or a command you run, which would put
  the real key into the repository. If you must quote a reference, escape
  it with a backslash before the two braces (`\{{secret:…}}`).
- Before pushing or publishing, search the repository for hard-coded keys
  and tokens (`git grep` for strings like `sk-`, `Bearer `, `api_key=`, and
  long hex or base64 values) and remove any you find.
- Build and run it in the sandbox (`docker build`, or the server with the
  migrations applied to a local database) before handing it over.
- Create a GitHub repository and push only when the user asked for that, with
  the workspace's GitHub connection; tell them its address. Otherwise
  publish the project as one archive (`sandbox_file_publish`) and give them
  the link.
- The Opengeni app stays as it is. Say so, and leave archiving it to the user.
