# Conversation Folders — QA Test Plan

**Document type:** QA test plan and execution checklist
**Feature:** Telegram-style conversation folders (hand-picked conversations)
**Target:** Web, mobile, backend API, database, and real-time synchronization
**Status:** Draft — validate Phase 2 behavior against the implementation
before release

The behavior under test is defined in
[`CONVERSATION_FOLDERS.md`](./CONVERSATION_FOLDERS.md) (the spec). Section references like
"spec §2" point there. Where this plan and the spec disagree, the spec wins
and this plan gets corrected.

**How to read error results:** the API sends no error codes. Every error is
Nest's default body `{ statusCode, message, error }` with `message` as
`'English||Khmer'`, like the rest of the service. Upper-case names in the
expected results (e.g. "400 FOLDER_NAME_INVALID") are labels for a row in
spec §5.4. A case passes when **both** the status and the exact `message`
from that row match.

---

## 1. Purpose

This plan defines the QA scope and test cases for conversation folders: folder
management, which conversations a folder shows, ordering, pagination, pins, unread
counts, add-to-folder, multi-device sync, API validation, security,
performance, and UI/UX.

Phase 2 cases are planned acceptance tests. Listing them here does not mean
those features are implemented.

## 2. Scope

### In scope

- "All chats" default folder
- Create, edit, delete and reorder custom folders
- Hand-picked conversations in a folder (direct and group)
- Folder conversation listing and cursor pagination
- Per-folder pinned conversations (Phase 2)
- Per-folder unread counts and mark-as-read (Phase 2)
- Add / remove a conversation from folders via the conversation's menu (Phase 2)
- Multi-device synchronization and version conflicts
- API validation, authorization, security, performance, UI/UX

### Out of scope

Removed from the feature (spec §1), so not tested:

- Automatic rules ("all groups", "all direct conversations", hide muted / read /
  archived) and excluded conversations
- Suggested folders
- Folder color tags and shareable folder links
- Contacts, bots and channels (no model for them)

## 3. Priority definitions

| Priority | Meaning |
| --- | --- |
| P0 | Critical. Must pass before production release. |
| P1 | High. Should pass before production release. |
| P2 | Medium. May be deferred with an explicit product decision. |

## 4. Test environment and prerequisites

Record before execution:

| Item | Value |
| --- | --- |
| Environment | TBD |
| Backend build / commit | TBD |
| Web app build | TBD |
| Mobile app build | TBD |
| Database version | TBD |
| Test account A | TBD |
| Test account B | TBD |
| Device A | TBD |
| Device B | TBD |
| QA owner | TBD |
| Execution date | TBD |

### Test data

- User A and User B, with separate authenticated sessions.
- At least two direct and two group conversations for User A.
- Conversations in muted, archived, read and unread states.
- A conversation that can be put in several folders.
- A group User A can leave and rejoin.
- Enough conversations to span at least two pages of cursor pagination.
- 101 conversations User A is a member of, for the 100-conversation limit tests.
- Ten custom folders for the folder-limit tests.
- A folder with at least six conversations for the pin-limit tests.
- Two devices or clients signed in as User A.
- A separate socket session signed in as User B.

**Conversation deletion:** there is no delete-conversation endpoint. Cases
that delete a conversation (CF-036, CF-055) delete the `conversations` row
directly in the test database.

Do not use real user data. Use isolated test accounts and conversations.

---

## 5. Test cases

### 5.1 Folder creation

| ID | Test scenario | Expected result | Priority | Result |
| --- | --- | --- | --- | --- |
| CF-001 | Create a folder with a valid name and one conversation | 201; folder returned with new `version` | P0 | Not run |
| CF-002 | Create a folder with one valid emoji | Emoji is saved and returned unchanged | P1 | Not run |
| CF-003 | Create a folder with a Khmer name | Khmer text is stored and returned unchanged | P0 | Not run |
| CF-004 | Name with exactly 12 graphemes | 201 | P1 | Not run |
| CF-005 | Name with 13 graphemes | 400 FOLDER_NAME_INVALID | P1 | Not run |
| CF-006 | Empty name | 400 FOLDER_NAME_INVALID | P0 | Not run |
| CF-007 | Whitespace-only name | 400 FOLDER_NAME_INVALID | P1 | Not run |
| CF-008 | Duplicate name | 201; duplicate names are allowed | P2 | Not run |
| CF-009 | Create with an empty `conversations` list | 400 FOLDER_EMPTY | P0 | Not run |
| CF-010 | Create the tenth custom folder | 201 | P1 | Not run |
| CF-011 | Create an eleventh custom folder | 400 FOLDER_LIMIT | P1 | Not run |
| CF-012 | Invalid emoji value (text, two emoji) | 400 FOLDER_EMOJI_INVALID | P1 | Not run |
| CF-093 | Exactly 100 conversations | 201 | P1 | Not run |
| CF-094 | 101 conversations | 400 FOLDER_CONVERSATIONS_LIMIT | P1 | Not run |
| CF-096 | Create without `version` | 400 (validation error); nothing created | P0 | Not run |
| CF-117 | Same conversation hash sent twice in `conversations` | 201; conversation stored once | P1 | Not run |

