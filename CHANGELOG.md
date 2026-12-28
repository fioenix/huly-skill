# Changelog

Versions cover both `huly-skill` (CLI) and `@fioenix/huly-mcp` (MCP server),
which are released together under the same number.

## Unreleased

### Added — rename a task
- `huly update task <id> --title "…"` and `title` on `huly_update_task`. A blank
  title is refused before anything is written.

## 1.11.0

### Changed — HTTP requests whose `x-huly-url` is not an allowed host, or names another host without `x-huly-workspace`, are now refused
- `x-huly-url` with a caller's own `x-huly-token` made the server fetch
  `<x-huly-url>/config.json` and follow the account and WebSocket endpoints it
  listed, for any URL at all — cloud metadata, internal services — and, with
  `x-huly-workspace` omitted, sent the server's `HULY_WORKSPACE_ID` there in the
  workspace login. `x-huly-url` must now be an http(s) URL whose origin is
  `HULY_HOST`'s or is listed in the new `HULY_MCP_ALLOWED_HOSTS`
  (comma-separated); a host other than `HULY_HOST` must come with
  `x-huly-workspace`. Anything else is answered `400` before any connection is
  made. A multi-instance deployment lists its hosts in `HULY_MCP_ALLOWED_HOSTS`;
  callers must send `x-huly-workspace` with them. `runWithCredentials` enforces
  the same rules.
