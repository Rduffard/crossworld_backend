# Community forum integration

Mount the existing `/community` REST module and the shared Crossworld identity flow. Send the Crossworld API bearer token for authenticated operations. Public reads accept anonymous requests. Account and app permissions stay in the identity and app modules. A Community membership belongs to one `CommunitySpace`, identified by its database ID and independently configured with visibility and a join mode.

## Reading and navigation

| Request | Use |
| --- | --- |
| `GET /community/spaces` | Discover public communities and private communities visible to the caller. |
| `GET /community/spaces/:slug` | Resolve a slug to a community and inspect the caller's membership. |
| `GET /community/spaces/:spaceId/categories` | Read the ordered categories. Archived categories retain their history. |
| `GET /community/spaces/:spaceId/threads` | List threads with `page`, `limit`, `categoryId`, `search` and `sort`. Sort accepts `newest`, `oldest`, `recent` and `most_active`. |
| `GET /community/threads/:threadId` | Resolve a direct thread link after the server checks the parent community. |
| `GET /community/threads/:threadId/comments` | Read chronological replies. Supply `postId` to resolve the page containing a particular reply. |

The API returns selectable text. Forum bodies use Markdown syntax with inline mentions in the form `@{userId}`. Render supported Markdown constructs as escaped elements and limit clickable URL schemes to HTTP or HTTPS. A reply may reference another reply from the same thread using `replyToId`. Identity projections expose only public IDs, display names and avatars.

## Participation

Create topics with `POST /community/spaces/:spaceId/threads` and replies with `POST /community/threads/:threadId/comments`. Send a randomly generated `clientId` and retain it on retries. The unique receipt scope combines the author, client ID and the enclosing community or thread. A repeat returns the original persisted record with HTTP 200. An initial creation returns HTTP 201.

Use `PATCH /community/threads/:threadId` and `PATCH /community/comments/:commentId` to edit owned content. Send the last observed `updatedAt` for an optimistic concurrency check. A conflict returns HTTP 409 and the client can reload before retrying. The DELETE routes permit the author and community moderators to remove a post. Locks and archive policies are checked server-side.

Thread and reply reactions accept `like`, `celebrate` or `insightful` at `PUT|DELETE /community/{threads|comments}/:id/reactions/:kind`. The response contains per-kind counts and the caller's active reaction. Use `PUT|DELETE /community/threads/:id/subscription` to change subscription state. After opening a thread, send `POST /community/threads/:id/read`. The marker advances monotonically and is measured against the thread's activity date. Forum updates can use the authorized socket notifications described in [Community communications](community-communications.md) as signals to refresh HTTP data.

## Administration

The owner and community administrators can create categories with `POST /community/spaces/:spaceId/categories` and change names, description, position, archive status or announcement status with `PATCH /community/spaces/:spaceId/categories/:categoryId`. Announcement categories accept moderator posts. Conversation settings also support pin and lock at `PATCH /community/threads/:threadId/moderation`.

An administrator can add an existing account with `PUT /community/spaces/:spaceId/members/:userId`. An authenticated requester can use `POST /community/spaces/by-slug/:slug/request`. This endpoint returns the same accepted response for requestable and unavailable communities, preserving private discovery boundaries. The existing membership routes support review, approval, role changes, removal and bans. A moderator can apply timed restrictions to eligible members with `POST /community/spaces/:spaceId/members/:userId/restriction`. The input specifies `action` as `mute`, `suspend` or `clear`, and can include `durationMinutes`.

Report an inappropriate topic or reply at `POST /community/{threads|comments}/:id/report` with a reason. Moderators can read the queue and audit history at `/community/spaces/:spaceId/reports` and `/community/spaces/:spaceId/moderation-log`. Resolve or dismiss a report with `PATCH /community/spaces/:spaceId/reports/:reportId` and an optional note. Permission checks, target validation and audit storage all use the subject community's scope.

## Persistence and operations

The monolith retains existing space, thread, comment and membership collections. New collections hold categories, thread state, reactions, reports and audit entries. Additive indexes support stable ordered traversal, deduplication and scoped lookups. Existing threads without a category retain their IDs and appear in the all-topics view. The current single-process write limits complement request-size and pagination bounds. A future multi-instance deployment should share rate counters and socket fanout so limits hold across workers.

The startup bootstrap uses the configured Crossworld owner account to create the initial `crossworld-creative` space when absent. It adds ten forum categories and seven chat channels and records completion. It resumes an interrupted seed and preserves administrator edits on subsequent starts. An existing canonical slug without the bootstrap marker retains its current owner, visibility and content. An absent owner identity leaves startup and unrelated applications available. The application health endpoint verifies MongoDB connectivity. Check the public space and category endpoints separately when verifying initial production activation.
