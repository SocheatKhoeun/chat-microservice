# Conversation Folders — Feature Spec & Task Plan

Telegram-style conversation folders for the chat microservice: each user groups their
conversations into their own folders, in their own order, synced across all their
devices. A folder is a hand-picked list of the user's conversations, direct or group.
This document is the spec, the API contract and the step-by-step build plan.
The test cases live in
[`CONVERSATION_FOLDERS_QA_TEST_PLAN.md`](./CONVERSATION_FOLDERS_QA_TEST_PLAN.md).

Written 2026-11-07 against the code on branch `message-encryption`. Existing
code it builds on is cited inline (`ConversationsService.listConversations`,
`ChatEventsService.notifyUser`, `conversation_members.is_pinned / is_archived`).

---

## 1. Feature set

| # | Feature | Telegram | This service | Phase |
| --- | --- | --- | --- | --- |
| F1 | "All chats" default folder, always first, read-only | Yes | Shown by the client from `GET /v1/conversations`; not part of the folders API | 1 |
| F2 | Create folder with name + emoji icon | Yes | `name` (≤ 12 graphemes) + `emoji` | 1 |
| F3 | Hand-picked conversations in a folder (direct and group) | Yes | `conversations[]` | 1 |
| F4 | Edit folder (name, emoji, conversations) | Yes | `PATCH` | 1 |
| F5 | Delete folder; conversations stay | Yes | `DELETE` | 1 |
| F6 | Reorder folders | Yes | `PATCH /order` | 1 |
| F7 | One conversation in several folders | Yes | No cross-folder uniqueness | 1 |
| F8 | Sync across devices | Yes | `folders:updated` socket event | 1 |
| F9 | Two devices changing folders at once | Last write wins | Last write wins (no version check) | 1 |
| F10 | List conversations in a folder | Yes | `GET /:folder_hash/conversations` | 1 |
| F11 | Folder limits | 10 free / more with Premium | 10 per user | 1 |
| F12 | Pinned conversations per folder, own order | Yes | `conversation_folder_items.pin_position` | 2 |
| F13 | Unread badge per folder | Yes | `unread_count` per folder | 2 |
| F14 | Mark whole folder as read | Yes | `POST /:folder_hash/read` | 2 |
| F15 | "Add to folder" from a conversation's menu | Yes | `GET/PUT /v1/conversations/:hash/folders` | 2 |

Client-only, no server work: folder tabs vs. side bar layout, swipe between
folders, "hide folder tabs" setting.

**Deliberately not included** (decided 2026-11-07):

- Telegram's automatic rules — "all groups", "all direct conversations", and hiding
  muted / read / archived conversations — and the **excluded conversations** list that only
  makes sense with those rules. Folders are hand-picked lists: a conversation is in a
  folder because the user put it there.
- Suggested folders ("Unread", "Groups"): they depend on those rules.
- Folder color tags and shareable folder links.
- Contacts, bots and channels: this service has no model for them.

---

## 2. Rules

**Folders**

- Each user has their own folders. Nobody else can read or change them.
- "All chats" is drawn by the client, always first, and isn't returned by
  the folders API. Its content is today's `GET /v1/conversations`: every
  conversation the user is an active member of, **except archived ones**,
  which stay under `?archived=true` as now. Because it isn't stored or
  listed, it can't be renamed, edited, moved or deleted.
- `name`: trimmed, 1–12 characters, checked on the DTO with
  class-validator's `@MaxLength(12)`. That counts UTF-16 code units, like
  `String.length`: Khmer and emoji use more than one unit per visible
  character (`ខ្មែរ` = 5, `👨‍👩‍👧` = 8), so they reach the limit sooner.
- `emoji`: optional string up to 16 characters (`@MaxLength(16)`); the API
  doesn't check that it is really one emoji.
- At most 10 folders per user (`settings.folder_max_per_user`, default 10).
- A folder has 1–100 conversations (`settings.folder_max_conversations`, default 100). Each must be a conversation the user is an active member
  of. Sending the same conversation twice counts it once.