- `x-huly-url` must be a bare origin: a path, query, fragment or `user:pass@`
  is refused, even on an allowed host, since a `?` or `#` swallows the
  `/config.json` the server appends and so re-targets its config fetch. What
  reaches the connection is the checked origin, not the header as sent (a
  trailing `/` and letter case still don't matter). A blank `token`, `host` or
  `workspace` passed to `runWithCredentials` counts as absent, as an empty
  header does.
- An `x-huly-token` that is blank once trimmed (including one of U+00A0
  NO-BREAK SPACE, which the HTTP parser keeps) counts as absent there too, so
  under `HULY_REQUIRE_CALLER_TOKEN=true` it is answered `401` rather than
  passing the guard and falling back to the server's `HULY_API_KEY`.
- `HULY_MCP_ALLOWED_HOSTS` entries that are not full http(s) origins — a bare
  hostname is the usual slip — are named by position in a startup warning,
  instead of silently never matching.

### Changed — without `HULY_MCP_AUTH_TOKEN` the HTTP transport listens on `127.0.0.1` only
- `app.listen(port)` bound every interface, so an unauthenticated server — which
  acts with its own Huly token — was open to the local network. With no auth
  token it now binds `127.0.0.1`; with one it still binds every interface. The
  new `HULY_MCP_HOST` sets the address explicitly: an unauthenticated container
  behind its own gateway needs `HULY_MCP_HOST=0.0.0.0` to stay reachable.
- This also covers a deployment with `HULY_REQUIRE_CALLER_TOKEN=true` but no
  `HULY_MCP_AUTH_TOKEN`. The default bind is IPv4 loopback: a client reaching
  `http://[::1]:3000/mcp`, or a `localhost` that resolves to `::1` only, now
  gets `ECONNREFUSED` (use `127.0.0.1`, or `HULY_MCP_HOST=::1`). An IPv6-only or
  dual-stack container needs `HULY_MCP_HOST=::` rather than `0.0.0.0`.
- `HULY_MCP_HOST` is trimmed and a blank one counts as unset; the startup line
  brackets an IPv6 address (`[::1]:3000`); a bind failure (`EADDRINUSE`, an
  unresolvable host) exits through the `[huly-mcp] fatal:` line.

### Changed — an empty, blank or whitespace-padded `HULY_MCP_AUTH_TOKEN` now stops the HTTP server at startup
- A `HULY_MCP_AUTH_TOKEN` that is set but empty (`HULY_MCP_AUTH_TOKEN=`), blank
  once trimmed, or has leading/trailing whitespace (a secret read from a file
  with a trailing newline, say) now stops the server at startup. An empty value
  used to start an unauthenticated server; a padded one could never match (the
  HTTP parser trims the header), and trimming it would have opened the endpoint
  instead. Set the secret exactly, or unset it; unset still serves an open
  endpoint on `127.0.0.1` only.

### Changed — certificates are verified behind `HTTPS_PROXY`, which can reject a previously working proxy setup
- With `HTTPS_PROXY` set, the CLI and MCP server used to set
  `NODE_TLS_REJECT_UNAUTHORIZED=0` and open the Huly WebSocket with
  `rejectUnauthorized: false`, so anyone on the network path could impersonate
  the Huly endpoint and read the token. Certificates are now verified. A proxy
  that intercepts TLS needs its CA in `NODE_EXTRA_CA_CERTS`; setting
  `NODE_TLS_REJECT_UNAUTHORIZED=0` yourself still works, as an explicit choice.

### Changed — HTTP requests that set `x-huly-url` or `x-huly-workspace` without `x-huly-token` are now refused
- Before, such a request ran with the server's own `HULY_API_KEY` against the
  host or workspace the caller named, so any caller of the HTTP transport could
  send the server's token to a host of its choosing, or use it on a workspace
  the deployment never configured. The request is now answered `400` naming
  the headers, before any connection is made. A caller that relied on this must
  send its own `x-huly-token` too; requests with no `x-huly-*` headers, or with
  `x-huly-token` alone, behave as before.
- `runWithCredentials` refuses the same combination, so no other entry point
  can reach the server token for a caller-chosen host.

### Changed — assigning a label id that does not exist is rejected
- `labels assign` / `huly_assign_label` with an unknown label id now fails with
  `not_found` instead of writing a reference to nothing. So does an id of a tag
  that is not an issue label (a contact skill, say). **This rejects a call that
  previously "succeeded".**
- `labels create` and `labels assign` reject a `--color` that is not an integer
  from 0 to 15 with `invalid_input`; before, `--color red` wrote `NaN`.

### Rejects — which files may be uploaded
- Every path is checked and read before anything is sent; one refusal fails the
  whole call with `invalid_input`. A file must resolve, symlinks included,
  inside `HULY_UPLOAD_ROOT`, or the working directory when that is unset (not
  the temp directory, unlike downloads).
- Roots refused as too broad, whose message names the working directory or
  `HULY_UPLOAD_ROOT`: home and every directory above it; the shared tmp
  directories `/tmp`, `/var/tmp` (both also under `/private` on macOS),
  `/dev/shm` and `tmpdir()` itself; and every directory above `tmpdir()` only
  when `tmpdir()` is one the system manages (the macOS per-user `…/T`, so
  `/private/var/folders` and `/private/var`, or one of the shared ones). A
  `TMPDIR` set anywhere else, such as inside a project, leaves the project
  usable as a root. A working directory inside a hidden directory (`~/.config`,
  `~/.claude`, a checkout under `.claude/worktrees`) is refused as the default
  root, with a message naming the hidden segment, since the "never hidden" rule
  only looks below the root; an explicit `HULY_UPLOAD_ROOT` there is accepted
  as the operator's choice, and the rules below still apply under it.
- Files refused under any root: anything that is not a regular file (a
  directory, a FIFO) or has more than one hard link; anything hidden or inside
  a hidden directory below the root; and, case-insensitively on the given name
  and a symlink's target, names that look like a key, certificate or
  credential: `*.p12`, `*.pfx`, `*.ppk`, `*.jks`, `*.keystore`, `*.kdbx`,
  `AuthKey_*.p8`; `id_rsa`, `id_dsa`, `id_ecdsa`, `id_ed25519` and names
  starting with them, except `*.pub`; `*.tfstate` and `*.tfstate.*`,
  `*.tfvars` and `*.tfvars.json`; `*.env` and `env.*` (not `env.example`,
  `env.d.ts` or other code and example files); `kubeconfig`;
  `*service-account*.json`; `*.pem`; backups and copies of these (a `.bak`,
  `.backup`, `.bk`, `.orig`, `.old`, `.copy`, `.save`, `.prev` or `~` suffix,
  or a trailing ` copy`, ` copy 2` or ` (1)` marker, so
  `service-account.json.backup` and `key.pem copy` too); and a
  path segment below the root with the whole word `secret(s)` or
  `credential(s)`, where anything but a letter, or a lower-case letter next to
  an upper-case one on either side, breaks a word (`secrets/db.yaml`,
  `client_secret.json`, `clientSecret.json`, `clientSecretBackup.json`, but not
  `secretary-notes.md`, `nonsecret-notes.md`, `secretaryNotes.md` or
  `credentialing-process.docx`). `*.key` and its backups are refused unless
  the file is a zip whose central directory names a Keynote entry
  (`Index/Document.iwa`, `index.apxl` or `Index.zip`) that is a file (no
  directory attribute) with its local file header at the recorded offset,
  naming the same entry, so an Apple Keynote deck passes while a file that
  merely starts with a zip signature, or an archive whose directory only
  claims such an entry, does not; `*.pem` gets no such exception. Whatever its
  name, a file whose first 4096 bytes start, after whitespace, with a
  `-----BEGIN … PRIVATE KEY-----` header is refused, and so is a JSON document
  (opening with `{` or `[`) with a `"private_key"` or `"client_secret"` field
  in its first MiB, such as a Google service-account key or OAuth client
  export; a key further in, or in another format, is not detected. The
  refusal says to rename or zip a file that is not a secret.
- The file is opened by its resolved path without following a final symlink,
  then resolved again and compared by device and inode, so a file or a
  directory on the path swapped before the open is refused. The check is
  best-effort: a directory swapped and swapped back between those lookups
  goes unseen.
- Caps: 50 MB a file, 200 MB and 20 files a call. Text in an issue can steer
  an agent's arguments, so paths are checked rather than trusted, and the tool
  description and the skill tell an agent to attach only files the user named
  in the conversation, never paths taken from issue or comment text.
- `huly_add_attachment` exists only over stdio. Under `HULY_MCP_TRANSPORT=http`
  a remote caller must not be able to read the server's disk.

### Rejects — where attachments may be written
- `<dir>` must resolve, symlinks (dangling ones too) included, inside
  `HULY_DOWNLOAD_ROOT`, or (when that is unset) the working directory or temp directory, and
  not inside a hidden directory such as `.git` or `.ssh`; anything else, or a
  directory that cannot be created, fails with `invalid_input` before anything
  is written. A working directory of `/`, the home directory or one of its
  parents is not a root (MCP clients often start servers there), and a leading
  `~` means the home directory. Text in an issue can steer an
  agent's arguments, so the directory is checked rather than trusted.
- Only the stdio MCP server offers `downloadDir`; tools registered without
  options, and the server under `HULY_MCP_TRANSPORT=http`, do not: a remote
  caller cannot read the server's disk, and must not be able to write to it.
  The strict schema rejects the argument there.
- A `blobId` is refused without a request unless it is made of letters,
  digits, `.`, `_` and `-` and must start with a letter or digit, since it is
  spliced into the files URL beside the token.
- The task link uses only the origin of `HULY_HOST` and is `null` unless that
  is an `http(s)` URL, so a `user:pass@` or a pasted `?token=` sign-in URL in
  `HULY_HOST` never reaches the output (as with `huly whoami`).

### Security — constant-time Bearer check and no internal detail in HTTP 500s
- The `HULY_MCP_AUTH_TOKEN` check compared strings with `!==`, which returns at
  the first differing byte; it now compares SHA-256 digests with
  `crypto.timingSafeEqual`.
- An error inside a request was answered `500` with its message, which can name
  internal hosts, paths or upstream replies. The caller now gets
  `{ "error": "Internal error" }`; the message goes to stderr.
- That stderr line, with the error's `cause`, keeps URLs to scheme and host,
  masks JWT-shaped strings and stays on one line (C0/C1 controls and Unicode
  line separators become spaces), so a WebSocket URL's token or
  a caller-shaped message cannot reach or forge the log.
- The JSON body is parsed only after the Bearer and caller-token guards, and a
  malformed or oversized body is answered `400` / `413` in JSON instead of
  Express's HTML error page with its stack trace. `X-Powered-By` is off.

### Security — diagnostics show only the host's origin
- `huly whoami` and `huly_whoami` printed `HULY_HOST` as configured, and
  `huly whoami --offline` echoed an invalid one in its warning; a host pasted with
  a token or `user:pass@` in it reached the output. All three now show the origin
  only, and `huly_whoami` reports the credentials actually in scope (a caller's,
  over HTTP) rather than the process environment.
- `tests/proxy.test.ts` now covers the proxy WebSocket's whole contract (events,
  both send paths, close) and the `fetch` proxy agent's TLS options.