**Notes:** check grapheme counting with Khmer combining characters and emoji
sequences (e.g. 👨‍👩‍👧 counts as 1). Don't check the limit with JavaScript
`String.length`.

### 5.2 Folder editing and deletion

| ID | Test scenario | Expected result | Priority | Result |
| --- | --- | --- | --- | --- |
| CF-013 | Update folder name | New name persisted; `version` + 1 | P0 | Not run |
| CF-014 | Update folder emoji | New emoji persisted | P1 | Not run |
| CF-015 | PATCH with a new `conversations` list | Folder contains exactly the new list | P0 | Not run |
| CF-016 | Add conversations via PATCH `conversations` | Added conversations appear in the folder | P0 | Not run |
| CF-017 | Remove conversations via PATCH `conversations` | Removed conversations are no longer in the folder | P0 | Not run |
| CF-018 | Delete an existing folder | 200; folder row kept with `status = 0`, its `conversation_folder_items` rows kept; folder gone from `GET /v1/folders` | P0 | Not run |
| CF-019 | Delete a folder containing conversations | Conversations and memberships unchanged | P0 | Not run |
| CF-020 | Delete a nonexistent folder | 404 FOLDER_NOT_FOUND | P1 | Not run |
| CF-021 | Edit another user's folder | 404 FOLDER_NOT_FOUND | P0 | Not run |
| CF-022 | Delete another user's folder | 404 FOLDER_NOT_FOUND | P0 | Not run |
| CF-097 | DELETE without `?version=` | 400 (validation error); folder still `status = 1` | P0 | Not run |
| CF-123 | GET conversations, PATCH or DELETE a soft-deleted folder | 404 FOLDER_NOT_FOUND | P0 | Not run |
| CF-124 | User has 10 folders, deletes one, creates a new one | 201 (soft-deleted folders don't count toward FOLDER_LIMIT) | P1 | Not run |
| CF-125 | Reorder without the soft-deleted folder's ID | 200 (soft-deleted folders aren't part of the order) | P1 | Not run |
| CF-118 | PATCH with `conversations: []` | 400 FOLDER_EMPTY; folder unchanged | P0 | Not run |
| CF-119 | PATCH with `emoji: null` | Emoji cleared | P2 | Not run |

### 5.3 Which conversations a folder shows

| ID | Test scenario | Expected result | Priority | Result |
| --- | --- | --- | --- | --- |
| CF-033 | Put one conversation in two folders | Appears in both folders | P0 | Not run |
| CF-034 | User leaves a group that's in a folder | Hidden from every folder for that user | P0 | Not run |
| CF-035 | User rejoins that group | Appears again in the folders it's in | P1 | Not run |
| CF-036 | Delete a conversation (DB row, see §4) | Its `conversation_folder_items` rows removed by cascade | P1 | Not run |
| CF-113 | Archive a conversation that's in a folder | Still shown in the folder (folders don't use the conversation list's archive filter) | P0 | Not run |
| CF-120 | Mute a conversation that's in a folder | Still shown in the folder | P1 | Not run |

**Rule (spec §2):** a folder shows its conversations where the user's membership has
`left_at IS NULL`. Muted and archived conversations are shown.

### 5.4 "All chats" default folder

| ID | Test scenario | Expected result | Priority | Result |
| --- | --- | --- | --- | --- |
| CF-037 | `GET /v1/folders` | First folder is `{ hash: "all", position: 0, is_default: true }` | P0 | Not run |
| CF-038 | PATCH `all` (rename or any field) | 400 DEFAULT_FOLDER_READONLY | P0 | Not run |
| CF-039 | DELETE `all` | 400 DEFAULT_FOLDER_READONLY | P0 | Not run |
| CF-040 | Reorder with `all` in `folder_hashes` | 400 DEFAULT_FOLDER_READONLY; order unchanged | P0 | Not run |
| CF-041 | Create a custom folder | "All chats" still first | P0 | Not run |
| CF-042 | Delete a custom folder | "All chats" unchanged | P0 | Not run |
| CF-098 | `GET /v1/folders/all/conversations` | Same result and paging as `GET /v1/conversations` | P0 | Not run |
| CF-112 | Archive a conversation, then open "All chats" | Conversation hidden, as in `GET /v1/conversations`; still listed with `?archived=true` | P0 | Not run |