- Deleting a folder is a **soft delete**: `status` goes from `1` (active)
  to `0` (inactive). The row and its `conversation_folder_items` rows stay in the
  database; no conversation, message or membership is touched.
- A folder with `status = 0` behaves as if it doesn't exist: it isn't
  listed, every endpoint returns 404 FOLDER_NOT_FOUND for it, it doesn't
  count toward the 10-folder limit, and reorder ignores it. There is no
  restore endpoint.

**Which conversations a folder shows**

- Its conversations where the user's membership has `left_at IS NULL`.
- Muted and archived conversations are shown: the user put them there on purpose.
- Leaving a conversation hides it from every folder; the row stays, so rejoining
  brings it back. Deleting a conversation cascades its folder rows away
  (there is no delete-conversation endpoint today, so this only happens at
  the database level).
- If every conversation in a folder is left, the folder stays and shows empty. Only
  new writes are blocked by the 1-conversation minimum.

**Order inside a folder**

- Phase 1: the same order `listConversations` uses today — the global
  `is_pinned` first, then newest conversation first (`conversation_id desc`).
  Not latest activity.
- Phase 2: a folder's own pins replace `is_pinned` inside that folder. Up to
  5 pins, each one of the folder's conversations. Pinned conversations come back only on the
  first page (no `cursor`), in `pin_position` order, ahead of the rest; the
  cursor (`conversation_id < cursor`) pages only through the unpinned conversations.
  This stops a pinned conversation with a high id from reappearing on later pages.

**Request validation**

- DTOs are validated by the global pipe in `main.ts`:
  `new ValidationPipe({ transform: true, whitelist: true })`. Unknown fields
  are stripped and ignored, not rejected, for every endpoint in the service.
  (`forbidNonWhitelisted` was left out: it would 400 any existing client
  that sends an extra field.)
- Folder writes are rate-limited to 30 per minute per user → `429` (task 10).
- Errors follow the service's existing style: a Nest HTTP exception whose
  `message` is `'English||Khmer'`, with no error code field (§5.4).

---

## 3. Sync between devices

Folders sync with **last write wins**, as in Telegram. There is no version
number and no 409: if two devices change folders at the same moment, the
change that reaches the server last is the one kept.

1. Each write runs in one database transaction, so a change is saved
   completely or not at all.
2. After it commits, the server emits `folders:updated` (empty payload) to
   the user's room via `ChatEventsService.notifyUser`.
3. Every device of that user that's online, including the one that made
   the change, refetches `GET /v1/folders`.
4. A device that reconnects refetches once, since it may have missed events.

New messages, reads, mutes, archives and leaving a conversation don't send
`folders:updated`: they change what a folder *shows*, not the folder itself.
Clients already get `message:*` events, or refetch
`GET /:folder_hash/conversations`.

---

## 4. Data model

The models are in [`prisma/schema.prisma`](../prisma/schema.prisma) (search
for `conversation_folder`). That file is the source of truth; this section explains
it. The Drizzle schema in `db/schema/` still has to be written to match
(task 2).

| Table | Purpose | Columns | Constraints | Phase |
| --- | --- | --- | --- | --- |
| `conversation_folders` | One row per custom folder | `hash VARCHAR(255) UNIQUE`, `user_id`, `name VARCHAR(64)`, `emoji VARCHAR(16)`, `position`, `status TINYINT DEFAULT 1` | index `(user_id, status, position)`; FK user → cascade | 1 |
| `conversation_folder_items` | The conversations in a folder | `folder_id`, `conversation_id`, `pin_position` (phase 2) | unique `(folder_id, conversation_id)`; index `conversation_id`; both FKs cascade | 1 |

All three changes go in one migration, including the phase 2 column
`pin_position`. It stays null until phase 2 ships, and one migration avoids
another schema change later.

```
users 1 ──< conversation_folders 1 ──< conversation_folder_items >── 1 conversations
```

Design decisions:

- **`hash` is the public id.** Like conversations, messages and calls, a
  folder is addressed in the API by `hash` (set with `generateHash()` on
  create), never by its numeric `id`. Sequential ids would reveal how many
  folders exist and invite guessing; the numeric `id` is only used inside
  the database (foreign keys, joins).
- **"All chats" is not a row** and isn't in any folders response; the
  client shows it from the conversation list.
- **Unique `(folder_id, conversation_id)`**: a conversation is in a folder at most
  once, but can be in any number of folders.
- **`position` is not unique.** A reorder rewrites every row in one
  transaction, and MySQL checks unique keys row by row, so swapping two
  folders would fail halfway.
- **Column sizes.** MySQL `VARCHAR(n)` counts code points in utf8mb4. 12
  graphemes of Khmer (several code points each) fit in 64; one ZWJ or flag
  emoji sequence fits in 16. The 12-grapheme and single-emoji rules are
  checked in the service, not the database.
- **Soft delete with `status`.** `1` = active, `0` = inactive (deleted).
  `DELETE /v1/folders/:folder_hash` only sets `status = 0`, so deleted folders
  can be audited or restored by hand later. Every query on `conversation_folders`
  must filter `status = 1`; the index starts with `(user_id, status)` so
  that filter stays cheap. A `TINYINT` rather than a boolean leaves room
  for more states later.
- **Hard deletes still happen through cascades.** Deleting a user removes
  their folders (active or not). Deleting a conversation removes it from
  every folder. Replacing a folder's `conversations` with PATCH hard-deletes the
  old `conversation_folder_items` rows; only folders are soft-deleted.
- **Positions** are re-packed 1..n over the **active** folders on reorder
  and delete (≤ 10 rows). A soft-deleted folder keeps its old `position`,
  which is ignored.

---

## 5. API

All routes: `@UseGuards(OauthJwtGuard)` (401 without a valid token), scoped
to `req.user.id`, Swagger tag `Mobile - Conversation Folders`. Conversations are referenced
by conversation `hash` and folders by folder `hash`, like the rest of the
API. A folder's numeric `id` is never returned or accepted.

### 5.1 Endpoints

| Method | Path | Body / query | Returns | Phase |
| --- | --- | --- | --- | --- |
| GET | `/v1/folders` | `skip` (default 0), `take` (1–100, default 20) | `{ total, folders[] }` — only your own active folders, by position | 1 |
| GET | `/v1/folders/:folder_hash` | — | folder | 1 |
| POST | `/v1/folders` | `{ name, emoji?, conversations[] }` | `201` folder | 1 |
| PATCH | `/v1/folders/:folder_hash` | `{ name?, emoji?, conversations? }` — `conversations` replaces the whole list | folder | 1 |
| DELETE | `/v1/folders/:folder_hash` | — (sets `status = 0` internally) | `{ message: 'Folder deleted!\|\|លុបថតរួចរាល់!' }` | 1 |
| POST | `/v1/folders/:folder_hash/conversations` | `{ conversations[] }` — ones already in the folder are ignored | `201` folder | 1 |
| DELETE | `/v1/folders/:folder_hash/conversations/:conversation_hash` | — | `{ message: 'Conversation removed from folder!\|\|បានដកការសន្ទនាចេញពីថតរួចរាល់!' }` | 1 |
| PATCH | `/v1/folders/order` | `{ folder_hashes[] }` | `{ total, folders[] }` | 1 |
| GET | `/v1/folders/:folder_hash/conversations` | `take`, `cursor` (same as conversation list) | `ConversationListResponseDto` | 1 |
| POST | `/v1/folders/:folder_hash/read` | — | `{ marked: n }` | 2 |
| GET | `/v1/conversations/:hash/folders` | — | `{ folder_hashes[] }` this conversation is in | 2 |
| PUT | `/v1/conversations/:hash/folders` | `{ folder_hashes[] }` | `{ folder_hashes[] }` | 2 |