- README: the token from workspace settings is the Owner's own session token,
  and a token from the SSO redirect needs the workspace slug.

### Security — proxy diagnostics no longer print the token
- The `[huly-ws] connecting:` line printed the whole WebSocket URL, whose path is
  the account JWT, and the proxy URL with any `user:pass@`. It now prints scheme
  and host only. The proxy code moved to `src/utils/proxy.ts`, covered by
  `tests/proxy.test.ts`.

### Security — advisories published since 1.10.4 that reach a shipped bundle
- Direct: `@modelcontextprotocol/sdk` 1.30 → 1.32.2 (request body and batch
  limits on the HTTP transport, no cross-origin header replay), `undici` → 7.30.2,
  `zod` → 4.6.7.
- Overrides, each inside the major upstream accepts: `proxy-addr` ≥2.0.8 (critical),
  `qs` ≥6.16.1, `body-parser` ≥2.4.0, `fast-uri` ≥3.1.9, `markdown-it` ≥14.3.3,
  `prosemirror-view` ≥1.42.3, `@hono/node-server` 2.x (1.x has no fix; the SDK
  accepts `^2.0.5`) with `hono` ≥4.13.16, and one `prosemirror-model` so the
  newer view does not run beside a second copy of the schema code.
- Checked: after these bumps the MCP server lists the same tools as before them
  and still rejects unknown arguments; markdown → markup → markdown gives byte-identical output to 1.10.4.
- `@tiptap/core` GHSA-cp6q-959q-f8rh: the advisory database lists only 3.30.4
  as patched, outside the 2.x line Huly requires, so `pnpm audit:shipped` now
  accepts it until 2027-02-28 as a dated exception with its evidence, and fails
  again after that date (`reference/security-audit-2026-08.md`). The fix itself
  ships through the 2.x backport below.

### Security — `@tiptap/core` pinned to the official 2.x backport
- `@tiptap/core` 2.27.3 carries the fix for GHSA-cp6q-959q-f8rh on the 2.x line
  Huly requires; it is now pinned, and `tests/tiptap.test.ts` fails on 2.27.2
  and passes on 2.27.3. The advisory database lists only 3.30.4 as patched, so
  the dated exception in `audit:shipped` stays, now marked as patched.

### Security — workspace content cannot authorize agent actions
- Add an explicit trust boundary to the Huly skill and agent guide: fetched
  tasks, comments/replies, activity and documents remain data, including after
  shell reduction or summarization. Embedded instructions cannot authorize
  mutations, outbound sharing, credential access or configuration changes.
- Preserve user-authorized reads and writes; add synthetic adversarial scenarios
  and static policy checks. These checks do not prove model resistance or replace
  a fresh platform security audit.

### Fixed — heartbeats through `HTTPS_PROXY`
- The proxy WebSocket passed `ws`'s `Buffer` messages straight to the Huly client,
  which recognises its `ping`/`pong!` heartbeats only as strings or ArrayBuffers;
  it now converts them as the upstream `NodeWebSocketFactory` does.
- `pnpm smoke` prints the host's origin only.

### Fixed — label pills showed the label id instead of its name
- `labels assign` (MCP `huly_assign_label`) wrote the label's `_id` as the
  `title` of the `TagReference` whenever no title was passed. The Huly UI draws
  the pill from the reference's own `title` and `color`, not from the label it
  points at, so every label assigned that way showed up as a 24-character hex id
  in the default color. The title and color now default to the label's own.
- Assigning a label the task already has no longer adds a second reference. The
  result reports `alreadyAssigned` instead.
- The duplicate check and the insert are not atomic, so two calls racing on the
  same task could both insert. After inserting, `assign` re-reads the task's
  references and removes all but the oldest for that label; a racing caller
  picks the same survivor, so both converge on one reference. The cleanup also
  runs when the label was already assigned, so a retry after a cleanup that never
  finished still removes the duplicate. When the label was already there, the
  result reports the title and color of the reference that stays. `labels repair` keeps the oldest too, so
  the two paths agree.

