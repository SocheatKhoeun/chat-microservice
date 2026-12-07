# Changelog

## [Unreleased]

### Fixed (chat-migrations-empty-db, 2026-12-07)
- `pnpm db:migrate` (now `scripts/migrate.cjs`) also builds an empty MySQL 8 database. The migrations name two
  collations, and MySQL 8 refuses a foreign key between them. The script gives `prisma migrate deploy` a temporary copy
  with the collation of the database's own `users.id`. The migration files do not change, and migrations that a
  database already has are handed over as it recorded them. `--dry-run` lists what would be applied.

### Changed (chat-list-slow, 2026-12-07)
- The conversation lists (`GET v1/conversations`, `/unread`, a folder) read only the last message of each chat. They
  read every message of every chat in the list before and kept one each, so they got slower with every message.
- Each list is one repeatable read transaction: the last message, the unread number and the place in the list belong
  together. The answers have the same shape and order as before.
- One database client for the whole service: at most 20 connections, not 20 for each module.

### Added (chat-list-join-gap, 2026-12-07)
- `socket:joined` (WS, S→C only, `{}`): sent once to a socket when it has joined its user room, after the replayed
  `message:new` and before `presence:list`. Every push after it arrives live, so a client that reads its lists after
  it misses nothing. A client that does not know the event ignores it. Not checked with the mobile app: its
  developers should look at it before a release.

### Added (messages-telegram P0 + P2, CEO Yes D1-D5, 2026-11-30)
- P0 bounded search: `q` is trimmed and must be 2-100 chars; `limit` is 1-50. One call decrypts at most 2000 of the
  newest candidates, so a page may hold fewer than `limit` results with a non-null `next_cursor` (page on until null).
  Search across all conversations is scoped to the caller's current conversation ids.
- P0 per-user rate limits (in memory, one node; env `CHAT_RATE_<ACTION>_LIMIT` / `_WINDOW_S`): send 20/10 s (REST and
  socket share it), search 20/60 s, add group members 10/60 s, Saved/Drafts writes 60/60 s. A refused call is 429
  `{code: RATE_LIMITED, message, retry_after}`; the socket ack is `{success: false, message}`. This brings back the
  send limiter removed earlier (see below), now under a CEO decision.
- P2 Saved messages: `POST|DELETE v1/conversations/:hash/messages/:message_hash/save`, `GET v1/saved?cursor&limit`
  (only messages that still exist in conversations you are still in). Table `message_saves`.
- P2 Drafts: `GET|PUT|DELETE v1/conversations/:hash/draft?topic_hash` (blank text deletes), `GET v1/drafts` (a
  100-char preview each, for the list), socket `draft:updated` to your other devices. Encrypted at rest like
  messages. Table `conversation_drafts` (topic_id 0 = no topic).
- P2 attachment media metadata: `is_voice` (audio only), `size`, `width`/`height` (image/video), `duration_ms`
  (audio/video), `waveform` (base64, 1-64 bytes, audio only) on send input and every attachment in responses;
  `thumb_url` is server-made only (later). Forwards keep them. Migration `20261130160000_add_saved_drafts_media_meta`
  is additive (2 tables, 7 columns, no DROP).

### Security
- The TURN shared secret (`settings.turn_secret`) is sealed at rest (chat-turn-secret-at-rest, 2026-12-05): AES-256-GCM
  under the keyring KEK (`CHAT_MESSAGE_KEYS_FILE`), stored as `t1.<keyId>.<base64>` with its own AAD, like the GIF key.
  An old plain row is sealed once at boot (or on its next read), compare-and-swap on the old value; without a keyring
  it keeps working with a `chat.turn.secret` warning. A sealed row that does not open (wrong KEK, lost key id) answers
  503 `CALLS_NOT_CONFIGURED`. Logs carry events only; only the derived time-limited HMAC credentials leave the server.
- Chat tokens come only from the OMS api (CEO decision 1, 2026-11-29). Every access token is signed and checked with
  issuer `moi-chat`, audience `moi-chat-client`, HS256 only, and an `exp`; a token without them (one signed before
  this change) is refused, so clients log in again. Token life is capped at `CHAT_TOKEN_MAX_TTL_SEC` (default 900 s).
- The login body may carry `sid`, the api's opaque hash of the OMS session. On every socket handshake (so on every
  reconnect) chat asks the api `POST CHAT_SESSION_CHECK_URL {user_id, sid}` with `Bearer CHAT_SESSION_CHECK_SECRET`
  and refuses the socket (`SESSION_ENDED`) when the session was logged out or the officer's organization is disabled.
  It fails closed (`SESSION_CHECK_UNAVAILABLE`) on a timeout, an error or no configuration. `CHAT_SESSION_CHECK=off`
  skips it outside production only (localhost).