### 5.5 Folder ordering

| ID | Test scenario | Expected result | Priority | Result |
| --- | --- | --- | --- | --- |
| CF-043 | Reorder two folders | New order persisted | P0 | Not run |
| CF-044 | Reorder several folders | Exact requested order persisted | P0 | Not run |
| CF-045 | Reorder with a folder hash missing | 400 FOLDER_ORDER_INVALID | P1 | Not run |
| CF-046 | Reorder with a duplicate folder hash | 400 FOLDER_ORDER_INVALID | P1 | Not run |
| CF-047 | Reorder including another user's folder hash | 400 FOLDER_ORDER_INVALID; no data changed for either user | P0 | Not run |
| CF-048 | Delete a folder between others | Remaining active folders re-packed to positions 1..n | P1 | Not run |

### 5.6 Folder conversations and pagination

| ID | Test scenario | Expected result | Priority | Result |
| --- | --- | --- | --- | --- |
| CF-049 | Get conversations by folder hash | Exactly the folder's active conversations returned | P0 | Not run |
| CF-050 | Folder whose conversations the user has all left | 200 with an empty list | P1 | Not run |
| CF-051 | Request the first page | Correct first page and next cursor | P0 | Not run |
| CF-052 | Request the next cursor | No conversation repeated across pages | P0 | Not run |
| CF-053 | Invalid cursor (non-numeric) | 400 (validation error) | P1 | Not run |
| CF-054 | Order of a folder's list | Page 1: folder pins (pin order), then unread conversations, then the rest newest first (`conversation_id desc`); the cursor pages through the rest only. A new message does **not** move a read conversation up | P0 | Not run |
| CF-055 | Delete a conversation between pages (DB row, see §4) | Deleted conversation not returned | P1 | Not run |
| CF-056 | Remove a conversation from the folder, then list | Conversation absent from the result | P0 | Not run |

### 5.7 Pinned conversations — Phase 2

Per-folder pins: `POST /v1/folders/:folder_hash/conversations/:conversation_hash/pin` and `/unpin`.

| ID | Test scenario | Expected result | Priority | Result |
| --- | --- | --- | --- | --- |
| CF-057 | Pin a conversation that's in the folder | 201 message; returned first on the first page (no `cursor`), `is_pinned: true`, listed in `pinned_conversations` | P0 | Not run |
| CF-058 | Pin five conversations | 201 each; the newest pin is on top | P1 | Not run |
| CF-059 | Pin a sixth conversation | 400 FOLDER_PIN_INVALID; pins unchanged | P1 | Not run |
| CF-060 | Pin a conversation that isn't in the folder | 404 CONVERSATION_NOT_FOUND | P0 | Not run |
| CF-061 | Pin an already pinned conversation / unpin a not pinned one | 201, nothing changes | P1 | Not run |
| CF-062 | Unpin a pinned conversation in the middle | Removed from `pinned_conversations`; the others keep their order | P1 | Not run |
| CF-063 | Pin in folder A | Folder B's pins unchanged | P0 | Not run |
| CF-064 | Compare folder pins with "All chats" pins | `GET /v1/conversations` is unchanged by folder pins; an "All chats" pin doesn't move a conversation up in a folder | P0 | Not run |
| CF-115 | Pin the conversation with the highest id, then page through the folder | Pinned conversation appears on page 1 only, never on a later page | P0 | Not run |
| CF-121 | Remove a pinned conversation from the folder | Its pin is removed too | P1 | Not run |

### 5.8 Unread count and read status — Phase 2

| ID | Test scenario | Expected result | Priority | Result |
| --- | --- | --- | --- | --- |
| CF-065 | Folder contains unread conversations | Badge = sum of `unread_count` in that folder's list | P0 | Not run |
| CF-066 | Receive a new message | Relevant folder badges increase | P0 | Not run |
| CF-067 | Read a conversation | Relevant folder badges decrease correctly | P0 | Not run |
| CF-068 | Mark a folder as read | All unread messages in its conversations marked read | P0 | Not run |
| CF-069 | Mark a folder whose conversations are all read | 200 `{ marked: 0 }` | P1 | Not run |
| CF-070 | Same conversation in two folders | Both badges include its unread count | P0 | Not run |
| CF-071 | Mark a folder as read | Senders receive the existing `message:read` events | P1 | Not run |