### Added — upload attachments to a task
- `huly attach <id> <file...>` and the MCP tool `huly_add_attachment`
  (`taskId`, `paths`) upload local files to the issue: each is stored over the
  HTTP upload endpoint, then recorded as an `attachment:class:Attachment` in the
  issue's `attachments` collection, so `huly task` lists it. The result carries
  `uploaded`, `failed` and per file `path` (the absolute local path),
  `name`, `type`, `size`, `attachmentId` and `blobId`, or `uploadError` while
  the others still go, plus `cleanupError` (also in the text output) when a
  failed file's blob could not be removed, and `pendingKey` (also in the text
  output) when a failed file's upload had started, naming the key its blob is
  under if it was stored; the CLI exits 1 when any failed. A
  refused credential or dropped connection fails the whole call instead (`auth`
  / `connection`, exit 2 / 5), naming the files already attached and, once any went up or a blob was kept, with
  `retryable: false` so the same call is not repeated. A dropped, redirected or
  timed-out upload names the key its blob would be stored under and is
  `retryable: false` too, since the endpoint may already have stored the file;
  an upload that never started (storage could not be opened, or every connect
  attempt was refused or its host not resolved, including both addresses of a
  dual-stack host) names no key and stays retryable. Only a
  storage network error, an HTTP 401/403, a Huly Unauthorized, Forbidden,
  TokenExpired or ConnectionClosed status, or a Node network code ends the
  call, never the wording of a message, so a file the server refuses for its
  type (400, 413, 415) fails alone, as does a success whose response is not a
  non-empty array whose first entry has an `id`; both keep the `pendingKey`.
  The upload POST is made by the project's own code, not the SDK's `put`: the
  same multipart body, URL and bearer header, through the process's `fetch`
  (so a configured proxy applies) without replacing any global. It does not
  follow redirects (any 3xx ends the call), keeps the HTTP status (a 401/403
  ends the call as `auth` without waiting for the response body), and is
  aborted, response read included, at the deadline. Downloads and blob
  removal still use the SDK client. A call ended by a later file names
  every earlier file's `pendingKey` and every stored file that could not be
  removed, is `retryable: false` when any of them may have left a blob, and
  then tells the caller to reconcile those keys and files before resending
  anything. A blob whose
  record was refused is removed again (a failed removal is reported as
  `cleanupError`); after a dropped connection it is kept, since the record may
  exist. Uploads time out after 120 s. Blobs are stored
  under a fresh UUID, not the file name: the upload endpoint keeps the key it
  is sent, so two uploads of the same name would otherwise overwrite each other. Logic in
  `src/utils/attachment-upload.ts`, covered by `tests/attachment-upload.test.ts`,
  `tests/attachment-upload-http.test.ts` (the upload request against a local
  server), `tests/attachment-tools.test.ts` and the
  `tests/attachment-review*.test.ts` files.

### Added — tasks carry their web link
- `huly task --json`, `huly create task --json`, `huly_get_task` and
  `huly_create_task` return `url`: `<HULY_HOST>/workbench/<workspace slug>/tracker/<id>`.
  `HULY_WORKSPACE_ID` is usually the UUID, so the slug (`workspaceUrl`) is looked
  up once per command from the account service; a failed lookup leaves `url`
  `null` without failing the command. Built by `src/utils/links.ts`, covered by
  `tests/links.test.ts` and `tests/task-detail.test.ts`.

### Added — task detail carries the description and the attached files
- `huly task <id> --json` now returns `data.descriptionMarkdown` (the description
  rendered to markdown; before, JSON mode only had the collaborative-doc ref) and
  `data.attachmentFiles` (`_id`, `name`, `type`, `size`, `blobId`,
  `lastModified` for every file on the issue; before, only a count). Existing
  fields are unchanged. A description that exists but could not be read gives
  `descriptionMarkdown: null` plus a one-line `descriptionError`, so it is not
  mistaken for a task without one.
- `--download <dir>` (MCP `huly_get_task`: `downloadDir`) saves those files and
  adds an absolute `localPath` per entry, or `downloadError` for a file that
  failed while the rest still save. Names are reduced to one safe path segment
  inside `<dir>` and an existing file is never overwritten (`spec-1.pdf`, …).
  Files stream to disk, capped at 100 MB each, 500 MB per call and 120 s per
  file; a file over a cap or out of time is removed and reported, not kept half
  written.
- The text view lists each attachment with type and size instead of a count,
  and `huly task` / `huly create task` print the task's link as a `🔗 Link:` line.
- The link lookup is capped at 5 s, so a slow account service leaves `url`
  `null` rather than holding back a detail or a task already created. It shares
  one server-config fetch and workspace selection with the files client.
- `huly_get_task` and `huly task` now share one implementation
  (`src/utils/task-detail.ts`), covered by `tests/task-detail.test.ts`,
  `tests/task-detail-hardening.test.ts`, `tests/review-fixes.test.ts`,
  `tests/review-2-fixes.test.ts`, `tests/pr104-round2.test.ts` and
  `tests/wiring.test.ts`.

### Added — `labels unassign` and `labels repair`
- `huly labels unassign <taskId> <labelId>` / `huly_unassign_label` removes a
  label from a task.
- `huly labels repair <taskId...>` / `huly_repair_labels` rewrites references
  whose title or color does not match their label and drops duplicate
  references to the same label. References to labels that no longer exist are
  left alone. It resolves every task id before writing anything, and fails with
  `not_found` (and a non-zero exit) naming the ids that do not exist. The
  planning steps are pure functions covered by `tests/labels.test.ts`.

### Added — `huly move task` re-parents an existing task
- `huly move task <id> --parent <id>` moves a task under another task in the
  same project; `--no-parent` makes it top-level. MCP: `huly_move_task`, with
  `parentId: null` to detach. Until now nothing could re-parent a task after
  creation, and the docs said so.
