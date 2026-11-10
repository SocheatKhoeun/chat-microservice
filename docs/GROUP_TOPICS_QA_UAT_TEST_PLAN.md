# Group topics — QA and UAT test plan

Feature: topics inside group conversations ([design](./GROUP_TOPICS.md)).
Version under test: branch `message-encryption`, release after 0.0.5.

| Role | Owns |
| --- | --- |
| QA | §4 — functional, API, socket, regression and non-functional cases |
| Business owner / product | §5 — UAT scenarios and sign-off (§6) |

---

## 1. Scope

In scope: create, list, rename, change emoji, close/reopen and delete topics;
posting, listing, replying and reading inside topics and General; unread
counts per topic; socket events; behaviour for old app versions; hiding a
deleted topic's messages everywhere.

Out of scope (not built): pinning or reordering topics, per-topic mute,
members creating topics, moving messages between topics, forwarding into a
topic, topic limits.

## 2. Environment and test data

| Item | Value |
| --- | --- |
| Environment | Staging, with the Prisma migration `20261110000000_add_group_topics` applied |
| Apps | Current mobile build with topics, plus the **previous** app version (regression) |
| Users | U1 = group owner, U2 = group admin, U3 = member, U4 = not in the group |
| Groups | G1 with U1–U3; G2, a second group with U1 and U3 |
| Direct chat | D1 between U1 and U3 |
| Devices | U3 signed in on two devices (multi-device checks) |

## 3. Entry and exit criteria

Entry: migration applied on staging; build deployed; test users and groups
created; Swagger shows the `Mobile - Topics` tag.

Exit: every P0 case passes; no open P0/P1 defect; P2 defects accepted by the
product owner; UAT signed (§6).

---

## 4. QA test cases

Priority: P0 must pass to release, P1 should pass, P2 nice to have.
Status starts as "Not run".

### 4.1 Create and list topics

| ID | Scenario | Expected result | Pri | Status |
| --- | --- | --- | --- | --- |
| TP-001 | U2 (admin) creates "Announcements" 📢 in G1 | 201; topic with `hash`, `name`, `emoji`, `is_closed: false` | P0 | Not run |
| TP-002 | U1 (owner) creates a topic with a Khmer name | 201; name stored and shown correctly | P0 | Not run |
| TP-003 | U3 (member) creates a topic | 403 "Only a group owner or admin can do this!" | P0 | Not run |
| TP-004 | Create a topic in direct chat D1 | 400 "This only applies to group conversations!" | P0 | Not run |
| TP-005 | U4 (not a member) creates or lists topics in G1 | 403 / 404 conversation error; nothing created | P0 | Not run |
| TP-006 | Name empty, only spaces, or 129 characters | 400 validation; nothing created | P1 | Not run |
| TP-007 | Emoji longer than 16 characters | 400 validation | P2 | Not run |
| TP-008 | Two topics with the same name | Both created (names may repeat) | P2 | Not run |
| TP-009 | U3 lists topics in G1 | 200; `general` plus `data` with every active topic | P0 | Not run |
| TP-010 | Topic order | Topic with the newest message first; topics without messages after, newest first | P1 | Not run |
| TP-011 | List topics of direct chat D1 | 400 group-only error | P1 | Not run |

### 4.2 Posting and reading messages

| ID | Scenario | Expected result | Pri | Status |
| --- | --- | --- | --- | --- |
| TP-020 | U3 sends with `topic_hash` of an open topic (REST) | 201; message `topic_id` = the topic's `id` | P0 | Not run |
| TP-021 | Same over WebSocket `message:send` | Ack success; `topic_id` set; `message:new` to members carries `topic_id` | P0 | Not run |
| TP-022 | Send without `topic_hash`, and with `topic_hash: "general"` | Both land in General (`topic_id: null`) | P0 | Not run |
| TP-023 | `GET /v1/conversations/:hash?topic_hash=<topic>` | Only that topic's messages, newest first, cursor paging works | P0 | Not run |
| TP-024 | `?topic_hash=general` | Only messages with `topic_id: null` | P0 | Not run |
| TP-025 | No `topic_hash` | All visible messages (General and every topic), same as before the feature | P0 | Not run |
| TP-026 | `topic_hash` unknown, deleted, or from G2 | 404 "Topic not found!" (send and list) | P0 | Not run |
| TP-027 | WS `list_messages` with `topic_hash` | Same results as TP-023 / TP-024 | P1 | Not run |
| TP-028 | Reply to a message in the same topic | 201; `replied_message_id` set | P0 | Not run |
| TP-029 | Reply from a topic to a General message (or another topic) | 400 "You can only reply to a message in the same topic!" | P1 | Not run |
| TP-030 | Forward a message from a topic to another chat | Arrives in the target's General | P2 | Not run |
| TP-031 | Edit, delete, react to and pin a topic message | Same behaviour as any message; `topic_id` unchanged | P1 | Not run |

### 4.3 Close, reopen, rename, delete