### 5.9 Add to folder from a conversation — Phase 2

| ID | Test scenario | Expected result | Priority | Result |
| --- | --- | --- | --- | --- |
| CF-099 | `GET /v1/conversations/:hash/folders` | Returns ids of the folders the conversation is in | P0 | Not run |
| CF-100 | PUT adding the conversation to two folders | Conversation is in both; `version` + 1 once | P0 | Not run |
| CF-101 | PUT removing the conversation from a folder | No longer in that folder | P0 | Not run |
| CF-102 | Remove the conversation from a folder where it's the only conversation | 400 FOLDER_EMPTY; nothing changed | P0 | Not run |
| CF-103 | Hash the user isn't an active member of | 404 CONVERSATION_NOT_FOUND | P0 | Not run |
| CF-104 | PUT with another user's folder hash | 404 FOLDER_NOT_FOUND; nothing changed | P0 | Not run |
| CF-122 | Add the conversation to a folder that already has 100 conversations | 400 FOLDER_CONVERSATIONS_LIMIT; nothing changed | P1 | Not run |

### 5.10 Multi-device synchronization

| ID | Test scenario | Expected result | Priority | Result |
| --- | --- | --- | --- | --- |
| CF-072 | Create a folder on device A | Device B receives `folders:updated` and refreshes | P0 | Not run |
| CF-073 | Rename a folder on device A | Device B shows the new name | P0 | Not run |
| CF-074 | Delete a folder on device A | Device B removes the folder | P0 | Not run |
| CF-075 | Reorder folders on device A | Device B shows the same order | P0 | Not run |
| CF-076 | Device B offline during an update | After reconnecting and fetching, device B has the current state | P0 | Not run |
| CF-077 | Two devices write with the same version | One 200; the other 409 FOLDERS_VERSION_CONFLICT, body `{ statusCode, message, version, folders }` with the current state | P0 | Not run |
| CF-078 | Device retries after a 409 | Client refreshes and retries only if the action still applies | P0 | Not run |
| CF-079 | Client receives a duplicate socket event | No duplicate folders or mutations | P1 | Not run |
| CF-080 | User B's socket listens while A changes folders | User B receives no event or data | P0 | Not run |
| CF-081 | Socket reconnects | Client fetches `GET /v1/folders` and restores current state | P0 | Not run |

**Sync checks:**

- Version check, mutation and version increment happen in one transaction.
- `folders:updated` is emitted only after the transaction commits.
- A client ignores an event whose version isn't newer than its own.
- A 409 body contains the current `version` and folders.
- New messages, reads, mutes, archives and leaving a conversation do **not** change
  `version`.

### 5.11 API validation

Check every endpoint for status codes, response shape, authentication, user
scoping, DTO validation, persistence and socket events.

| Method | Endpoint | Main checks | Phase |
| --- | --- | --- | --- |
| GET | `/v1/folders` | Returns `version` and folders; "All chats" first | 1 |
| POST | `/v1/folders` | `name`, `emoji`, `conversations` and `version` validated | 1 |
| PATCH | `/v1/folders/:folder_hash` | Only the caller's folder changes; `conversations` replaces the list | 1 |
| DELETE | `/v1/folders/:folder_hash?version=N` | Soft delete (`status = 0`); `version` required | 1 |
| PATCH | `/v1/folders/order` | Exact folder hash set; `all` rejected | 1 |
| GET | `/v1/folders/:folder_hash/conversations` | Ownership and cursor pagination; `all` works | 1 |
| POST | `/v1/folders/:folder_hash/read` | Marks unread messages read | 2 |
| GET | `/v1/conversations/:hash/folders` | Returns the folder ids the conversation is in | 2 |
| PUT | `/v1/conversations/:hash/folders` | Updates the conversation's folders; FOLDER_EMPTY and FOLDER_CONVERSATIONS_LIMIT rules | 2 |

For each endpoint check:

- Correct HTTP status and response shape.
- Required fields (400); unknown fields are stripped and ignored.
- JWT authentication and user scoping.
- Database state after success and after failure (transaction rolled back).
- Socket events where applicable.
- Swagger and `MOBILE_INTEGRATION.md` entries.