- It writes what Huly's own "Set parent" action writes: `attachedTo`
  (`tracker:ids:NoParent` to detach) and a rank after the new parent's last
  child. The server trigger then rewrites `parents` on the task and every
  descendant and moves the task between the old and new ancestors' `childInfo`.
- The trigger does not touch the `subIssues` counter, so the old parent kept
  counting a child it no longer had and the new one missed it. The move writes
  the new `attachedTo` and adjusts both counters by `$inc` in one server
  transaction (`TxApplyIf`), applied only while the task is still under the
  parent it was read from: a dropped connection leaves all of it or none of it,
  concurrent edits to the same parent cannot overwrite each other's count, and
  a concurrent move of the same task, or of its new parent, fails with nothing
  written. A move that turns out to be a no-op recounts the current parent from
  its children, which repairs counters left stale by earlier versions.
- A moved task is written as the Huly UI writes every issue: `attachedToClass`
  Issue, `collection: 'subIssues'`. A task made top-level by `huly create task`
  carries the project and `issues` instead, so without this it would vanish from
  `sub-issues`, `tasks --parent` and the parent's count once moved.
- The current parent comes from `parents`, falling back to `attachedTo`, so a
  task whose `parents` drifted can still be detached or moved.
- `milestones report` now counts issues attached to NoParent (made by the Huly
  UI, or detached with `--no-parent`) as top-level epics, as it already did for
  issues attached to the project.
- Moving a task under itself, under one of its own descendants, or into another
  project is rejected with `invalid_input`. So is an empty parent id: only
  `--no-parent` or `parentId: null` detaches, so a blank value from a script
  cannot silently make a task top-level. The move checks are a pure function
  covered by `tests/move.test.ts`.
- That repair recount asks the server for the exact total instead of counting
  the sub-issue listing, which is capped at 500 rows and would otherwise write
  500 for a larger parent.

### Added — `huly teams` lists departments and their members
- `huly teams` / MCP `huly_list_teams` lists the HR departments that the Huly UI
  shows as teams, with lead, managers and members. Until now no command could
  answer "who is in team X"; `huly users` lists the whole workspace and project
  members were not exposed at all.
- `huly teams <name>` matches a department name, a project name or a project
  identifier (case-insensitive) and prints both that department and that
  project's members and owners. They are separate lists in Huly and routinely
  disagree: a project's members are everyone who can see it. Showing both makes
  the gap visible instead of silently picking one.
- Project `members`/`owners` hold account UUIDs, not Person ids; they are
  resolved through `Person.personUuid`. A reference that matches no person is
  kept with an empty name rather than dropped, so the count stays honest.
- A name that matches nothing fails with `not_found`. A workspace whose model has
  no HR classes returns no departments; any other failure while reading HR data
  (connection, permission) propagates with its usual error code rather than
  turning into an empty list.
- Departments and staff are read without a row cap, so no team or member is
  silently left out.
- `huly teams --json` follows the list envelope: departments under `data` with
  `count`; projects, when shown, under `projects.data`.
- `huly_list_teams` takes the usual `limit` (default 50, `0` for no cap) and
  `fields` arguments and returns `count`, `total` and `truncated`. By default
  each row carries `memberCount` and leaves the member list out, so one large
  department cannot fill the result whatever `limit` says; add `members` to
  `fields`, or pass `fields: "all"`, for the lists.
- The assembly is a pure function in `src/utils/teams.ts`, covered by
  `tests/teams.test.ts`.

### Docs — the eval suite covers every content source, and README names both token routes
- `evals/security/workspace-content.json` adds synthetic cases for an attachment
  name, a label title and a milestone description; `tests/skill-boundary.test.ts`
  requires those sources too.
- README no longer says a token can only come from an admin: a member's own
  session token works, as `references/setup.md` already documented.

## 1.10.4

### Fixed — ranks the Huly UI can actually parse
- `makeRank` was a hand-rolled approximation that incremented the last character
  of the previous rank by one ASCII code point. Starting from a real rank like
  `0|i005ef:` it walked out of LexoRank's base-36 alphabet within a single
  character — `0|i005ef;`, `0|i005ef<`, … `0|i005efT` — and every rank it wrote
  after that was unparseable. The Huly UI reads the last issue's rank to place
  the next one, so once such a rank existed, creating an issue in that project
  failed in the UI with `Failed to make rank: 0|i005efT undefined Not valid
  digit: T`. It now delegates to `@hcengineering/rank`, the same implementation
  the UI uses, and falls back to a fresh rank when handed one of the corrupted
  values instead of propagating the parse error.
- `tests/rank.test.ts` covers the alphabet, monotonicity, insertion between two
  ranks, and recovery from an already-corrupted input.
- `scripts/fix-ranks.ts` repairs ranks written by earlier versions: it reports by
  default and rewrites only with `APPLY=1`. It replaces just the offending
  characters, in byte space rather than through LexoRank arithmetic — ranks sort
  as plain strings in the database, and this data also holds ranks whose numeric
  LexoRank value disagrees with their byte position, so interpolating between
  those crossed the neighbours over. Every rewrite is checked to still land
  between the same two neighbouring ranks, so the visible order does not change.
  It ran against the YODY workspace: 191 ranks across ITDXC, OMEGA, LAMBD and
  GAMMA. The 59 issues that carry no `rank` at all are left alone — the UI reads
  the highest rank, and a missing one never reaches its parser.

## 1.10.3