| ID | Scenario | Expected result | Pri | Status |
| --- | --- | --- | --- | --- |
| TP-040 | U2 closes a topic (`is_closed: true`) | 200; `is_closed: true`; `topic:updated` sent | P0 | Not run |
| TP-041 | U3 posts in the closed topic | 403 "This topic is closed!"; nothing saved | P0 | Not run |
| TP-042 | U1 / U2 post in the closed topic | 201 (owner and admins still can) | P1 | Not run |
| TP-043 | U3 reads a closed topic | Messages still listed | P1 | Not run |
| TP-044 | U1 reopens (`is_closed: false`) | U3 can post again | P0 | Not run |
| TP-045 | U2 renames and sets `emoji: null` | New name; emoji removed; other fields kept | P1 | Not run |
| TP-046 | U3 renames, closes or deletes a topic | 403 | P0 | Not run |
| TP-047 | U2 deletes a topic | 200 "Topic deleted!"; gone from the topic list; `topic:deleted` sent | P0 | Not run |
| TP-048 | After TP-047: list without `topic_hash`, search, and the chat list | The deleted topic's messages appear nowhere; not the chat's `last_message` | P0 | Not run |
| TP-049 | After TP-047: unread counts | The deleted topic's unread messages no longer count (topic list, chat `unread_count`, `total_unread_conversations`, folder badges) | P0 | Not run |
| TP-050 | Delete the same topic again, update it, or post in it | 404 "Topic not found!" | P1 | Not run |

### 4.4 Unread and read state

| ID | Scenario | Expected result | Pri | Status |
| --- | --- | --- | --- | --- |
| TP-060 | U1 sends 2 messages in topic A and 1 in General | U3's topic list: A `unread_count` 2, General 1 | P0 | Not run |
| TP-061 | U3 sends WS `message:read` with `topic_hash` of A | Ack `read_count` 2, `topic_hash` A; A unread 0; General still 1; senders get `message:read` | P0 | Not run |
| TP-062 | `message:read` with `topic_hash: "general"` | Only General is marked read | P1 | Not run |
| TP-063 | `message:read` without `topic_hash` | Whole conversation read (unchanged behaviour); ack `topic_hash: null` | P0 | Not run |
| TP-064 | Chat list `unread_count` for G1 | Sum over General and all active topics | P1 | Not run |
| TP-065 | Topic `last_message` | The newest message in that topic | P1 | Not run |

### 4.5 Socket events and devices

| ID | Scenario | Expected result | Pri | Status |
| --- | --- | --- | --- | --- |
| TP-070 | Topic created | All active members (both of U3's devices) get `topic:created` `{ conversation_hash, topic }` | P0 | Not run |
| TP-071 | Topic renamed / closed / reopened | `topic:updated` with the new topic | P1 | Not run |
| TP-072 | Topic deleted | `topic:deleted` `{ conversation_hash, topic_hash }`; app removes it | P0 | Not run |
| TP-073 | U4 (not a member) | Receives none of these events | P0 | Not run |
| TP-074 | Member who left G1 | Receives no topic events after leaving | P1 | Not run |

### 4.6 Regression

| ID | Scenario | Expected result | Pri | Status |
| --- | --- | --- | --- | --- |
| TP-080 | Previous app version opens G1 with topics | Sees all messages in one list; can send (to General); no crash | P0 | Not run |
| TP-081 | `GET /v1/conversations` | Same response as before apart from the new `last_message.topic_id` field | P0 | Not run |
| TP-082 | Direct chats | Send, list, read unchanged; `topic_id: null` | P0 | Not run |
| TP-083 | Folders | Folder lists, detail, badges and mark-as-read still correct with topic messages | P1 | Not run |
| TP-084 | Message search across chats | Topic messages found; deleted-topic messages not found | P1 | Not run |

### 4.7 Non-functional

| ID | Scenario | Expected result | Pri | Status |
| --- | --- | --- | --- | --- |
| TP-090 | Migration on a copy of production | Completes; note the time for the `(topic_id, id)` index | P0 | Not run |
| TP-091 | Topic list with 50 topics and 10k messages | Responds in under 1 s | P2 | Not run |
| TP-092 | Requests without a token | 401 on every topic route | P0 | Not run |
| TP-093 | Khmer error messages | Reviewed by a native speaker | P1 | Not run |

---

## 5. UAT scenarios

Run by the business owner on staging with the real apps. Each scenario passes
when every "Accept when" line is true.

| ID | Scenario | Steps | Accept when |
| --- | --- | --- | --- |
| UAT-01 | Organise a team group | As admin, create "Announcements" 📢, "Work" and "Off-topic" in a team group | All three appear for every member within a few seconds, without refreshing |
| UAT-02 | Talk in a topic | As a member, open "Work", send text and a photo | They appear only in "Work"; other members see them in "Work" |
| UAT-03 | General still works | Send a message without choosing a topic | It appears in General, not in any topic |
| UAT-04 | Unread per topic | Admin posts in "Announcements"; member checks the topic list, then opens it | Unread badge on "Announcements" only; it clears after opening; the chat badge drops by the same amount |
| UAT-05 | Announcement-only topic | Admin closes "Announcements"; member tries to post; admin posts | Member is blocked with a clear message; admin's post goes through |
| UAT-06 | Rename and reopen | Admin renames "Work" to "Projects", changes the emoji, reopens "Announcements" | Everyone sees the new name and emoji; members can post in "Announcements" again |
| UAT-07 | Remove a topic | Admin deletes "Off-topic" | It disappears for everyone, with its messages; badges don't count them |
| UAT-08 | Members can't manage | A member tries to create, rename or delete a topic | The option is hidden or refused with a clear message |
| UAT-09 | Replies stay in context | Reply to a message inside "Projects" | The reply shows the quoted message, inside "Projects" |
| UAT-10 | Old app | Open the same group on the previous app version | Messages still readable in one list; nothing broken |
| UAT-11 | Khmer | Create a topic with a Khmer name and trigger the closed-topic error | Khmer name displays correctly; Khmer error text reads naturally |

---

## 6. Sign-off

| Stage | Name | Result (Pass / Fail) | Date | Notes |
| --- | --- | --- | --- | --- |
| QA (§4) | | | | |
| UAT (§5) | | | | |
| Product owner release approval | | | | |

Defects found: log with the case ID (e.g. TP-041), steps, expected vs actual,
build number and device.