**Expected error responses:** labels only; the exact `'English||Khmer'`
message for each is in spec §5.4. Check status + message.

| Label | Status | Test condition |
| --- | --- | --- |
| VALIDATION | 400 | Missing or wrong-type field |
| FOLDER_NAME_INVALID | 400 | Empty or over-limit name |
| FOLDER_EMOJI_INVALID | 400 | Invalid emoji |
| FOLDER_EMPTY | 400 | No conversations in the folder |
| FOLDER_CONVERSATIONS_LIMIT | 400 | More than 100 conversations |
| FOLDER_LIMIT | 400 | Creating folder number 11 |
| FOLDER_ORDER_INVALID | 400 | Invalid reorder list |
| FOLDER_PIN_INVALID | 400 | Pinning a 6th conversation in a folder |
| DEFAULT_FOLDER_READONLY | 400 | Write targets "All chats" |
| UNAUTHORIZED | 401 | Missing, invalid or expired JWT |
| FOLDER_NOT_FOUND | 404 | Folder missing, soft-deleted, or another user's |
| CONVERSATION_NOT_FOUND | 404 | User isn't an active member (existing "Conversation not found!" message) |
| FOLDERS_VERSION_CONFLICT | 409 | Stale `version`; body also has `version` and `folders` |

### 5.12 Security

**Release gate:** all P0 security cases must pass before production.

| ID | Security test | Expected result | Priority | Result |
| --- | --- | --- | --- | --- |
| SEC-001 | Request without JWT | 401 | P0 | Not run |
| SEC-002 | Request with invalid JWT | 401 | P0 | Not run |
| SEC-003 | Request with expired JWT | 401 | P0 | Not run |
| SEC-004 | Read another user's folder | 404; no data disclosed | P0 | Not run |
| SEC-005 | Modify another user's folder | 404; no data changed | P0 | Not run |
| SEC-006 | Delete another user's folder | 404; no data changed | P0 | Not run |
| SEC-007 | Put a conversation the user isn't a member of in a folder | 404 CONVERSATION_NOT_FOUND | P0 | Not run |
| SEC-008 | SQL-like input in folder name (`'); DROP TABLE--`) | Stored as plain text or rejected by the name rule; no injection | P0 | Not run |
| SEC-009 | Unexpected DTO field (e.g. `user_id`) | Field is stripped and ignored; request otherwise succeeds; the folder belongs to the caller | P1 | Not run |
| SEC-010 | Send an old or future `version` | 409 FOLDERS_VERSION_CONFLICT | P1 | Not run |
| SEC-013 | Use another user's folder hash, or a numeric folder `id` in place of a hash | 404; no data leaked; no response contains a numeric folder `id` | P0 | Not run |
| SEC-015 | Oversized `conversations` array (1,000 items) | 400 FOLDER_CONVERSATIONS_LIMIT | P1 | Not run |

Also check:

- Every folder route uses `OauthJwtGuard`.
- Every query is scoped to the authenticated user.
- Conversation membership is checked server-side.
- Errors don't expose stack traces, SQL, tokens or private identifiers.

### 5.13 Performance and stability

| ID | Test scenario | Expected result | Priority | Result |
| --- | --- | --- | --- | --- |
| PERF-001 | Load ten folders with badges | One unread-count query total, not one per folder | P1 | Not run |
| PERF-002 | List a folder with 100 conversations | Correct results within the agreed latency target | P1 | Not run |
| PERF-003 | PATCH a folder's `conversations` with 100 conversations | Saved within the agreed latency target | P1 | Not run |
| PERF-004 | Several folders with overlapping conversations | Correct results; no duplicate rows per folder | P1 | Not run |
| PERF-005 | Large conversation history | Cursor pagination stays stable | P1 | Not run |
| PERF-006 | Concurrent folder updates | No lost updates or inconsistent `version` | P0 | Not run |
| PERF-007 | Many concurrent socket connections | Sync stays stable | P1 | Not run |
| PERF-008 | Database temporarily unavailable | Clean error; no partial mutation | P0 | Not run |
| PERF-009 | Socket layer unavailable | HTTP still works; clients can refetch | P1 | Not run |
| PERF-010 | Repeated folder reads and writes | No connection or memory leaks | P1 | Not run |

Before running these, set measurable targets for latency, throughput, error
rate and concurrent users from the expected production load. An unmeasured
response is not a pass.

### 5.14 UI/UX