`/v1/folders/all/conversations` delegates to
`ConversationsService.listConversations` and returns the same result as
`GET /v1/conversations` (archived conversations hidden), so clients can treat every
tab the same way.

All paths are served under the app's global `api` prefix
(e.g. `GET /api/v1/folders`).

Any hash that isn't one of your active folders — including `all` —
returns 404 FOLDER_NOT_FOUND. `PATCH /order` takes your folder hashes only; `all` or any other
hash gives 400 FOLDER_ORDER_INVALID.

To set `emoji` back to none, send `"emoji": null` in PATCH.

### 5.2 Create body

```json
{
  "name": "Work",
  "emoji": "💼",
  "conversations": ["a1b2c3", "d4e5f6"]
}
```

### 5.3 Folder in responses

```json
{
  "hash": "f8Kd2mPq7xLa9Rt3",
  "name": "Work",
  "emoji": "💼",
  "position": 1,
  "conversations": ["a1b2c3", "d4e5f6"],
  "pinned_conversations": ["d4e5f6"],
  "unread_count": 4
}
```

`conversations` lists only conversations the user is still an active member of.
`pinned_conversations` lists the folder's pinned conversations in pin order
(up to 5, independent of "All chats" pins). `unread_count` is phase 2 and is
`0` for now.

Folders start at position 1. "All chats" is not in the response; the client
shows it first.

### 5.4 Errors

Errors use the service's existing format: Nest's default body
`{ statusCode, message, error }`, where `message` is `'English||Khmer'`
(e.g. `blocks.service.ts`, `conversations.service.ts`). No error code is
sent.

The **label** column is for this doc and the QA plan only. It is never in a
response. Clients and tests tell errors apart by status + message. Like
the rest of the service, each message is written inline where it's thrown
in `folders.service.ts`; there is no shared constants file.

The Khmer text for the new messages is a first draft — have a native
speaker review it before release. Rows marked *existing* reuse a message
the service already throws.

