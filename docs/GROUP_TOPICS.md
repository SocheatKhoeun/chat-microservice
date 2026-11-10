# Group topics — design and tasks

Topics split a group conversation into named threads, like Telegram forum
topics: "Announcements", "Work", "Off-topic". Messages outside any topic are
in **General**. Written 2026-11-10 on branch `message-encryption`.

QA and UAT: [`GROUP_TOPICS_QA_UAT_TEST_PLAN.md`](./GROUP_TOPICS_QA_UAT_TEST_PLAN.md).
Mobile reference: [`MOBILE_INTEGRATION.md`](./MOBILE_INTEGRATION.md) §3.8.

---

## 1. Decisions

| Question | Decision |
| --- | --- |
| Which conversations | Groups only. A direct conversation returns 400. |
| Who creates, renames, closes and deletes topics | The group owner and admins (same rule as editing group info). |
| Who posts | Any active member, in General or any open topic. In a **closed** topic only the owner and admins can post. |
| General | Not a row: messages with `topic_id = null`. Always exists, can't be renamed, closed or deleted. |
| Old app versions | `GET /v1/conversations/:hash` without `topic_hash` returns all visible messages, exactly as before. |
| Deleting a topic | Soft delete (`status = 0`). The topic and its messages are hidden everywhere (lists, search, unread counts, `last_message`). Nothing is removed from the database. |
| Replies | Must be in the same topic as the message replied to (General ↔ General). |
| Forwarding | A forwarded message always lands in General. |
| Limits | Topic name 1–128 characters, emoji up to 16. No limit on the number of topics. |

## 2. Data model

| Table / column | Purpose |
| --- | --- |
| `conversation_topics` | `id`, `hash` (unique), `conversation_id` (FK, cascade), `name` VARCHAR(128), `emoji` VARCHAR(16) NULL, `is_closed` (default false), `created_by` (FK users), `status` (1 active, 0 deleted), timestamps. Index `(conversation_id, status)`. |
| `messages.topic_id` | Nullable FK to `conversation_topics` (`ON DELETE SET NULL`). `null` = General. Index `(topic_id, id)`. |