| ID | Test scenario | Expected result | Priority | Result |
| --- | --- | --- | --- | --- |
| UI-001 | Open a folder tab | Correct conversations shown | P0 | Not run |
| UI-002 | Switch between folder tabs | No stale content | P1 | Not run |
| UI-003 | Create a folder in the UI | Folder appears after a successful save | P0 | Not run |
| UI-004 | Edit a folder in the UI | Updated values shown | P0 | Not run |
| UI-005 | Delete a folder in the UI | Folder disappears after successful deletion | P0 | Not run |
| UI-006 | Drag to reorder folders | Order saved and synced | P1 | Not run |
| UI-007 | Unread badge | Correct count shown | P0 | Not run |
| UI-008 | Folder emoji | Correct emoji rendered | P1 | Not run |
| UI-009 | 12-grapheme folder names | No clipping or overflow beyond the design | P1 | Not run |
| UI-010 | Khmer folder names | Khmer renders correctly | P0 | Not run |
| UI-011 | Folder whose conversations were all left | Empty state shown | P1 | Not run |
| UI-012 | Slow network | Loading state shown | P1 | Not run |
| UI-013 | Network failure | Error and retry available | P1 | Not run |
| UI-014 | Mobile and desktop clients | Folder state and behavior consistent | P0 | Not run |

---

## 6. QA execution summary

| Metric | Count |
| --- | --- |
| Functional and integration cases (CF-001 – CF-125) | 94 |
| Security cases | 13 |
| Performance cases | 10 |
| UI/UX cases | 14 |
| **Total numbered cases** | **131** |

IDs above CF-091 were added after the first draft and sit in the sections
they belong to, so existing IDs didn't change. The API validation checklist
in 5.11 isn't counted in the 131.

**Retired IDs** (their features were removed from scope, so the cases were
deleted; the IDs are not reused):

- Automatic rules and excluded conversations: CF-023 – CF-032, CF-092, CF-095, CF-114
- Suggested folders: CF-105 – CF-108
- Folder colors: CF-109 – CF-111
- Folder links: CF-082 – CF-091, CF-116, SEC-011, SEC-012

### 6.1 Result definitions

| Status | Meaning |
| --- | --- |
| Not run | Not executed yet |
| Pass | Actual result matches the expected result |
| Fail | Actual result doesn't match the expected result |
| Blocked | Can't run because of an environment or dependency issue |
| N/A | Approved as not applicable |

### 6.2 Defect report template

```text
Bug ID:
Related Test Case ID:
Title:
Environment:
Build / Commit:
Module:
Severity:
Priority:
Preconditions:
Steps to Reproduce:
Expected Result:
Actual Result:
API Request:
API Response:
Screenshots / Logs:
Reproducibility:
Reported By:
Assigned To:
Status:
```

### 6.3 Defect severity

| Severity | Description |
| --- | --- |
| Critical | Data exposure, cross-user access, data corruption, or major outage |
| High | Core feature unusable or important behavior wrong |
| Medium | Partial failure with a workaround |
| Low | Cosmetic issue or minor usability problem |

---

## 7. Production release acceptance criteria

Don't approve a production release until:

1. All P0 cases pass.
2. Phase 1 and Phase 2 cases pass, if the release is advertised as full
   Telegram-style folders.
3. No cross-user folder or conversation access is possible.
4. Multi-device sync and stale-version handling work reliably.
5. Folder unread counts and pin ordering are correct.
6. Migrations apply on an empty database and on a copy of the current one.
7. No unresolved critical or high-severity security defects remain.
8. API, integration and UI tests pass.
9. Monitoring and error logging are in place for production support.

### 7.1 Sign-off

| Role | Name | Status | Date |
| --- | --- | --- | --- |
| QA Engineer | TBD | Pending | TBD |
| Backend Developer | TBD | Pending | TBD |
| Frontend / Mobile Developer | TBD | Pending | TBD |
| Tech Lead | TBD | Pending | TBD |
| Product Owner | TBD | Pending | TBD |

**Release decision:** pending QA execution and sign-off.

---

## 8. Spec questions to resolve before sign-off

These are the open questions in spec §7. Record a decision for each, then
update the affected expected results:

1. Native-speaker review of the Khmer messages in spec §5.4 (every case
   that checks an error message).

Already settled: limits are 10 folders and 100 conversations (from the
`settings` table) and 5 pins per folder; there is no rate limit; duplicate folder names are allowed (CF-008);
folders are hand-picked only (no automatic rules, excluded
conversations or suggested folders), and contacts, bots and channels aren't
supported.

Don't pass a case on assumed behavior the spec hasn't decided. Record the
decision and update the expected result first.