| Label | Status | `message` | When |
| --- | --- | --- | --- |
| VALIDATION | 400 | class-validator's messages (array) | Checked on the DTOs: missing / wrong-type field, `name` empty after trim or longer than 12, `emoji` longer than 16, `conversations` empty or more than 100 in one request |
| FOLDER_EMPTY | 400 | `A folder must include at least one conversation!\|\|ថតត្រូវមានការសន្ទនាយ៉ាងហោចណាស់មួយ!` | Removing a folder's last conversation |
| FOLDER_CONVERSATIONS_LIMIT | 400 | `A folder can have at most 100 conversations!\|\|ថតអាចមានការសន្ទនាបានច្រើនបំផុត ១០០!` | Adding conversations would take the folder past 100 |
| FOLDER_LIMIT | 400 | `You can have at most 10 folders!\|\|អ្នកអាចមានថតបានច្រើនបំផុត ១០!` | Creating folder number 11 |
| FOLDER_ORDER_INVALID | 400 | `Folder order must list each of your folders once!\|\|លំដាប់ថតត្រូវរាយថតរបស់អ្នកនីមួយៗតែម្តង!` | `folder_hashes` isn't exactly the user's folders, once each (includes another user's hash) |
| FOLDER_PIN_INVALID | 400 | `You can pin up to 5 conversations that are in this folder!\|\|អ្នកអាចខ្ទាស់ការសន្ទនាដែលមានក្នុងថតនេះបានច្រើនបំផុត ៥!` | Pinned conversation not in the folder, or > 5 pins |
| UNAUTHORIZED | 401 | *existing* `OauthJwtGuard` messages | Missing, invalid or expired JWT |
| FOLDER_NOT_FOUND | 404 | `Folder not found!\|\|រកមិនឃើញថត!` | Missing, soft-deleted (`status = 0`), or another user's (404, not 403, so ids don't leak) |
| CONVERSATION_NOT_FOUND | 404 | *existing* `Conversation not found!\|\|រកមិនឃើញការសន្ទនា!` (`assertMembership`) | Hash the user isn't an active member of |
| RATE_LIMITED | 429 | `Too many requests. Please try again later!\|\|សំណើច្រើនពេក។ សូមព្យាយាមម្តងទៀតនៅពេលក្រោយ!` | More than 30 folder writes per minute per user (override the throttler's default message) |

### 5.5 Socket events

| Event | Payload | When |
| --- | --- | --- |
| `folders:updated` | `{}` | After any folder write commits, to the user's room |

Emit after the transaction commits, never inside it, wrapped in
`ChatEventsService.safeBroadcast` like the other emitters.

---

## 6. Tasks, step by step

Status on 2026-11-07: tasks 2–6 done, plus folder detail and
add/remove-conversation endpoints (§5.1), all checked end to end over HTTP
against the local database (28 checks).

- Task 2: Prisma and Drizzle schemas, Drizzle migration
  `0006_add_conversation_folders`, Prisma client regenerated, tables applied
  to the local `chat_db_dev` by raw SQL.
- Tasks 3–5: `src/modules/folders/` with DTO validation and
  transactional writes. The version check (task 5) was built, then removed
  on 2026-11-07: folders now use last write wins, and `users.folders_version`
  was dropped.
- Decided in task 1: duplicate folder names are allowed. The folder and
  per-folder conversation limits are read from the `settings` table (see §7).
- Next: task 7 (reorder), then task 8 (conversations in a folder).

Build in order; each task can merge alone once its "done when" passes.
Task 5 is a spike that should run right after task 1: every write depends
on it, and it's the first interactive transaction in this codebase.

### Phase 1 — core folders

- [ ] **1. Confirm decisions.** Agree on the limits (10 folders, 100 conversations,
  5 pins, 30 writes/min) and the open questions in §7. Already decided:
  hand-picked folders only (no rules or excluded conversations), and the existing
  `'English||Khmer'` error format with no codes.
  - Done when: §7 is answered or explicitly deferred.
- [x] **2. Schema + migration (Prisma and Drizzle).** This repo keeps both
  schemas in sync — commit `6d4ea1d` changed `prisma/schema.prisma`,
  `db/schema/*.ts`, `prisma/migrations/` and `drizzle/` together. Do the same:
  - Prisma: **models done** in `prisma/schema.prisma` (§4; `prisma validate`
    passes). Still to run:
    `pnpm exec prisma migrate dev --name add_conversation_folders` and
    `pnpm exec prisma generate`.
  - Drizzle: add `db/schema/conversation-folders.ts` and `conversation-folder-items.ts`, export them from
    `db/schema/index.ts`, then `pnpm db:generate add_conversation_folders`.
  - Done when: both migrations apply on an empty DB and on a copy of the
    current one, and produce the same tables.
- [x] **3. Module skeleton.** `src/modules/folders/` with
  `folders.module.ts`, `.controller.ts`, `.service.ts`, `.model.ts`
  (DTOs) — the same four files as every other module — following
  `src/modules/blocks/`. Import `ConversationsModule`, `MessagesModule` and
  `ChatEventsModule` (the first two already export their services). Register
  in `app.module.ts`. Validation uses the global pipe (no controller pipe).
  - Done when: `GET /v1/folders` returns `{ total: 0, folders: [] }` for a new user.
- [x] **4. Validation.** class-validator decorators on the DTOs (name 1–12
  after trim, emoji ≤ 16, 1–100 conversations), duplicates removed in the
  service, and `resolveConversationHashes()` → conversation ids among active
  memberships, throwing the existing "Conversation not found!" 404.
- [x] ~~**5. Version guard.**~~ Built and checked on MariaDB, then removed:
  folders use last write wins (§3). Writes still run in one transaction.
- [x] **6. Create / edit / delete.** In one transaction each. New folder at
  `max(position) + 1`. PATCH with `conversations` deletes the folder's rows and
  inserts the new list in the same transaction. DELETE sets `status = 0`
  (no row is removed) and re-packs the active folders' positions 1..n.
  Every query in the module filters `status = 1`, including the folder
  count for FOLDER_LIMIT.
  - Done when: every phase-1 error in §5.4 is hit by a test that checks
    status + message.
- [x] **7. Reorder.** `PATCH /v1/folders/order`.
  - Done when: order persists; missing / extra / foreign hash → 400
    FOLDER_ORDER_INVALID.
- [ ] **8. Folder conversations.** Extract the query part of
  `ConversationsService.listConversations` into a helper that takes an extra
  `where` and an `archived` option, keeping its order
  (`is_pinned desc, conversation_id desc`) and cursor
  (`conversation_id < cursor`). For a folder, the `where` is: conversation id
  in the folder's `conversation_folder_items`, `left_at IS NULL`, and **no** archive
  filter (the list's default `is_archived = false` must not apply). `all`
  calls `listConversations` unchanged.
  - Done when: a folder returns exactly its active conversations, including archived
    and muted ones, across at least two pages.
- [ ] **9. Device sync.** Emit `folders:updated` after each write via
  `notifyUser`, inside `safeBroadcast`.
  - Done when: a second socket for the same user receives the event; other users don't.
- [ ] **10. Rate limit.** Add `@nestjs/throttler` (no rate limiting exists in
  the service today) and apply 30 writes / minute / user to the folder write
  routes, keyed on `req.user.id`, with the §5.4 bilingual 429 message.
  - Done when: the 31st write in a minute returns 429; reads are not limited.
- [ ] **11. Docs.** Swagger decorators on all routes, CHANGELOG entry, add the
  endpoints to `MOBILE_INTEGRATION.md`.

### Phase 2 — Telegram parity

- [ ] **12. Pinned conversations per folder.** No endpoint sets `pin_position` (the folder pin/unpin endpoints were removed 2026-11-10); responses and folder ordering still read it.
  Change task 8's helper for folders: with no `cursor`, return the folder's
  pinned conversations first in `pin_position` order, then the first page of unpinned
  conversations; with a `cursor`, page only through unpinned conversations
  (`conversation_id < cursor`). Folders stop using the global `is_pinned`.
  Removing a conversation from the folder also removes its pin.
  - Done when: folder pins don't change "All chats" pins and vice versa, and
    a pinned conversation never appears on a second page.
- [ ] **13. Unread badges.** Make `ConversationsService.unreadCountsByConversation`
  public (it's `private` today). In `GET /v1/folders`, call it once over
  all the user's active conversations, then sum per folder in memory (no query per
  folder). "All chats" badge = sum over non-archived conversations.
  - Done when: badge equals the sum of `unread_count` in that folder's list.
- [ ] **14. Mark folder as read.** `POST /:folder_hash/read` resolves the folder's conversations
  and calls the existing `MessagesService.markConversationRead(userId, hash)`
  for each one that has unread messages. That already writes `message_reads`
  and `message_deliveries` and broadcasts `message:read`. Return
  `{ marked: <sum of read_count> }`.
  - Done when: folder badge goes to 0 and senders get read receipts.
- [ ] **15. Add to folder from a conversation.** `GET/PUT /v1/conversations/:hash/folders`
  adds or removes the conversation's row in each of the user's folders, in
  one transaction.
  - Done when: removing a conversation from a folder where it's the only conversation returns
    FOLDER_EMPTY, and adding a 101st conversation returns FOLDER_CONVERSATIONS_LIMIT.

---

## 7. Open questions

1. Khmer messages in §5.4 need a native-speaker review.

Decided on 2026-11-07: duplicate folder names are allowed, as in Telegram.

Changed on 2026-11-10: the folder limits come from the `settings` table via
`SettingService.getFolderLimits()` — `folder_max_per_user` (default 10) and
`folder_max_conversations` (default 100). A missing or invalid value uses the
default. They apply to every OAuth client. The error messages are fixed text
(10 / 100) and don't change with the settings. The 30 writes per minute rate limit is still planned as a constant.