Migrations: Prisma `20261110000000_add_group_topics`, Drizzle
`0007_add_group_topics`. Both are additive: one new table, one new nullable
column, indexes and foreign keys. Existing rows are not changed; every existing
message is in General. The tables use `utf8mb4_general_ci`, like the rest of
the database (a `unicode_ci` table can't hold a foreign key to `users.id`).

## 3. API

All under `/api`, `OauthJwtGuard`, scoped to the caller, Swagger tag
`Mobile - Topics`.

| Method | Path | Who | Body / query | Returns |
| --- | --- | --- | --- | --- |
| GET | `/v1/conversations/:hash/topics` | member | — | `{ general: { last_message, unread_count }, data: Topic[] }`, topics by latest activity |
| POST | `/v1/conversations/:hash/topics` | owner/admin | `{ name, emoji? }` | `201` Topic |
| PATCH | `/v1/conversations/:hash/topics/:topic_hash` | owner/admin | `{ name?, emoji?, is_closed? }` (`emoji: null` removes it) | Topic |
| DELETE | `/v1/conversations/:hash/topics/:topic_hash` | owner/admin | — | `{ message: 'Topic deleted!\|\|លុបប្រធានបទរួចរាល់!' }` |

To open a topic, use the existing message list:
`GET /v1/conversations/:hash?topic_hash=<topic_hash>` (or `general`), with the
usual `cursor` and `limit`.

Changes to existing message APIs (all optional, additive):

| Where | Change |
| --- | --- |
| `POST /v1/conversations/:hash` and WS `message:send` | `topic_hash` — post into that topic; omit (or `"general"`) for General. |
| `GET /v1/conversations/:hash` and WS `list_messages` | `topic_hash` — that topic only, or `"general"`; omit for all visible messages (unchanged). |
| WS `message:read` | `topic_hash` — mark only that topic (or `"general"`) read; omit for the whole conversation (unchanged). The ack and the `message:read` broadcast carry `topic_hash` (null when omitted). |
| Every message response | New field `topic_id` (a topic `id`, or null for General). |

Topic shape: `id`, `hash`, `name`, `emoji`, `is_closed`, `created_by`,
`created_at`, `updated_at`, `last_message`, `unread_count`. `last_message` and
`unread_count` are filled by the list; create and update return `null` / `0`.

Socket events, to every active member and the conversation room:

| Event | Payload |
| --- | --- |
| `topic:created` | `{ conversation_hash, topic }` |
| `topic:updated` | `{ conversation_hash, topic }` (rename, emoji, close/reopen) |
| `topic:deleted` | `{ conversation_hash, topic_hash }` |

`message:new` is unchanged; read its `topic_id` to place the message.

### Errors

| Status | `message` (English half) | When |
| --- | --- | --- |
| 400 | class-validator messages | Bad body (empty name, name > 128, emoji > 16, `is_closed` not a boolean) |
| 400 | `This only applies to group conversations!` (existing) | Topics on a direct conversation |
| 400 | `You can only reply to a message in the same topic!` | Reply across topics |
| 403 | `Only a group owner or admin can do this!` (existing) | A member creates, updates or deletes a topic |
| 403 | `This topic is closed!` | A member posts in a closed topic |
| 404 | `Topic not found!` | Unknown, deleted, or another group's topic |
| 404 / 403 | existing conversation errors | Not a member, unknown conversation |

New Khmer texts need a native-speaker review: `ប្រធានបទនេះត្រូវបានបិទ!`,
`រកមិនឃើញប្រធានបទ!`, `លុបប្រធានបទរួចរាល់!`,
`អ្នកអាចឆ្លើយតបតែសារក្នុងប្រធានបទដូចគ្នាប៉ុណ្ណោះ!`.

## 4. Tasks

- [x] **1. Decisions** (§1) — confirmed 2026-11-10.
- [x] **2. Schema and migrations** — Prisma model + migration, Drizzle schema + migration, applied to local `chat_db_dev`.
- [x] **3. Topics module** — list, create, update, delete; `src/modules/topics/` (controller, service, model, module); reuses `ConversationsService.assertMembership`, `assertGroupType`, `assertGroupAdmin` (now public).
- [x] **4. Messages** — `topic_hash` on send, list and mark-read (REST and WS); closed-topic and same-topic-reply rules; `topic_id` on message responses; deleted-topic messages hidden in list and search.
- [x] **5. Conversation list** — unread counts and `last_message` skip messages in deleted topics.
- [x] **6. Socket events** — `topic:created`, `topic:updated`, `topic:deleted`.
- [x] **7. Docs** — this file, the QA/UAT plan, `MOBILE_INTEGRATION.md` §3.8, CHANGELOG.
- [ ] **8. Khmer review** — native speaker checks the new messages (§3).
- [ ] **9. QA on staging** — run [the test plan](./GROUP_TOPICS_QA_UAT_TEST_PLAN.md) §4 with real tokens and two devices.
- [ ] **10. UAT sign-off** — business owner runs the UAT scenarios (§5 of the plan) and signs.

Checked on 2026-11-10 against the local database (service level, 37 checks
passed; every row created by the test was removed). Compared with commit
`a1864c7`, `GET /v1/conversations` and message lists are byte-for-byte the
same apart from the new `topic_id` field (80/80 list calls, 71/71 message
lists).

## 5. Release notes

- Run the migration before deploying the code. Adding the nullable column is
  fast on MariaDB 10.4; building the `(topic_id, id)` index on a large
  `messages` table takes time — run it at a quiet hour.
- No data backfill. Old app versions keep working; they see topic messages
  mixed into the conversation, as one list.
- Rollback: deploy the previous code; the new table and column can stay (old
  code ignores them).

## 6. Not included

Pinning or reordering topics, topic avatars/colors, per-topic mute or
notification settings, letting members create topics, moving a message
between topics, forwarding into a topic, a limit on the number of topics.