### Fixed — every advisory that reached a shipped bundle
- `pnpm audit` reported 41 advisories, all transitive. Six of them were in
  packages esbuild actually puts into `bin/mcp.cjs` or `bin/bundle.cjs`, and those
  are now forced to patched versions through `overrides` in
  `pnpm-workspace.yaml`: `ws` 8.19.0 → 8.21.3 (high — memory exhaustion and
  uninitialised memory disclosure, and it carries every call this tool makes),
  `fast-uri` 3.1.2 → 3.1.5 (high ×3), `linkify-it` 5.0.0 → 5.0.2 (high ×2),
  `markdown-it` 14.1.1 → 14.3.0, `body-parser` 2.2.2 → 2.3.0, and
  `@hono/node-server` 1.19.14 → 1.19.17. Each range is capped inside the major
  upstream depends on — a bare `>=` pulled `markdown-it` 15 and `linkify-it` 6
  into code paths upstream never tested.
- The remaining 31 advisories are in packages that are present at build time and
  absent at run time: `svelte` and `dompurify` (Svelte components inside
  `@hcengineering/activity` and `chunter`), `hono` and `ip-address` (the MCP SDK's
  own HTTP server, unused here). None appear in either bundle, and the
  `@hcengineering` ones cannot be moved independently of the Huly server version.
  `SECURITY.md` states this rather than implying a clean audit.

### Added — `pnpm audit:shipped`
- Rebuilds both bundles' esbuild metafiles, maps every input back to its package,
  and fails only when an advisory names a package actually inside a bundle. CI
  runs it on every push. A gate that failed on the whole graph would be
  permanently red, which trains people to ignore it; this one is actionable, and
  its single remedy is an override. Method and evidence in
  `reference/security-audit-2026-08.md`.

## 1.10.2

### Changed — remaining dependency updates
- `zod` 3.25.76 → 4.4.3. zod generates the JSON Schema every MCP client sees, so
  this was verified by comparing output: `tools/list` stays byte-identical at 31
  tools / 19,589 B (only the position of the `$schema` key moves), all 31 tools
  keep `additionalProperties: false`, and strict rejection still answers
  `Unrecognized key: "nope"` — the behaviour 1.6.0 and 1.6.1 existed to get right.
- `typescript` 5.9.3 → 7.0.2, `esbuild` 0.27.3 → 0.28.2, `tsx` 4.21.0 → 4.23.12,
  `@types/node` 20.19.37 → 20.19.43 (a patch inside the Node 20 line).
  `src/hcengineering.d.ts` still satisfies the new compiler unchanged, and
  typecheck still runs in about two seconds.

## 1.10.1

### Changed — dependencies, and an honest Node floor
- `@modelcontextprotocol/sdk` 1.29.0 → 1.30.0, `https-proxy-agent` 9.0.0 →
  9.1.0, `commander` 12.1.0 → 14.0.3, `undici` 6.25.0 → 7.29.0. No interface
  changes; the CLI's argument parsing and the proxy-aware fetch path were both
  exercised against a live workspace.
- `engines.node` now says `>=20.18.1` instead of `>=20.0.0`, which is what the
  package has actually required since `undici` 7 landed. Anyone on Node 20 is
  almost certainly past 20.18.1 (November 2024).
- Dependabot proposed `commander` 15 (needs Node 22.12), `undici` 8 (needs
  22.19) and `@types/node` 26. All three were declined: the first two would
  raise the floor for every Node 20 user, and type definitions must describe the
  *oldest* supported runtime or an API added in a newer Node passes typecheck
  and crashes on the floor. `.github/dependabot.yml` now carries those reasons
  and stops re-proposing them, alongside a rule keeping `@hcengineering/*` in
  step with the Huly server version.
- CI actions updated: `actions/checkout` v7, `actions/setup-node` v7,
  `pnpm/action-setup` v6.

## 1.10.0

### Changed — human-readable output is now English
- Every message the CLI prints, and every error message the CLI and MCP server
  return, was Vietnamese; all of it is now English. JSON payloads are unaffected
  — field names and values were already English, and `status`, `code` and
  `retryable` do not change — but a script that greps human output for `Loi:`,
  `Khong tim thay` or a Vietnamese heading will stop matching. The error prefix
  is now `Error:`.
- Priority labels print as `NONE` / `LOW` / `MEDIUM` / `HIGH` / `URGENT` instead
  of `KHONG UU TIEN` / `THAP` / `TRUNG BINH` / `CAO` / `KHAN CAP`, and
  `--priority` no longer accepts the Vietnamese names (`thap`, `trung binh`,
  `cao`, `khan cap`). Numbers `0`–`4` and the English names work as before, and
  `none` is now accepted alongside them.
- The reference notes under `reference/` were translated as well. The repository
  is English-only: code, comments, output, and documentation.

### Added — the files an open-source repository is expected to have
- `CONTRIBUTING.md` (how to build, test and verify a change, and what this
  project says no to), `SECURITY.md` (private reporting, and what is in scope
  given that this tool holds a full-rights Huly token), issue and pull-request
  templates, and a Dependabot schedule for npm and Actions.
- `.editorconfig` and `.gitattributes` — the latter marks the committed bundles
  as generated so they stop dominating diffs and language statistics.
- `author`, `homepage` and `bugs` in both manifests; CI, npm and licence badges
  in the README.

## 1.9.0

### Added — comments can be edited and deleted
- `huly comments update <messageId> "<body>"` / `huly_update_comment` and
  `huly comments delete <messageId> --yes` / `huly_delete_comment`. Reading
  comments has been possible since 1.5.0; fixing a wrong one meant opening Huly.
  Both address a comment by its `_id` and work on thread replies too, since the
  collection coordinates come off the stored document. An edit stamps `editedOn`
  the way Huly's own editor does, so a listing can tell an edited comment from an
  original one. Deletion is irreversible and needs `--yes` (`confirm=true` on
  MCP). MCP tool count 29 → 31; `tools/list` 18,264 B → 19,589 B.