- An ended OMS session now closes its open sockets at once: the api calls `POST /api/v1/auth/sessions/revoke`
  `{user_id, sid?}` (client credentials) at logout, QR disconnect and QR re-issue, and every socket of that session
  (all of the user's when `sid` is left out) gets `SESSION_ENDED` and is closed. As a backstop, chat re-checks its
  open sockets every `CHAT_SESSION_RECHECK_SEC` (default 120 s) and closes those the api reports ended; an api
  outage keeps open sockets open.
- Message keys are now wrapped by a key that is not in the database (CEO decision 2, 2026-11-29). Each message is
  still encrypted with its own random AES-256-GCM key; that key is stored as `k1.<keyId>.<wrapped>` in the same
  `message_key` column (no schema change), wrapped with the active key of the keyring file `CHAT_MESSAGE_KEYS_FILE`
  (JSON, owner-only 0600/0400, absolute path; chat refuses to start on a bad file). A copy of the database alone no
  longer opens messages. Old unwrapped rows still read; a row whose key id is not in the keyring shows no text and
  is logged by key id only. `CHAT_MESSAGE_KEYS_REQUIRED=on` refuses to start without a keyring.
- `pnpm keys <init|add|status|rewrap|retire>` (after a build): create the keyring, add or rotate a key, count rows
  per key id, re-wrap old rows onto the active key (dry run unless `--apply`; only `message_key` changes, each row
  guarded against a concurrent change) and retire a key. A retired key stays in the keyring as decrypt-only and can
  never be made active again; the tool never deletes a key. Each key records when it was made, and chat warns at
  boot (and `status` says `rotationDue`) once the active key is `CHAT_MESSAGE_KEY_ROTATE_DAYS` old (default 90, CEO
  2026-11-30). Key values are never printed.

- Stored files are encrypted too (CEO 2026-11-30, P1d). With a keyring and `CHAT_PUBLIC_URL` set, each upload gets
  its own random key, wrapped by the active keyring key like a message key, and is stored as MCF1: AES-256-GCM in
  64 KiB segments, written and read one segment at a time, so a big file is never decrypted whole in memory. The
  bucket sees only ciphertext (`application/octet-stream`); the wrapped key, type, name and size ride in the object's
  metadata (no schema change). `file_url` now points at chat's own `GET /api/v1/attachments/f/<ticket>/<path>`: the
  ticket names the viewer and lasts 1-2 h (the same within an hour, so client caches keep working), and on every open
  chat checks that the viewer uploaded it or is still a member of a conversation holding it in a message that is not
  deleted. Range requests (video seeking) decrypt only the segments they need. Any refusal is the same 404; a key id
  missing from the keyring is 503 `FILE_KEY_UNAVAILABLE`. Older plain objects are still served as stored. Chat has
  no server-made thumbnails or previews; any later one must be written through the same sealed path. Without
  `CHAT_PUBLIC_URL` nothing changes (bucket URLs, plain files).

### Changed
- One migration track: Prisma (CEO decision 3, 2026-11-29). Before this change, the live chat databases (localhost and
  the vox UAT host) were checked: both have the same 18 `_prisma_migrations` rows, no Drizzle journal, and the same
  235 columns, indexes and foreign keys. `prisma/schema.prisma` now names what those migrations made
  (`messages.pinner` is `onDelete: Restrict` as in `20260826060000_add_message_pin`, and the
  `conversation_members` list index keeps its migration name), so `prisma migrate diff` from the database to the
  schema reports no difference. There is no new migration and no database change.
- `pnpm db:migrate` is `prisma migrate deploy`, `pnpm db:status` is `prisma migrate status`, and `pnpm db:generate <name>`
  is `prisma migrate dev --create-only`. The old `db:migrate` ran `drizzle-kit migrate`, which could re-apply the old
  DDL to a Prisma-made database.

### Removed
- The Drizzle mirror: `db/`, `drizzle/`, `drizzle.config.ts` and the `drizzle-orm`, `drizzle-kit` and `mysql2`
  packages. No code imported them.

### Added
- `src/modules/topics/` (`TopicsModule`) — topics in group conversations, like Telegram forum topics
  (`docs/GROUP_TOPICS.md`; QA/UAT plan `docs/GROUP_TOPICS_QA_UAT_TEST_PLAN.md`; mobile reference
  `docs/MOBILE_INTEGRATION.md` §3.8):
  - `GET /api/v1/conversations/:conversation_hash/topics` — General + topics with `last_message`
    and `unread_count`, latest activity first.
  - `POST`, `PATCH /:topic_hash`, `DELETE /:topic_hash` under the same path — owner/admin only;
    close/reopen with `is_closed` (members can't post in a closed topic); delete is a soft delete
    that hides the topic and its messages.
  - Socket events `topic:created`, `topic:updated`, `topic:deleted`.
  - Table `conversation_topics` and nullable `messages.topic_id` (Prisma migration
    `20261110000000_add_group_topics`, Drizzle `0007_add_group_topics`).
- Optional `topic_hash` on sending (REST and WS `message:send`), listing (REST and WS
  `list_messages`, `"general"` for messages outside any topic) and WS `message:read`. Message
  responses gain `topic_id`. Replies must stay in the same topic.

### Changed
- Unread counts, `last_message`, message lists and search skip messages in deleted topics.

### Fixed
- `prisma/migrations/20261107000000_add_chat_folders` used `utf8mb4_unicode_ci`, which can't hold a
  foreign key to the `utf8mb4_general_ci` `users` table; now `utf8mb4_general_ci`.

## [0.0.5] - 2026-11-10

### Added
- `src/modules/folders/` (`FoldersModule`) — custom conversation folders, like Telegram's
  (`docs/CONVERSATION_FOLDERS.md`; mobile reference in `docs/MOBILE_INTEGRATION.md` §3.7):
  - `GET /api/v1/folders` — your folders by position, each with `unread_count` (conversations
    with unread messages), plus `all_chats_unread_count` for the "All chats" tab.
  - `GET /api/v1/folders/:folder_hash` — the folder's conversations in the same response, order
    and cursor paging as `GET /api/v1/conversations`; archived conversations included.
  - `POST /api/v1/folders`, `PATCH /api/v1/folders/:folder_hash`, `DELETE /api/v1/folders/:folder_hash`
    (soft delete, `status = 0`, positions re-packed 1..n), `PATCH /api/v1/folders/order`.
  - `POST /api/v1/folders/:folder_hash/conversations` and
    `DELETE /api/v1/folders/:folder_hash/conversations/:conversation_hash`.
  - `POST /api/v1/folders/:folder_hash/conversations/:conversation_hash/pin` and `/unpin` —
    per-folder pins (`conversation_folder_items.pin_position`, new pin on top, max 5), separate
    from "All chats" pins; the folder's pins come first on page 1 of `GET /api/v1/folders/:folder_hash`.
  - `POST /api/v1/folders/:folder_hash/read` — marks every unread conversation in the folder read
    (via `MessagesService.markConversationRead`, so `message:read` is broadcast); returns `{ marked }`.
  - `folders:updated` socket event to the user's room after every folder write.
  - Tables `conversation_folders` and `conversation_folder_items` (Prisma schema, Drizzle schema,
    Drizzle migration `0006_add_conversation_folders`).
  - Limits from the `settings` table via `SettingService.getFolderLimits()`:
    `folder_max_per_user` (default 10) and `folder_max_conversations` (default 100).
- `GET /api/v1/conversations/unread` — same response and paging as `GET /api/v1/conversations`,
  only conversations with unread messages.
- `POST /api/v1/conversations/:conversation_hash/pin` and `/unpin` — pin or unpin a conversation
  in "All chats"; return a message and emit `conversation:settings_updated` when something changes.
- `src/common/middleware/request-log.middleware.ts` (`RequestLogMiddleware`) — prints one console line
  per HTTP request (method, path, status, duration, user, client, ip) under the `RequestLog`
  context; nothing is stored in the database. Query strings, bodies and auth headers are left out.
- `src/modules/conversations/` (`ConversationsModule`) — 1:1 direct chat, conversation side:
  - `POST /api/v1/conversations/direct` — starts (or resumes) a direct conversation with another
    user identified by `external_id`, always sending an initial `message` in the same call so the
    recipient has something to see. Looks for an existing direct conversation between the two
    members first (`conversations.findFirst` scoped to both `conversation_members` rows) before
    creating a new `conversations` + 2 `conversation_members` rows, so a pair of users maps to
    exactly one conversation no matter how many times it's called.
  - `GET /api/v1/conversations` — lists the caller's conversations, newest first, `skip`/`take`
    paginated (default `take: 30`), each item carrying its `last_message` and the other
    participant's `sender_id` (their external id).
  - `ConversationsService#assertMembership(conversationHash, userId)` — resolves a conversation by
    its public `hash` and throws `403` if the caller isn't an active member (`left_at IS NULL`);
    shared by `MessagesService` below.
  - `conversations.model.ts` (`StartDirectConversationDto`, `ConversationResponseDto`,
    `ConversationListItemDto`, `ListConversationsQueryDto`, `ConversationListResponseDto`),
    `conversations.service.ts`, `conversations.controller.ts`, `conversations.module.ts`.
- `src/modules/messages/` (`MessagesModule`) — 1:1 direct chat, message side:
  - `GET /api/v1/conversations/:conversation_hash` — lists messages in a conversation, newest
    first, cursor-paginated (`cursor`/`limit`, default `limit: 30`).
  - `POST /api/v1/conversations/:conversation_hash` — sends a message; validates
    `replied_message_id` belongs to the same conversation when given.
  - `messages.model.ts` (`SendMessageDto`, `ListMessagesQueryDto`, `MessageResponseDto`,
    `MessageListResponseDto`), `messages.service.ts`, `messages.controller.ts`,
    `messages.module.ts`.
  - Both controllers guarded by `OauthJwtGuard`, tagged `Mobile - Conversations` /
    `Mobile - Messages` in Swagger.
- `prisma/migrations/0_init/` — the database had never been baselined into Prisma Migrate (no
  `prisma/migrations/` directory existed; `db:generate`/`db:migrate` in `package.json` only ever
  drove Drizzle, which has its own, unrelated migration history). Generated a full-schema
  `migration.sql` from the current `schema.prisma` and marked it applied
  (`prisma migrate resolve --applied 0_init`) without re-running any SQL, so `prisma migrate
  status` now reports the database up to date and future schema changes can go through
  `prisma migrate dev` and be tracked, instead of ad-hoc `ALTER TABLE`s.
- `src/modules/chat/` (`ChatModule`) — real-time chat over Socket.IO at the `/chat` namespace,
  alongside the REST endpoints above:
  - Auth happens at the socket handshake: JWT via `auth: { token }` in the client's `io()` options
    (works from browsers) or an `Authorization: Bearer <token>` header (Node/native clients only,
    since browsers can't set custom headers on a WebSocket handshake). A missing/invalid token
    lets the socket connect, emits an `exception` event explaining why, then disconnects it —
    deliberately not rejected at the transport level, so clients always get a reason instead of a
    bare close.
  - Every authenticated socket auto-joins two kinds of Socket.IO room: a personal `user:<id>` room
    (once, on connect) and a `conversation:<hash>` room (per `conversation:join` call).
    `conversation_started`/`message:new`/`message:read`/presence broadcast to a conversation's
    *members' personal rooms* as well as its room, so they reach a user who's connected but hasn't
    (yet) joined that specific conversation; `typing:start`/`typing:stop` deliberately broadcast to
    the room only, excluding personal rooms, so only people with that conversation open see it.
  - Events — `conversation:join`/`conversation:leave` (`{ conversation_hash }`), `message:send`
    (`{ conversation_hash, body, type?, replied_message_hash? }`, broadcasts `message:new`),
    `message:read` (`{ conversation_hash }`, also the broadcast event name, carries
    `read_count`/`last_read_message_id`), `typing:start`/`typing:stop` (`{ conversation_hash }`,
    relayed verbatim to the room minus the sender), `list_messages`
    (`{ conversation_hash, cursor?, limit? }`, same pagination as the REST endpoint). Every
    client→server event acknowledges with `{ success, data?, message? }` instead of throwing, so a
    client's `emitWithAck` never hangs.
  - Presence — `presence:online`/`presence:offline`, broadcast to everyone a user shares a
    conversation with (`ConversationsService#listContactUserIds`), ref-counted per user across
    sockets so multiple tabs/devices only flip presence on the true first-connect/last-disconnect,
    not every socket.
  - `conversation_started` — broadcast to the other member's personal room the moment
    `ConversationsService#startDirectConversation` creates (or reuses) a direct conversation, so
    they find out immediately even though they can't have joined a room for a conversation that
    didn't exist a moment ago. Needed a new `ChatEventsService`/`ChatEventsModule`
    (`src/common/services/chat-events/`) — a small singleton holding the gateway's Socket.IO server
    reference — since `ConversationsService` can't import `ChatGateway` directly without a circular
    module dependency (`ChatModule` already imports `ConversationsModule`).
  - `chat.gateway.ts` (`ChatGateway`), `chat.model.ts` (`JoinConversationDto`, `MarkReadDto`,
    `TypingDto`, `WsSendMessageDto`, `ListMessagesWsDto`), `chat.module.ts`.
- `src/common/utils/validate-dto.util.ts` (`validateDto`, `DtoValidationError`) — runs a
  class-validator DTO manually outside the HTTP pipeline, since WS handlers don't go through
  Nest's `ValidationPipe`.
- `ConversationsService#listMemberUserIds(conversationHash)` and `#listContactUserIds(userId)` —
  conversation membership / cross-conversation contacts, used by the gateway to build broadcast
  targets.
- `MessagesService#markConversationRead(userId, conversationHash)` — marks every message in a
  conversation the caller hasn't sent and hasn't already read as read; the `message_reads` table
  existed in the schema but nothing wrote to it before this.
- `chat-test.html` (repo root) — two-pane browser tester, one Socket.IO connection per pane, for
  exercising the whole `/chat` API with two real users side by side: independent login/connect per
  pane, join/leave, send with live message bubbles, mark read, typing indicator (throttled on
  input, auto-stops after 2s idle), presence, load history, and a "start conversation" button in
  both directions that demonstrates `conversation_started` firing on a pane that never joined the
  new conversation's room. Later extended across every phase below — group management panel,
  attachment upload, reactions/edit/delete/forward buttons, "Delivered to/Seen by" status lines,
  `last_seen_at` display, and a full Call panel (see Calls below).
- **Group chat** (schema-ready: `conversation_type.group`, `conversation_member_role`,
  `conversations.name`/`description`/`avatar_url`):
  - `POST /v1/conversations/group` — create a group with a name + initial member list (creator
    becomes `owner`).
  - `POST /v1/conversations/:hash/members` — add members (owner/admin only).
  - `DELETE /v1/conversations/:hash/members/:user_id` — remove a member (owner/admin only), or
    leave yourself by passing your own user id.
  - `PATCH /v1/conversations/:hash` — update group info (name/description/avatar; owner/admin
    only).
  - `PATCH /v1/conversations/:hash/members/:user_id` — promote/demote a member's role (owner only;
    the owner can't be removed or have their own role changed via this endpoint).
  - `GET /v1/conversations/:hash/members` — list members with roles (works for direct conversations
    too).
  - WS broadcasts on the REST actions above: `group:created`, `group:updated`, `member:added`,
    `member:removed`, `member:role_updated` (via `ChatEventsService`, same best-effort pattern as
    `conversation_started`).
  - Presence/typing/read-receipt broadcasts needed no group-specific code — `listContactUserIds`/
    `broadcastToConversation` never filtered by conversation type, so N-member support was already
    structural.
  - `ChatEventsService` refactored to own room-naming (`conversationRoom`/`userRoom`) and a shared
    `broadcastToConversation`/`notifyUsers`, reused by both `ChatGateway` and `ConversationsService`
    (removes the room-targeting duplication that existed before).
- **Rich messages** (reactions/attachments were schema-ready; edit/delete needed a migration):
  - Media attachments: `SendMessageDto`/`WsSendMessageDto` take an `attachments: [{file_url,
    file_type}]` array (the client uploads the file elsewhere and just registers the URL — no
    binary-upload endpoint on the message API itself, matching the `avatar_url` convention already
    used); persisted to `message_attachments`, returned on every message payload.
  - Emoji reactions: `POST`/`DELETE /v1/conversations/:hash/:message_hash/reactions` + WS broadcast
    (`reaction:added`/`reaction:removed`). One reaction per user per message — reacting again
    replaces it, backed by a new `@@unique([message_id, user_id])` constraint on
    `message_reactions`.
  - Edit message — `PATCH /v1/conversations/:hash/:message_hash` (sender only); new
    `messages.edited_at` column; broadcasts `message:edited`.
  - Delete/unsend message — `DELETE /v1/conversations/:hash/:message_hash` (sender only); new
    `messages.deleted_at` column; nulls `content` and removes the message's `message_attachments`
    rows; broadcasts `message:deleted`.
  - Forward a message — `POST /v1/conversations/:hash/:message_hash/forward` (must be a member of
    both the source and target conversation); copies content + attachments into a new message in
    the target, broadcasts `message:new` there.
  - `prisma/migrations/20260824065337_add_message_edit_delete_and_reaction_unique/` — adds
    `messages.edited_at`/`deleted_at` and the reaction unique constraint.
- **MinIO-backed attachment uploads** — `POST /v1/attachments/upload` (multipart): detects
  `attachment_type` from the file's mimetype, uploads to the configured bucket, returns
  `{file_url, file_type}` ready to drop into a message's `attachments`. `src/modules/attachments/`
  (`attachments.service.ts` owns the MinIO client logic directly — deliberately not a separate
  shared storage service, so upload concerns stay inside the one module that owns them). Config was
  originally env-driven (`S3_ENDPOINT`/`S3_PORT`/`S3_USE_SSL`/`S3_ACCESS_KEY`/`S3_SECRET_KEY`/
  `S3_BUCKET`), later moved to the DB — see the Changed entry below.
- **A message can be attachment-only** — `SendMessageDto.content` is now optional (`@IsOptional()`,
  still `@IsNotEmpty()`/`@MaxLength(5000)` when given, so an explicit empty string is still
  rejected); `MessagesService#sendMessage` throws `BadRequestException` if a message has neither
  `content` nor a non-empty `attachments` array — a message needs content, an attachment, or both.
  Checked before `assertMembership`/any DB call, so an invalid send fails fast. No migration —
  `messages.content` was already nullable (`String? @db.Text`).
- **Presence & delivery fidelity**:
  - "Delivered" vs "Read" distinction — new `message_deliveries` table (mirrors `message_reads`).
    `POST /v1/conversations/:hash/:message_hash/delivered` acks receipt (idempotent — first ack per
    user sticks); broadcasts `message:delivered`. `markConversationRead` also back-fills a delivery
    record for anything marked read without an explicit prior ack (read implies delivered).
    `MessageResponseDto` now carries both `reads: [{user_id, read_at}]` and
    `deliveries: [{user_id, delivered_at}]`.
  - Per-user "last seen" timestamp — `users.last_seen_at`, set in `ChatGateway.markOffline` the
    moment a user's last socket disconnects (best-effort — a DB failure here doesn't block the
    presence broadcast). Included in the `presence:offline` WS payload and on every
    `GroupMemberDto` (`GET /v1/conversations/:hash/members`).
  - "Seen by" list for group messages — the `reads` array above; works at any conversation size,
    not group-specific code.
  - `prisma/migrations/20260824084140_add_presence_and_delivery_tracking/` — adds
    `users.last_seen_at` and the `message_deliveries` table (`@@unique([message_id, user_id])`).
  - `prisma/migrations/20260824085333_add_message_reads_unique_constraint/` — adds
    `@@unique([message_id, user_id])` on `message_reads`.
- **Calls (voice/video signaling)** — `src/modules/calls/` (`CallsModule`): WS-only, matching the
  existing `typing:*`/presence pattern rather than messages' REST-triggers-broadcast pattern, since
  calls are inherently real-time. No migration needed — `calls`/`call_participants` and their enums
  were already schema-ready.
  - `call:invite` `{conversation_hash, type}` — caller must be a conversation member; creates the
    `calls` row (`status: ringing`) plus one `call_participants` row per active member (caller:
    `joined`, everyone else: `invited`). Rejects if the conversation already has a live call, or has
    no one else to call.
  - `call:ring` `{call_hash}` — callee's device is alerting; flips their participant row `invited`
    → `ringing`.
  - `call:answer` `{call_hash, target_user_id, signal}` — flips the answering participant to
    `joined`; the first answer flips the call itself to `active` and stamps `answered_at`.
    Originally broadcast `signal` to every call participant, which only worked by accident for
    exactly 2 people (the offerer was the only one holding a peer connection that matched); now
    delivers the SDP answer only to `target_user_id`'s personal room, and separately broadcasts a
    new `call:participant-joined` `{call_hash, user_id, status}` (no SDP) to everyone on the call —
    lifecycle updates ("someone joined") stay broadcast-safe while the actual signal no longer
    reaches bystanders in a 3+-party call.
  - `call:reject` `{call_hash}` — flips the declining participant to `rejected` (the caller can't
    reject their own call — use `call:end` to cancel). Auto-closes the call as `rejected` if nobody
    else ever joined.
  - `call:ice-candidate` `{call_hash, target_user_id, signal}` — pure relay, no DB write; delivered
    only to `target_user_id`'s personal room (never conversation-wide), correct for a mesh WebRTC
    topology. Also carries the initial SDP offer (`{type: 'offer', sdp}`) — there's no separate
    "send offer" event; this generic targeted-relay channel doubles as that.
  - `call:end` `{call_hash}` — flips the leaving participant to `left`. Two different closing rules
    depending on who ends it: the call's **owner** ending it force-closes it for everyone regardless
    of how many others are still `joined` (a real "hang up the call", not just "I'm leaving");
    anyone else ending it only leaves — the call stays open as long as ≥2 participants remain
    `joined`, and only then closes as `cancelled` (nobody ever answered) or `ended` (someone had),
    bulk-flipping any still-`invited`/`ringing` participants to `missed` and any still-`joined`
    stragglers to `left`. Idempotent. See the matching Fixed entry below — the original version
    keyed closing on "nobody left `joined`" instead, which stranded a call forever once exactly one
    of its two participants hung up.
  - Group calls: `call:invite` takes an optional `participant_user_ids` array to ring a chosen
    subset of the conversation instead of always ringing everyone (ids that aren't actual,
    still-present members are silently dropped, never trusted as more than a hint); omitting it
    keeps the original "ring everyone" behavior. A `MAX_CALL_PARTICIPANTS = 6` cap was added (mesh
    WebRTC cost is O(n²) per participant) and then **removed again at explicit request** — there is
    currently no server-side limit on call size, only the physical ceiling of each client's upload
    bandwidth/CPU once it's actually mesh-connecting. `call:ice-candidate`'s `target_user_id` lets
    clients build that pairwise mesh across however many joined: the caller offers to every invitee
    up front at `call:invite` time, and each subsequent joiner additionally offers to every *other*
    already-`joined` participant (fetched fresh off the `call:ring`/`call:answer` ack, not the
    original invite payload, which can be stale by join time) — nobody else initiates, so two
    joiners never offer each other at once.
  - Every event broadcasts to the call's own participants via `ChatEventsService.notifyUsers`
    (personal rooms), deliberately narrower than `broadcastToConversation` — not every conversation
    member necessarily has the call UI open.
  - `GET /v1/calls/conversations/:hash` — call history, cursor-paginated exactly like the messages
    list endpoint (`ListCallsQueryDto`/`CallListResponseDto` mirror their messages equivalents).
  - `GET /v1/calls/active` — every ringing/active call the current user is still part of, across
    *every* conversation, not scoped to one `conversation_hash`. Added so a client's global call
    handling (an incoming-call UI/state that has to work no matter which screen is open) can
    hydrate "is there a call waiting for me right now" on cold start, foreground, or reconnect —
    the case where the `call:invite`/`call:answer`/etc. socket push was missed entirely because no
    socket was open yet. Shares its participation filter with the disconnect-cleanup fix below
    (`liveParticipationWhere`, `calls.service.ts`) rather than duplicating it.
    `docs/MOBILE_INTEGRATION.md` §5.9 documents the client-side pattern this supports (global
    socket listener, global `CallManager`/state, incoming-call UI as a root-level overlay,
    duplicate protection, call-triggered navigation, multi-device state) — everything else on that
    checklist was already correctly supported server-side, verified live rather than assumed.
  - `chat-test.html` — real Call panel per pane (audio/video select, an "Invite (user ids...)" field
    to pick a subset of participants, Start/End call, incoming-call banner with Accept/Reject) using
    actual `getUserMedia`/`RTCPeerConnection`, not simulated signaling. Remote video renders as a
    dynamic per-peer tile grid — the first remote peer reuses the pane's original fixed "Remote"
    slot, anyone after that gets an appended tile labeled by user id — and a joiner now sends offers
    to every other already-`joined` participant, not just the caller (see the Group calls bullet
    above). `call:end` handling now checks `status`: a still-`ringing`/`active` call only drops that
    one peer's connection/tile (`removePeer`), a terminal status tears the whole call down —
    previously any `call:end` unconditionally tore down the entire local call state, which would
    have wrongly ended the call locally for every other participant the moment any one person left a
    group call.
  - A REST `POST .../calls` to start a call over plain HTTP was tried and then deliberately
    reverted — every step after inviting (`ring`/`answer`/`reject`/`ice-candidate`/`end`) still
    requires a live WS connection anyway, so starting over WS too keeps the whole lifecycle on one
    transport. Starting a call is WS-only (`call:invite`), same as the rest of it.
- **Conversation organization**:
  - Mute/archive/pin a *conversation* — `conversation_members` gets `is_muted`/`is_archived`/
    `is_pinned`/`pinned_at`. `PATCH /v1/conversations/:hash/settings` (partial update) writes the
    caller's own membership row; broadcasts `conversation:settings_updated` to the caller's other
    devices only. `GET /v1/conversations` gets an `archived` query flag (default `false`) and every
    item now carries the four fields above plus `unread_count`; the response also carries
    `total_unread_conversations` (how many non-archived conversations have ≥1 unread message — the
    app-icon-badge number). Pinned conversations sort first within a page; exact ordering isn't
    guaranteed past page 1 for a user with more pinned conversations than one page holds.
  - Block/unblock a user — new `blocked_users` table (`@@unique([blocker_id, blocked_id])`) and
    `src/modules/blocks/` (`BlocksModule`). `POST`/`DELETE /v1/users/:user_id/block`,
    `GET /v1/users/blocked`. Gates **direct** messaging only (checked either-direction) — starting a
    direct conversation and sending into an existing one both `403` while either party has blocked
    the other; a shared group is unaffected. Only the blocker gets a `user:blocked` WS notify
    (multi-device sync) — the blocked party is never told.
  - Search messages — `GET /v1/conversations/:hash/search?q=` (one conversation) and
    `GET /v1/conversations/messages/search?q=` (every conversation the caller belongs to), both
    cursor-paginated like message history. Plain `content LIKE %q%`; excludes soft-deleted messages.
  - `prisma/migrations/20260825060000_add_conversation_settings_and_blocked_users/`.
- **Group ownership transfer** — if the owner leaves a group via self-removal,
  `ConversationsService#removeGroupMember` now promotes a successor in the same transaction as the
  `left_at` update: the longest-tenured (earliest-`joined_at`) admin, else the longest-tenured plain
  member, else no promotion (a one-member group has no one left to promote). Guarded on "no
  remaining owner among the others" rather than just "the departing member was owner", since
  `updateMemberRole` can promote a second person to owner without demoting the first. Broadcasts the
  existing `member:role_updated` event for the promoted member — no new WS event needed. No
  migration.
- **Pin/unpin an individual message** within a conversation — distinct from the conversation-level
  pin above (that pins a *conversation* to the top of the inbox; this pins one *message* within a
  conversation). `messages` gets `is_pinned`/`pinned_at`/`pinned_by` (a second FK to `users`,
  alongside the existing `sender_id` one — both relations now explicitly named,
  `"MessageSender"`/`"MessagePinner"`, since Prisma can't disambiguate two unnamed relations between
  the same two models). `POST`/`DELETE /v1/conversations/:hash/:message_hash/pin` — any active
  conversation member can pin/unpin (not sender/admin-only, matching how reactions already work);
  re-pinning an already-pinned message updates `pinned_by` to the latest pinner rather than erroring,
  unpinning an already-unpinned message is a silent no-op. Rejects pinning a deleted message.
  Broadcasts `message:pinned`/`message:unpinned`. `GET /v1/conversations/:hash/pinned` lists a
  conversation's pinned messages, most-recently-pinned first, capped at 100 with no cursor
  pagination (pinned messages are a small "highlights" set by nature, not the full history).
  `prisma/migrations/20260826060000_add_message_pin/`.
- **Sync missed messages after reconnect** — `ListMessagesQueryDto`/`ListMessagesWsDto` (REST
  `GET /v1/conversations/:hash` and WS `list_messages`) get an optional `since_id`: given, listing
  switches from its normal newest-first/backward-from-`cursor` mode to `id > since_id`, oldest-first
  (chronological replay order) — "everything I missed while disconnected". Reuses `next_cursor`
  rather than adding a new field: in sync mode it means "pass this back as `since_id` to keep paging
  forward through a large backlog" instead of "pass as `cursor` for the next older page"; `null`
  means fully caught up either way. `since_id` wins if both `since_id` and `cursor` are given. No
  migration — an audit against a 10-item WS checklist found every other item already correctly
  supported (personal rooms, on-demand conversation rooms, dedup-safe broadcast delivery, unread
  counts, delivered/edit/delete/reactions); this was the one real gap.
- `docs/MOBILE_INTEGRATION.md` — a from-source mobile integration reference: every REST endpoint
  and every WS event with exact request/response/payload shapes, the Basic→JWT auth flow and WS
  handshake auth, the room model (personal room vs. on-demand conversation room) and the client
  architecture patterns it implies (chat-list-from-personal-room, optimistic-send dedup by
  `hash`, unread-count bookkeeping, `since_id` reconnect-sync loop, multi-device/ref-counted
  presence), the bilingual (`en||km`) error format, and end-to-end example flows. Distinct from
  `TASKS.md`/`CHANGELOG.md` — a stable client-facing reference, not a project/history log.
- `GET /v1/calls/turn-credentials` — short-lived STUN/TURN `iceServers` config for a client's
  `RTCPeerConnection`, following coturn's `use-auth-secret` REST convention: `username` is
  `"<expiry-unix-ts>:<userId>"`, `credential` is `HMAC-SHA1(turn_secret, username)`
  base64-encoded. `SettingService#getTurnSettings()` reads `turn_secret`/`turn_urls`/optional
  `turn_credential_ttl_seconds` (default 3600) from the `settings` table (deployment-wide, not
  per-`oauth_client` — same convention as `getS3Settings`) and throws a bilingual
  `InternalServerErrorException` if unconfigured — the endpoint is inert until an operator deploys
  a TURN server and seeds those rows. `stun:` entries in the response carry no credentials;
  `turn:`/`turns:` entries all share one username/credential pair per request, not one each. New
  `CallsService#getTurnCredentials`, `IceServerDto`/`TurnCredentialsResponseDto`
  (`calls.model.ts`). No migration (`settings` is already a generic key-value table). Covered by
  `calls.service.spec.ts` (new) and an addition to `setting.service.spec.ts` — see `TASKS.md`
  Phase 9 for the full write-up.
- `presence:list` (WS, S→C only) — a one-shot snapshot of `{ user_id, online, last_seen_at }[]`
  for the caller's contacts, pushed right after every successful socket authentication (including
  reconnects). Closes a real gap: `presence:online`/`presence:offline` only fire on a *change*, so
  a client opening its conversation list had no way to know who was already online before it
  connected. `ChatGateway#sendPresenceSnapshot` builds it from the same in-memory
  `onlineSocketCounts` ref-count presence already uses, plus one `users.findMany` for
  `last_seen_at`; `last_seen_at` is forced `null` for anyone currently online (same "null means
  never-tracked-or-online" rule `GroupMemberDto`/`presence:offline` already follow) rather than
  leaking the DB column's last-known-offline timestamp for someone who's online right now.
  `chat-test.html` updated to match: a `presence` map seeded from `presence:list` and kept live by
  `presence:online`/`presence:offline`, with `renderMembers()` now reading live status instead of
  the one-time REST snapshot it previously trusted indefinitely.
- `docs/CALL_INTEGRATION_FLOW.md` — calling-specific integration reference distinct from
  `MOBILE_INTEGRATION.md`'s wire-level reference: precisely what "online" means for calling
  purposes, whether/how a call connects across different networks (this server is a pure signaling
  relay — media is peer-to-peer, NAT traversal is the client's job, TURN credentials above are
  this server's one contribution), the outgoing/incoming/end-call mobile flow, and what happens
  when a participant's network drops mid-call. Companion `docs/QA_CALL_TEST_PLAN.md` — the formal,
  section-by-section QA plan for the call feature (test environment, REST/WS/WebRTC signaling test
  cases, the TURN credential API above, authorization/security, DB QA, the manual multi-device/
  multi-network test cases that can't be automated, and mobile (Flutter) acceptance criteria).
- `docs/FLUTTER_INTEGRATION.md` — Flutter-specific presence walkthrough: `socket_io_client` setup,
  a `PresenceService` (`ChangeNotifier`) wired to `presence:list`/`presence:online`/
  `presence:offline`, and a `PresenceDot` widget wired into a conversation-list tile.
- `docs/FLUTTER_CALL_INTEGRATION.md` — Flutter-specific call walkthrough: `flutter_webrtc` setup
  and platform permissions, fetching TURN credentials, a global `CallManager` (per
  `MOBILE_INTEGRATION.md` §5.9's "call state is global, not screen-local" pattern) hydrated from
  `GET /v1/calls/active` on cold start, placing/answering calls, the offer/answer/ICE-candidate
  exchange (including that `call:ice-candidate` carries both the initial SDP offer and every ICE
  candidate after it, disambiguated only by payload shape — not obvious from the wire reference
  alone), owner-vs-participant `call:end` handling, and the mesh offer topology for group calls.

### Changed
- `GET /api/v1/conversations` and `GET /api/v1/folders/:folder_hash` order page 1 as pinned, then
  unread, then the newest of the rest; `cursor` pages through the rest only, so pinned and unread
  conversations no longer repeat on later pages. Response fields are unchanged; page 1 can hold
  more than `take` items.
- Global `ValidationPipe` now uses `whitelist: true`: unknown body/query fields are stripped on
  every endpoint.
- **`users.id` is now the external id itself** (`String @id @db.VarChar(255)`) — the separate
  `external_id` column is gone. Anonymous logins (no `external_id` given) now get `id` set to a
  `generateHash()` value instead of relying on autoincrement. Ripple effects:
  - Every foreign key that pointed at `users.id` — `conversations.created_by`,
    `conversation_members.user_id`, `messages.sender_id`, `message_reactions.user_id`,
    `message_reads.user_id`, `calls.caller_id`, `call_participants.user_id` — changed from `Int`
    to `String @db.VarChar(255)`, in both `prisma/schema.prisma` and the live database (migrated
    in place: FKs dropped, columns backfilled via an id map built from each user's old
    `external_id`, FKs re-added; no data loss).
  - `db/schema/users.ts` and the other Drizzle files under `db/schema/` (unused by the app, kept
    in sync anyway) updated to match.
  - `AccessTokenPayload.sub` (`login.model.ts`) is now `string`; the payload's separate
    `external_id` claim was dropped as redundant with `sub`.
  - `ProfileResponseDto` (`profile.model.ts`) dropped its `external_id` field for the same reason.
  - `ConversationsService#listConversations` no longer needs a second `users.findMany` query to
    resolve the other participant's external id — `conversation_members.user_id` already *is*
    that value now.
- `POST /api/v1/conversations/direct` and `GET`/`POST /api/v1/conversations/:conversation_hash`
  identify the conversation by its public `hash`, not its internal integer `id`.
- `ConversationResponseDto`/`ConversationListItemDto`'s `other_user_id: number` field is now
  `sender_id: string | null` (the other participant's external id, not an internal numeric id);
  both list responses' `items` field is now named `data`.
- `GET /api/v1/conversations` pagination changed from cursor-based (`cursor`/`limit`) to plain
  `skip`/`take`.
- `MessagesController`'s routes lost the `/messages` suffix — was
  `GET`/`POST /v1/conversations/:conversationHash/messages`, is now
  `GET`/`POST /v1/conversations/:conversation_hash` — which means it shares its base path with
  `ConversationsController`'s literal `/direct` route. Works today because `ConversationsModule`
  is imported before `MessagesModule` in `app.module.ts` (the literal route wins), but is
  order-dependent.
- `app.module.ts` now also imports `ConversationsModule` and `MessagesModule`.
- Conversation identification over the WebSocket API uses the same public `conversation_hash` the
  REST endpoints use, not the internal numeric id — tried numeric `conversation_id` first, switched
  once the REST-vs-WS inconsistency came up.
- WebSocket event names follow a namespaced `noun:verb` convention (`conversation:join`,
  `conversation:leave`, `message:send`/`message:new`, `message:read`, `typing:start`/`typing:stop`)
  instead of the original flat names (`join_conversation`, `send_message`/`message`,
  `mark_read`/`read`, a single `typing` event with an `is_typing` boolean). `list_messages` and
  `conversation_started` were left as-is — not part of the naming scheme being matched.
- `src/core/services/chat-events/` moved to `src/common/services/chat-events/`.
- **`external_id` → `user_id` rename, API-wide** — it was always just `users.id` under a different
  name at the API boundary; only the field/param name changes, no behavior change.
  `LoginDto.user_id`, `StartDirectConversationDto.user_id`,
  `CreateGroupConversationDto`/`AddGroupMembersDto.member_user_ids`, the `:user_id` route params on
  the member endpoints, and every description/error string that said "external id".
- `ChatGateway`'s JWT-verification logic was briefly extracted into a shared
  `AccessTokenResolverService.resolve()` (deduplicating it against `OauthJwtGuard`'s identical
  logic), then **reverted at explicit request** — `OauthJwtGuard` and `ChatGateway` each own their
  independent verification logic again, on purpose; the duplication is back by design.
- `MessagesService`/`ConversationsService` had several private response-mapping helpers
  (`mapMessage`, `mapMember`, `mapGroupConversation`, etc.) converted to DTO classes with
  constructors instead (`new MessageResponseDto(message)` rather than a function call) — applied
  across every module (messages, conversations, attachments, login, profile) for consistency with
  the existing `RepliedMessageDto` pattern.
- Race-condition protection on `reactToMessage`/`markDelivered` (see Fixed, below) was added, then
  the raw-SQL/retry version of it was **explicitly removed again at request** — both now use plain
  unprotected `upsert()` calls. The underlying race (see Fixed) is real and reintroduced by this;
  documented here so it isn't mistaken for an oversight.
- `MessagesService#sendMessage`/`#markConversationRead` now self-broadcast (`message:new`/
  `message:read`) by reusing the `conversation` object `assertMembership` already returns, matching
  how `reactToMessage`/`editMessage`/`deleteMessage`/`forwardMessage` already did — they were the two
  holdouts that instead left broadcasting to `ChatGateway`, which had to separately re-fetch
  conversation+members to do it. **Real behavior change, not just internal cleanup**: sending a
  message over **REST** now also broadcasts to the conversation's members over WS, which it never
  did before (only the WS `message:send` path broadcast). `ChatGateway`'s now-redundant broadcast
  calls, its private `broadcastToConversation()` helper, and
  `ConversationsService#listMemberUserIds()` (no callers left once the above was fixed) were
  removed.
- A `RateLimiterService` (in-memory sliding window) enforcing a limit on `message:send` — default
  10 messages/10s per user, both the WS handler and the REST send endpoint funneling through one
  check in `MessagesService#sendMessage` — was added, verified live, **then removed entirely at
  explicit request ("no need")**. Nothing of it remains: `src/common/services/rate-limiter/`, the
  `assertNotRateLimited` method, and the `MESSAGE_RATE_LIMIT*` env vars are all gone. Documented here
  (and in `TASKS.md`, restated as an open item) so it isn't rebuilt from scratch without knowing it
  was already tried once.
- `ChatEventsModule` was briefly marked `@Global()` (so `ConversationsModule`/`MessagesModule`/
  `BlocksModule`/`CallsModule` wouldn't each need to explicitly import it just to inject
  `ChatEventsService`) and verified live, then **reverted back to explicit per-module imports**
  shortly after. `ChatEventsService` genuinely does need to stay a true singleton — it holds the
  Socket.IO `Server` instance set by `ChatGateway.afterInit()`, and every other module's broadcast
  calls depend on getting that same instance, not a separate module-scoped one.
- **Attachment storage: S3 config moved to the DB; bare filename in, full URL only at response
  time**. Two related changes, iterated a few times before settling:
  - `AttachmentsService` no longer reads `S3_*` env vars — it now calls
    `SettingService.getS3Settings()` (`s3_endpoint`/`s3_port`/`s3_use_ssl`/`s3_access_key`/
    `s3_secret_key`/`s3_bucket_name` rows in `settings`) and builds the Minio client lazily on
    first upload, caching it on the service instance (`initS3()`/`initialized`, same shape as the
    reference implementation this was modeled on); `bucketExists()` is checked before every
    `putObject`, throwing if the configured bucket doesn't exist or the settings are incomplete.
  - Attachment URLs went through a relative-object-key design first —
    `message_attachments.file_url` storing a key like `chat-attachments/<uuid>.png` with
    `toAttachmentUrl`/`toAttachmentKey` (`src/common/utils/attachment-url.util.ts`, env-based)
    converting to/from a full URL at the API boundary, and `POST /v1/attachments/upload`'s response
    still returning a ready-to-use full URL — then simplified further at explicit request: no
    subfolder (`putObject`/the stored filename is just `/<randomUUID>.<ext>` directly under the
    bucket root) and no round-trip conversion at all. `POST /v1/attachments/upload`'s `file_url` is
    now the bare filename, not a usable URL; `message_attachments.file_url` stores exactly what the
    client sent back, verbatim. The full, publicly-fetchable URL
    (`SettingService.getS3PublicUrl()` + the stored filename) is computed only when an attachment
    is returned *inside a message*: `MessageAttachmentDto` takes a `baseUrl` alongside the raw
    attachment row and concatenates it in its constructor, threaded down from `MessageResponseDto`
    → every response-building method in `MessagesService` (each does
    `const baseUrl = await this.settingService.getS3PublicUrl()` before constructing its DTO(s))
    and from `ConversationResponseDto`/`ConversationListItemDto` → `ConversationsService` (a
    `message`/`last_message` embedded in a conversation response needs the same treatment).
    `getS3PublicUrl()` throwing (setting missing) is not caught anywhere in this path — it
    propagates straight out of `listMessages`/`listConversations`/etc. `attachment-url.util.ts` is
    deleted; the join is inlined at each DTO instead of living in a shared util. No migration —
    `file_url` was already a plain `VarChar(255)`, only what's written into it (and when the full
    URL gets built) changed.
- `docs/MOBILE_INTEGRATION.md` §3.5/§4.4 (Calls) updated to match the group-calling work above:
  fixed the REST paths (`/v1/call/...` → `/v1/calls/...`, wrong since the doc was first written),
  documented `call:invite`'s `participant_user_ids`, `call:answer`'s new required `target_user_id`,
  the new `call:participant-joined` event, the owner-vs-participant `call:end` distinction, and the
  mesh connection rule (who offers to whom) a real client needs to implement group calls correctly.
  §3.1 (Profile) deliberately left untouched.
- `docs/MOBILE_INTEGRATION.md` updated to match the Added entries above: §3.5 documents
  `GET /v1/calls/turn-credentials`'s response shape and its `500` "not configured for this
  deployment" case; §4.3 documents `presence:list` and why it's needed alongside the existing
  edge-triggered presence events; the intro now links to `CALL_INTEGRATION_FLOW.md`,
  `QA_CALL_TEST_PLAN.md`, `FLUTTER_INTEGRATION.md`, and `FLUTTER_CALL_INTEGRATION.md`.

### Removed
- `ws-test.js` and `ws-client.js` (root-level Node CLI testers for the WebSocket API — one
  scripted two-user scenario, one free-form single-user client) — removed on request;
  `chat-test.html` is the remaining way to exercise the gateway manually.
- A Swagger `description` block documenting the WebSocket API (`main.ts`) — OpenAPI has no concept
  of a persistent socket with named events, so it never showed up as a route; added as a
  workaround, then removed again on request.

### Fixed
- `RangeError: Invalid time value` crashing every request touching `conversation_members`,
  `calls`, or `call_participants` — `left_at`/`answered_at`/`ended_at` were
  `TIMESTAMP NOT NULL DEFAULT '0000-00-00 00:00:00'` in the live database despite
  `schema.prisma` declaring them nullable (leftover from the original Drizzle-generated DDL);
  `@prisma/adapter-mariadb` can't parse that zero-date default into a `Date`. Fixed twice in this
  window — it resurfaced after the database was reset/reseeded (different user data appeared),
  most likely by `drizzle-kit migrate` re-applying the original zero-date DDL, since the database
  had no Prisma migration history to protect it (see `prisma/migrations/0_init` above).
- `GET /api/v1/conversations`'s default `take` (was `?? 10`) and
  `GET /api/v1/conversations/:conversation_hash`'s default `limit` (was `?? 20`) silently didn't
  match their own Swagger-documented default of `30` — both now actually default to `30`.
- **Presence race on fast disconnect** — `handleConnection` fired `authenticate()` without awaiting
  it, and `handleDisconnect` never waited on `client.data.authenticated`. A socket that disconnected
  mid-auth could get marked online *after* its disconnect had already been processed, leaving it
  stuck "online" forever. `handleDisconnect` now awaits `client.data.authenticated` first.
- **Uncaught broadcast could 500 an already-successful request** — `startDirectConversation` called
  `chatEventsService.notifyUser(...)` unguarded after the transaction committed. Wrapped in
  try/catch with a warning log (now `ChatEventsService.safeBroadcast()`, shared by every broadcast
  call site) — a broadcast failure no longer fails the request.
- **WS error handler leaked internals / collapsed exception types** — `ChatGateway#handle()`'s
  catch-all forwarded any thrown error's raw `.message` (including unexpected DB errors) to the
  client, and treated `NotFoundException`/`ForbiddenException`/plain `Error` identically. Known
  `HttpException`s still return their intended message; anything else is logged server-side and
  replaced with a generic "Something went wrong!" before it reaches the client.
- **Undocumented token-via-query-string auth path** — `extractToken()` accepted
  `handshake.query.token` in addition to the two documented paths (`auth.token`, `Authorization`
  header). Query strings land in server/proxy access logs, silently widening the token-leak
  surface. Removed; only the two documented paths remain.
- **`typing:stop` never fires on abrupt disconnect** — a peer who disconnects mid-typing (crash,
  dropped network) left other members' UI stuck showing "typing…" forever. Sockets now track which
  conversations they've sent an unmatched `typing:start` for (`client.data.typingIn`), and
  `handleDisconnect` emits `typing:stop` for each of them.
- **Auth failures swallowed with no logging** — `authenticate()`'s catch-all discarded every
  exception identically (bad token vs. DB/config outage), with nothing logged, making a real outage
  indistinguishable from normal invalid-token traffic. Now logs the underlying error via
  `this.logger.warn` before disconnecting the client.
- **`.env` S3 credentials were inert** — sitting there as an HTML comment
  (`<!-- S3 Endpoint: ... -->`) instead of real `KEY=value` lines, so attachment uploads couldn't
  find them at boot.
- **Redundant DB re-queries** — `reactToMessage`/`removeReaction`/`editMessage`/`deleteMessage`/
  `forwardMessage` each called `assertMembership` (which already returns `conversation.members`)
  and then separately re-queried `listMemberUserIds()` for the same ids again, just for the
  broadcast; `forwardMessage`'s two independent `assertMembership` calls ran sequentially instead
  of via `Promise.all`; `addGroupMembers` re-fetched the whole conversation+members after
  `createMany` purely to reconstruct data already in hand; `safeBroadcast()` was copy-pasted into
  both `ConversationsService` and `MessagesService` instead of living on `ChatEventsService` once.
  All fixed — six redundant queries/duplications removed.
- **Duplicate read receipts under concurrency** — `markConversationRead` did check-then-insert
  (`findMany` unread → `createMany`) with no unique constraint on `message_reads(message_id,
  user_id)`. Two concurrent calls (multi-tab, reconnect double-emit) could insert duplicate rows.
  Reproduced directly against the live DB (3 concurrent calls → 2 duplicate rows), fixed with the
  `@@unique([message_id, user_id])` constraint plus `createMany({skipDuplicates: true})` (a single
  INSERT statement, so — unlike `upsert()` below — no separate race to guard against).
- **`upsert()` on MySQL is not atomic** — it runs a SELECT then an INSERT, so two genuinely
  concurrent upserts on the same compound-unique key can both miss the row and both attempt to
  insert; the loser gets a `P2002` unique-constraint error instead of a quiet upsert. Reproduced
  directly (3 concurrent calls → 1 succeeded, 2 threw) against both the new `markDelivered` and the
  already-shipped `reactToMessage`. Fixed with atomic `INSERT ... ON DUPLICATE KEY UPDATE` raw SQL,
  **then explicitly reverted at request** back to plain `upsert()` — see the Changed entry above;
  the race is real and currently unguarded again, by design.
- `chat-test.html` — the incoming-call banner was visible on page load: `.incoming-call { display:
  flex }` was beating the `hidden` attribute in the CSS cascade (author styles win over the UA
  `[hidden]` rule at equal specificity). Fixed with `.incoming-call[hidden] { display: none }`.
- `chat-test.html` — `teardownCall()` stopped media tracks/closed peer connections and *then*
  re-enabled the "Start call" button in one straight sequence; if anything threw during a real
  camera/`RTCPeerConnection`'s cleanup (more failure modes than a synthetic test stream hits), the
  button never re-enabled — reproduced live as "Start call stays disabled after cancelling before
  being answered." Wrapped cleanup in `try/finally` (button always re-evaluated; errors now log to
  the Event Log panel instead of silently killing the rest of the function) and guarded
  `pc.onicecandidate`/`pc.ontrack` against firing after the call state is already torn down.
- **Duplicate direct conversations under concurrency** — the old find-or-create for a direct
  conversation had no unique constraint backing the (type=direct, member-pair) combination, so two
  near-simultaneous `startDirectConversation` calls between the same pair could create two separate
  conversations. New `conversations.direct_key` — a deterministic, order-independent SHA-256 hash of
  the sorted pair of user ids (`directConversationKey()`), unique-indexed, `null` for `group`
  conversations. `startDirectConversation` now resolves via `upsert()` on `direct_key`, catching and
  retrying on the P2002 conflict from MySQL's non-atomic `upsert()` (same pattern as
  `BlocksService#blockUser`). Also added `@@unique([conversation_id, user_id])` on
  `conversation_members` (nothing previously stopped a user getting two membership rows in one
  conversation) so the member insert can safely use `createMany({skipDuplicates: true})`.
  `prisma/migrations/20260825140000_add_direct_conversation_key/` and
  `..._add_direct_conversation_key_unique_index/` (split in two so the unique index could be added
  only after backfilling every pre-existing direct conversation's `direct_key` via the app's own
  `directConversationKey()` util, not raw SQL — MySQL's `_ci` collation sorts case-insensitively
  while JS's `.sort()` doesn't, so a raw-SQL backfill risked computing a different hash than the app
  would at lookup time for some ids).
- **Stale call never cleared on disconnect** — `initiateCall` blocks a new invite while a `calls`
  row is `ringing`/`active`, but nothing ever moved a call out of that state when a participant's
  socket just dropped (crash, closed tab/app, killed connection) without emitting `call:end` — the
  call sat stuck forever, permanently blocking new invites in that conversation. `ChatGateway
  .markOffline` now calls `CallsService.endStaleCallsForUser(userId)` once a user has zero sockets
  left (reusing the same ref-counted `onlineSocketCounts` presence already uses, so a multi-device
  user with one dead socket and one live one is correctly left alone), running every call they're
  still `invited`/`ringing`/`joined` on through the existing `endCall` logic. Verified live against
  the real dev server + DB, not just reasoned about: a caller dropping mid-ring auto-cancels the
  call and frees the conversation for a new invite; a callee dropping while the caller is still
  joined correctly leaves the call `active` rather than silently killing it (the caller can still
  explicitly `call:end` it); the phone-disconnects/web-stays-connected multi-device case correctly
  leaves the call untouched, only clearing once every device is gone.
- **ICE candidates dropped when they raced ahead of the SDP they depend on** — `chat-test.html`'s
  `onCallSignal` called `pc.addIceCandidate()` the instant a candidate arrived, but a candidate can
  (and, reproduced live, sometimes does) arrive before `call:answer`'s SDP has been applied to that
  same peer connection — `addIceCandidate()` throws ("remote description was null") until
  `setRemoteDescription()` resolves, and the candidate was just logged as an error and lost, never
  retried. Enough dropped candidates (often the first, most useful ones) and ICE can't find a
  working pair before its own timeout, landing the connection in `failed` ~15s later — reproduced
  live as exactly that. Fixed with a per-remote-user `pendingCandidates` buffer: a candidate that
  arrives before `pc.remoteDescription` is set is queued instead of applied, and
  `flushPendingCandidates()` drains it right after `setRemoteDescription()` resolves in both
  `handleOffer()` (answerer side) and `onCallAnswerEvent()` (offerer side). This is a client bug,
  not a server one, but the same ordering hazard applies to any real WebRTC client (Flutter
  included) that doesn't buffer-and-flush candidates the same way.
- **`call:end` could permanently strand a call at `status: active`** — `endCall` only closed a call
  out once *nobody* was left `joined`, but both parties end up `joined` once connected (caller
  auto-joins, callee joins on answer). When one side hung up, only their own participant row flipped
  to `left` — the other side's client only tears down its own UI locally on receiving `call:end`, it
  never tells the server it left too — so the call sat stuck at `active` forever, permanently
  blocking every future `call:invite` in that conversation with "already an active call". Reproduced
  live end-to-end. Fixed by closing the call once fewer than 2 participants remain `joined` (not
  zero), and force-flipping any still-`joined` straggler to `left` when it closes — see the
  `call:end` bullet under Calls above for the owner-vs-participant distinction added alongside this.

## [0.0.4] - 2026-08-22

### Added
- `src/modules/auth/` — `POST /api/v1/auth/login`: resolves-or-creates a user by `external_id`
  (same rules as the old `users.service.ts`: anonymous user when omitted, existing user returned
  when it already belongs to the calling client, `ConflictException` when it belongs to a
  different one) and returns a JWT `{ access_token }`. `auth.module.ts` wires `JwtModule`,
  `PrismaService`, `SettingService`, `OauthGuard` (Basic auth) into `login/login.controller.ts` +
  `login/login.service.ts`; `login/login.model.ts` holds `LoginDto`, `AccessTokenResponseDto`,
  and the `AccessTokenPayload` JWT-claims shape (`sub`, `external_id`, `client_id`) shared by the
  guard, decorator, and profile module below.
- `SettingService.getSessionDuration()` uncommented and wired up: `LoginService.issueAccessToken`
  now signs the token with `expiresIn` read from the `session_duration` setting (seconds; `500`
  if it's missing/non-numeric/`<= 0`) instead of issuing a non-expiring token.
- `OauthJwtGuard` now does more than verify the JWT signature: after `verifyAsync`, it loads the
  `users` row for `token.sub` and rejects with `401` if it's missing or its `oauth_client_id`
  no longer matches `token.client_id` (token for a deleted/reassigned user), then attaches both
  `request.token` (decoded JWT) and `request.user` (the DB row) to the request. Needs
  `PrismaService` injected now.
- `src/common/decorators/token.decorator.ts` (`CurrentToken`) — reads `request.token`; not
  currently used by any controller (`profile` reads `request.user` directly via `@Req()`
  instead), kept as a ready-made primitive for a future endpoint that only needs the claims.
- `src/modules/profile/` — `GET /api/v1/profile/me`, guarded by `OauthJwtGuard`:
  `profile.controller.ts` reads `req.user.id` off the raw request and calls
  `profile.service.ts#getProfile(userId)`, which re-queries `users` scoped to
  `{ id, external_id, created_at, updated_at }` (`oauth_client_id` never leaves the query) and
  throws `NotFoundException` if the id doesn't resolve. `profile.model.ts` holds
  `ProfileResponseDto`.

### Changed
- `app.module.ts` now imports `AuthModule` and `ProfileModule` in place of `UsersModule`.

### Removed
- `src/modules/users/` (`users.controller.ts`/`.service.ts`/`.model.ts`/`.module.ts`) — the
  `POST /api/v1/users/registration` endpoint from 0.0.3 is superseded by
  `POST /api/v1/auth/login` above; no other module referenced it.
- A client-credentials `POST /api/v1/auth/token` endpoint (token bound to the client only, no
  user) was added alongside `login` and then removed again as unneeded — `LoginService` no
  longer exposes `issueAccessToken` publicly, it's a private helper called only by `login()`.
- `src/common/decorators/user.decorator.ts` (`CurrentUser`) — added for `profile.controller.ts`,
  then deleted once that controller settled on reading `request.user` off a raw `@Req()` instead.

## [0.0.3] - 2026-08-22

### Added
- Full relational `prisma/schema.prisma`: every foreign-key column across the 12 chat tables now
  has a matching `@relation` (`users.oauth_client`, `conversations.creator`,
  `conversation_members.conversation`/`.user`, `messages.conversation`/`.sender` plus a
  self-relation `replied_message`/`replies` for threaded replies, `message_reactions`,
  `message_reads`, `message_attachments`, `calls`, `call_participants`, and the back-reference
  arrays on `users`/`conversations`/`oauth_clients`/`oauth_client_grant_types`) instead of bare
  `Int`/`Int?` columns.
- Matching Drizzle schema files for the same tables/relations — `db/schema/users.ts`,
  `conversations.ts`, `conversation-members.ts`, `messages.ts` (self-referencing
  `replied_message_id`), `message-reactions.ts`, `message-reads.ts`, `message-attachments.ts`,
  `calls.ts`, `call-participants.ts` — plus `drizzle/0000_classy_sentry.sql` generated from them,
  creating all 12 tables with their FK constraints.
- `src/modules/users/` — `POST /api/v1/users/registration` endpoint: `users.model.ts`
  (`CreateUserDto`, pinned to the generated Prisma `users` type via
  `implements Pick<users, 'external_id'>` rather than hand-maintained fields),
  `users.service.ts` (creates an anonymous user when no `external_id` is given; resolves the
  existing user when `external_id` already belongs to the same client; `ConflictException` if it
  belongs to a different one), `users.controller.ts`, `users.module.ts`.
- `src/common/guards/oauth/oauth.guard.ts` (`OauthGuard`) — Basic-auth guard for the calling
  `oauth_clients` app (`client_id`/`client_secret` via `bcrypt.compare`), attaching the row to
  `request.oauthClient`. Replaces `ClientAuthGuard`.
- `src/common/decorators/oauth-client.decorator.ts` (`CurrentOauthClient`) — reads
  `request.oauthClient`; replaces `CurrentClient`.
- `src/common/guards/oauth-jwt/oauth-jwt.guard.ts` (`OauthJwtGuard`) + `@nestjs/jwt` dependency —
  Bearer JWT guard using `SettingService.getSecret()`; not wired into any module yet, and not
  currently lint-clean (several `no-unsafe-*` errors from the untyped `request`/`token`).
- `.addBearerAuth()` alongside `.addBasicAuth()` in `main.ts`'s Swagger config, for the above.

### Changed
- `SettingService.getSecret()` uncommented and live again.
- `main.ts`: `setGlobalPrefix('api')` (was `'api/v1'` — `v1` now lives on individual controller
  paths instead, e.g. `users.controller.ts`'s `v1/users/registration`, combining to the same
  `/api/v1/users/registration` route); `ValidationPipe` dropped `whitelist: true` (unknown body
  fields are no longer stripped, only `transform: true` remains); `bootstrap()` call is no longer wrapped in
  `void`, so `pnpm lint` flags it again (`@typescript-eslint/no-floating-promises`); added a
  Cambodia-time log line; CORS falls back to `http://localhost:5000` when `ALLOW_CORS` is unset.
- `nest-cli.json`: the `@nestjs/swagger` CLI plugin (auto-inferred Swagger schemas from DTO
  types) was tried and then removed again — DTOs need manual `@ApiProperty()` /
  `@ApiPropertyOptional()` from here on, as on `CreateUserDto`.

### Removed
- `src/common/guards/client-auth.guard.ts` (`ClientAuthGuard`) and
  `src/common/decorators/current-client.decorator.ts` (`CurrentClient`) — superseded by
  `OauthGuard` / `CurrentOauthClient` above.
- `skills-lock.json` — Prisma AI-agent skills lockfile, unreferenced by any app code or script.
- The admin-registration work previously listed here (`RegisterDto`/`RegisterService`/
  `RegisterController` under `src/modules/auths/register/`, plus the old `ClientAuthGuard`
  wiring) was never actually committed and no longer exists on disk — dropped from this
  changelog since it didn't reflect the real tree.

## [0.0.2] - 2026-08-06

### Added
- Core chat feature: 1:1 messaging, scoped per integration (`oauth_clients`), keyed by external
  user ids owned by the calling project (no local `users` table).
  - `conversations` / `messages` tables — `db/schema/conversations.ts`, `db/schema/messages.ts`
    (Drizzle, migration source of truth) mirrored in `prisma/schema.prisma` (query layer).
    `conversations` is unique on `(client_id, participant_one_id, participant_two_id)` with
    participant ids always stored in sorted order, so a pair of users maps to exactly one
    conversation regardless of call order.
  - `ChatModule` (`src/modules/chat/`) — `ChatController` + `ChatService`, guarded by the
    existing `ClientAuthGuard`, under `POST/GET /api/v1/chat/conversations`:
    - `POST /chat/conversations` — get-or-create the 1:1 conversation for two participant ids.
    - `GET /chat/conversations` — list a participant's conversations, newest activity first,
      each with its last message and unread count.
    - `GET /chat/conversations/:id` — fetch one conversation (403 if the caller isn't a
      participant, 404 if it belongs to a different integration).
    - `POST /chat/conversations/:id/messages` — send a message.
    - `GET /chat/conversations/:id/messages` — cursor-paginated message history.
    - `POST /chat/conversations/:id/read` — mark read up to now, per participant.
  - `CurrentClient` param decorator (`src/common/decorators/current-client.decorator.ts`) —
    reads the authenticated integration off `request.client`.
- `drizzle/0001_add_chat_tables.sql`, `drizzle/0002_fix_conversation_nullable_timestamps.sql`.

### Changed
- `ClientAuthGuard` now attaches the authenticated `oauth_clients` row to `request.client` (was
  previously discarded after the credentials check), so downstream handlers can scope queries to
  the calling integration via `@CurrentClient()`.

### Fixed
- `RangeError: Invalid time value` on every read that touched the new nullable timestamp columns
  (`participant_one_read_at`, `participant_two_read_at`, `last_message_at`). Cause: this
  database has `explicit_defaults_for_timestamp` off, so a defaultless nullable MySQL/MariaDB
  `timestamp` column silently becomes `NOT NULL DEFAULT '0000-00-00 00:00:00'` (or
  `CURRENT_TIMESTAMP` for the first such column in the table) instead of staying nullable —
  `@prisma/adapter-mariadb` then fails parsing that value back into a `Date`. Switched those
  three columns to `datetime`, which isn't subject to that legacy behavior. Any *future*
  nullable timestamp column added to this schema needs the same treatment.
- `PrismaService.onApplicationShutdown` / `SettingService` — removed two pre-existing unused
  symbols (`signal` param, `InternalServerErrorException` import) that were failing `pnpm lint`.
- `src/main.ts` — `bootstrap()` call wasn't awaited/handled, tripping
  `@typescript-eslint/no-floating-promises`; wrapped with `void`.

## [0.0.1] - 2026-08-01

### Added
- Drizzle ORM wired up as the project's actual database access layer (Prisma kept only as a
  schema reference, not used for queries/migrations).
  - `drizzle.config.ts` — mysql dialect, schema at `./db/schema`, migrations output to `./drizzle`.
  - `db/index.ts` — Drizzle client over a `mysql2` pool; uses `DATABASE_URL` if set, otherwise
    falls back to discrete `DB_HOST`/`DB_USER`/`DB_PASS`/`DB_NAME`/`DB_PORT`.
  - `db/schema/users.ts`, `admins.ts`, `oauth-clients.ts`, `oauth-client-grant-types.ts`,
    `app-versions.ts` — table definitions mirroring the Prisma models.
  - `db/schema/index.ts` — barrel export of all tables.
- New tables: `oauth_clients`, `oauth_client_grant_types` (indexed on `client_id`), `admins`,
  `app_versions`.

### Changed
- `Users` model/table renamed to lowercase `users`; `createdAt`/`updatedAt` columns renamed to
  `created_at`/`updated_at` across all tables for snake_case consistency with Prisma.
- Reset `drizzle/` migration history after the database was found empty and the journal
  referenced missing `.sql` files; regenerated a single clean migration matching current schema.

### Fixed
- Prisma v7 schema validation error (`P1012`) caused by `datasource.url` no longer being
  supported in `schema.prisma`. Removed `url = env("DATABASE_URL")` from the datasource block
  (connection now lives in `prisma.config.ts`).
- `prisma/schema.prisma` generator updated to the v7 `prisma-client` provider with explicit
  `output = "../generated/prisma"` and `moduleFormat = "cjs"`.
- Installed `@prisma/adapter-mariadb`, the required v7 driver adapter for the `mysql` datasource
  provider.

### Commands
```bash
pnpm drizzle-kit generate   # write a new SQL migration from schema changes
pnpm drizzle-kit migrate    # apply pending migrations to the database
pnpm drizzle-kit studio     # browse the live database in a local web UI
```