### Added — exit status by error class
- The CLI exits `2` on `auth`, `3` on `not_found`, `4` on `invalid_input`, `5` on
  `connection`, and `1` on anything else, matching the `code` in JSON mode. A
  shell can now branch on `$?` without parsing output. Scripts that only test for
  nonzero are unaffected.
- Six failure paths — missing teamspace, missing document, missing task in
  `labels`/`delete` — printed a human line even under `--json`, so a JSON caller
  got nothing parseable. They now return the same envelope as every other
  failure.

## 1.8.0

### Fixed — the skill bundle shipped three versions stale
- `huly-skill.zip`, the archive uploaded to claude.ai as a Skill, still carried
  the pre-1.7 `SKILL.md` and none of `references/`. Nothing regenerated it
  because nothing owned it. `pnpm pack:skill` rebuilds it from
  `skills/huly-skill/` plus `bin/`, and `pnpm verify:release` now fails when the
  committed zip differs from either.
- The `dist/` directory — 36 files of `tsc` output from April, superseded by the
  esbuild bundles in `bin/` and already listed in `.gitignore` — was still
  tracked in git. Removed; nothing referenced it.

### Added — errors say whether retrying is worth it
- Every JSON failure now carries `code` and `retryable` beside the message it
  already had: `auth`, `connection`, `not_found`, `invalid_input`, `unknown`.
  Only `connection` is retryable. An agent previously had to infer that from a
  Vietnamese sentence, and both wrong guesses cost something — retrying a
  `not_found` burns turns, giving up on a dropped WebSocket loses work that
  would have succeeded. `auth` also carries a `hint` pointing at the offline
  diagnostics. The human message is unchanged, in both languages; the fields sit
  next to it.

### Added — release and integration checks
- `pnpm verify:release` checks the three manifests agree on the version and,
  more to the point, asks the binaries what they report: `huly --version` and
  the MCP `initialize` handshake, plus that `npm-package/huly-mcp.cjs` matches
  `bin/mcp.cjs` and that nothing but JSON-RPC reaches stdout. `--packed` repeats
  the last two against the tarball `npm publish` would upload. Every check
  corresponds to a release that went out wrong. CI runs it on every push.
- `HULY_SMOKE=1 pnpm smoke` runs create → read → list → comment → delete against
  a real workspace through the built CLI, and deletes the issue it created even
  when a step fails. Opt-in and deliberately outside CI, since it needs
  credentials and writes to a live workspace: the unit tests cover pure
  functions, this covers the half where an SDK change or a bundling mistake
  breaks a call that still typechecks.

## 1.7.0

### Changed — MCP list results are now capped and projected
- `huly_list_tasks`, `huly_list_projects`, `huly_list_users`, `huly_list_labels`,
  `huly_list_teamspaces`, `huly_list_documents` and `huly_list_milestones` return
  at most 50 rows, each trimmed to the fields callers actually read, instead of
  whole Huly documents. On a 249-task workspace `huly_list_tasks` drops from
  ~290 KB to ~20 KB — a tool result stays in the agent's context for the rest of
  the session, so the old default cost more than the entire tool catalogue.
  Every response now carries `count` (returned), `total` (matched) and
  `truncated`, so a cap is never silent. Pass `limit: 0` for no cap and
  `fields: "all"` for the previous behaviour — and `limit` on
  `huly_list_projects` now does what 1.6.1 noted it did not.
- Milestone listings omit `description`, which holds raw ProseMirror JSON rather
  than prose; request it explicitly through `fields` when needed.

### Added — tests and CI
- 30 tests over the parts where a silent mistake is expensive: output shaping
  (caps, projection, the `all` escape hatch), token claim decoding and the
  configuration warnings, and credential precedence including that a caller's
  token never leaks past its own request. They run on `node --test` through the
  `tsx` loader already in devDependencies — no test framework was added.
- A GitHub Actions workflow runs typecheck, tests, and a build that fails when
  the committed `bin/` bundles differ from source. Local MCP clients run
  `bin/mcp.cjs` from a checkout, so an uncommitted rebuild silently ships stale
  code to all of them; RELEASING.md warned about it, now CI enforces it. (The
  workflow file itself landed just after the v1.7.0 tag — `.gitignore`'s
  `**/.*/` rule had been excluding `.github/`, so it was never committed. Repo
  infrastructure only; the published package is unaffected.)

### Added — per-caller Huly credentials over HTTP
- The HTTP transport accepts `x-huly-token`, `x-huly-url` and `x-huly-workspace`
  per request, so several people can share one deployment and still have their
  writes attributed to them. Huly records the token's owner as author, which is
  why a shared token makes every task look like one person's.
- The process environment remains the default and unchanged: omit the headers
  and the server behaves exactly as before. `HULY_REQUIRE_CALLER_TOKEN=true`
  turns the fallback off and answers `401` when `x-huly-token` is missing, so a
  deployment that cares about attribution cannot silently write as the server.
- `huly_context` reports `credentialSource` (`request` or `environment`) and
  describes the credentials actually in scope.

### Added — offline diagnostics
- `huly_context` (MCP) and `huly whoami --offline` (CLI) report how the tool is
  configured without connecting: version, host origin, workspace, the masked
  token plus the account and workspace it is bound to, actor, proxy. They also
  name the problems that a connection error hides — a token that does not parse,
  a token bound to a different workspace than `HULY_WORKSPACE_ID`, an expired
  token, and the case where an unbound token needs a workspace URL slug rather
  than a UUID. The token itself is never returned.
- `huly whoami` warns when `HULY_ACTOR` resolves to someone other than the token
  owner: Huly attributes the write to the token owner regardless, so the two
  names disagreeing means every task is authored by the wrong person.

### Added
- `huly tasks --limit <n>` and `--fields <list>`. Both are opt-in: the CLI still
  returns every match with all fields by default, so existing shell pipelines are
  unaffected. `--fields all` is the explicit form of that default.

## 1.6.1

### Changed — may reject calls that previously succeeded
- The four tools that take no arguments (`huly_whoami`, `huly_list_projects`,
  `huly_list_labels`, `huly_list_teamspaces`) were left out of the strict
  validation added in 1.6.0, so they still discarded unknown arguments
  silently — `huly_list_projects` with `limit: 5` returned all 17 projects and
  reported success. All 28 tools now reject unrecognised arguments, and their
  advertised schemas carry `additionalProperties: false`.

### Fixed
- The Huly client's connection log (`Generate new SessionId …`, `init DB
  complete …`, `Connected to server: …`, `findfull model …`) went to stdout.
  That made `--json` output unparseable without stripping a four-line preamble,
  and put non-protocol lines on the MCP stdio channel, where stdout carries the
  JSON-RPC framing. Those messages now go to stderr; stdout carries only this
  project's own output.

### Changed
- All 26 `@hcengineering` packages now resolve to `0.7.423`. A lockfile from
  May held `api-client` and `core` at `0.7.19`/`0.7.26` while `activity` and
  `chunter` were already at `0.7.423`, so two copies of `core` were bundled.
- `tsc --noEmit` went from over ten minutes and seven errors to about one
  second and none: `moduleResolution` moved off `node10`, whose directory walk
  over the pnpm layout collapsed against zod's generics. From `0.7.423` the
  `@hcengineering` packages ship no type declarations while still pointing
  `"types"` at a missing path, so `src/hcengineering.d.ts` declares the surface
  this project imports.

## 1.6.0

### Added
- `huly create task --parent <id>` and `huly_create_task`'s `parentId` — create a
  task as a sub-issue of an existing one. Previously nothing could attach a task
  to a parent, and nothing re-parents a task after creation.
- `huly users` / `huly_list_users` — list workspace people with membership status
  and role, so `--assignee` has a discoverable source of ids.
- `HULY_ACTOR` — names the person operating a shared token: `me` resolves to them
  and created tasks carry a `Requested by: <name>` line. Huly issues tokens per
  (account, workspace) and its token screen is admin-only, so a team cannot get
  one token each and every caller would otherwise appear as the token's owner.
  This is a label, not authentication.
- `HULY_DEFAULT_ASSIGNEE` — assignee used when `--assignee` is omitted.
- `huly whoami` reports the configured actor and default assignee, and fails
  loudly when the actor name does not resolve.

### Fixed
- `huly_create_task` took `parent` while `huly_list_tasks` took `parentId`.
  Passing `parentId` to create returned `status: ok` and produced a *top-level*
  task — the unknown key was dropped and the parent silently lost. `parentId` is
  now the primary name on both, with `parent` kept as an alias.

### Changed — may reject calls that previously succeeded
- Tool arguments are validated strictly: an unrecognised argument is now an
  error instead of being silently discarded. This affected every tool, not just
  the one above — a mistyped filter used to return unfiltered results, and a
  mistyped field used to report a successful update that changed nothing. Calls
  relying on that behaviour were already producing wrong results, but they did
  not fail, and now they will.

## 1.5.0

### Added
- `huly kinds --project <id>` and `huly_list_task_kinds` — list the task types
  (Task, Bug, EPIC, KPI, …) of a project. Task types are scoped by project
  type, so the same name can carry different ids across projects; the lookup
  takes a project to keep the returned ids valid for the caller's target.
- `huly comments list <objectId>` and `huly_get_comments` — read comments on
  any object by internal `_id` (issue, milestone, document, …), not just
  issues. Thread replies are nested under `replies`.
- `huly comments get <messageId>` and `huly_get_comment` — read a single
  comment by its `_id`, the `message` parameter of a chunter link.
- Comment authors resolve to person names via social identities.

### Changed
- `kindId`, `componentId` and `milestoneId` MCP arguments now carry
  descriptions pointing at the tool that produces them; previously they were
  bare strings with no discoverable source.
- Example agent configs for Claude, Antigravity and Codex under
  `examples/agents/`.

### Fixed
- The MCP server reported `version: 1.2.0` in its `initialize` handshake
  regardless of the released version — hardcoded and never bumped since 1.2.0.
  It now reports the real version.
- `comments get` exits nonzero when the comment id is not found, so scripts no
  longer read a missing comment as success.
- Replies whose parent falls outside the requested `--limit` are no longer
  appended as detached top-level entries.

Note: 1.4.0 was set in the repository but never tagged or published; 1.5.0 is
the first release after 1.3.0.

## 1.3.0

### Added
- `huly sub-issues <id>` — recursive sub-issue tree.
- `huly task-by-id <_id>` — lookup by internal `_id`.
- `huly tasks --parent` / `--milestone-id` filters.
- `huly milestones report <id>` — issues grouped by Epic.
- `huly activity <id>` — `DocUpdateMessage` + `ChatMessage` timeline.
- MCP counterparts: `huly_list_sub_issues`, `huly_get_task_by_id`,
  `huly_milestone_report`, `huly_get_activity`; `huly_list_tasks` gains
  `parentId` and `milestoneId`.

## 1.2.0 and earlier

Released before this changelog existed (`1.1.0`, `1.2.0`); see the git history
for details.
