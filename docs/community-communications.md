# Community communications interfaces

Crossworld Community runs as a module in the existing Express, Mongoose and Socket.IO backend. It uses the existing Crossworld API bearer token. Each restricted resource is associated with a CommunitySpace. Supplies such as client IDs, profile names and room names never authorize a request.

## Chat

All paths below are relative to `/community`. An active membership grants chat reading. A signed-in user can also use chat in a public community with open participation. Existing scoped bans and suspensions remove access. Mutes prevent sending, editing, reacting and publishing typing status. Community owners and administrators can manage their own channels.

| Operation | Interface |
| --- | --- |
| List or find channels | `GET /spaces/:spaceId/channels?q=…`. Administrators can use `manage=true` to include archived channels. |
| Create or configure a channel | `POST /spaces/:spaceId/channels` or `PATCH /spaces/:spaceId/channels/:channelId`. Fields include `name`, `description`, `position` and `archived`. |
| Read or search chat history | `GET /spaces/:spaceId/channels/:channelId/messages` with at most one of `before` and `after`, optional `q` and `limit`. Items are chronological. Use `nextCursor` with the same traversal direction. |
| Send a message | `POST …/messages` with `body`, a stable client-generated `clientId`, optional same-channel `replyTo` and up to ten scoped member IDs in `mentions`. A retry with the same payload returns the existing message. |
| Read, edit or delete one message | `GET/PATCH/DELETE …/messages/:messageId`. An edit accepts `body` and the displayed `revision` or `updatedAt` to reject stale changes. Removing a message leaves its position in history. |
| React or report | `PUT/DELETE …/messages/:messageId/reactions/:reaction` or `POST …/messages/:messageId/report` with `reason`. Chat reaction names are `like`, `heart` and `spark`. |
| Save the read position | `PUT /spaces/:spaceId/channels/:channelId/read` with `messageId`. Concurrent writes keep the furthest read message. |
| Retrieve presence | `GET /spaces/:spaceId/channels/:channelId/presence` returns the currently visible connected user IDs. |

Message bodies are plain source text. Consumers choose their own safely escaped rendering and visual treatment. Reply previews and reactions are returned as presentation-independent data. A community-scoped block removes the other user's chat messages, presence and new notification activity from the viewer's surfaces.

### Socket.IO

Connect to namespace `/community` on the Crossworld API host, using the existing bearer token in `auth.token`. Join and leave channels using `community:joinChannel` and `community:leaveChannel` with `{spaceId, channelId}`. Joining yields `{ok:true}` or a generic failure. Legacy Space and Thread subscriptions still use their existing event names and now check the resource's current access rules.

Consume `community:messageChanged` as an invalidation signal. Its payload identifies the exact community, channel, message and action. Read the authorized resource over HTTP, merging by message ID. Fetch recent history again on reconnect and issue cursor catch-up when needed. React to `community:accessChanged` by closing the affected view and to `community:sessionExpired` by obtaining a fresh Crossworld session before connecting again.

Send `community:typing` with `{spaceId, channelId, typing}`. The server enforces typing frequency and publishes expiration times in `community:typingChanged`. Presence events are scoped to the channel. Session, membership, scope and blocking checks also run before event delivery. Rooms and updates use one in-memory Socket.IO process. Chat history and read positions remain in MongoDB across restarts.

## Profiles and notifications

Use `GET /spaces/:spaceId/profiles/:userId` for public-facing identity and scoped activity. `PATCH /spaces/:spaceId/profile` updates the signed-in user's community bio. Names and avatar URLs are sourced through the existing Crossworld account profile. Consumers can use `GET /spaces/:spaceId/profile-directory?q=…` for member selection and `PUT/DELETE /spaces/:spaceId/blocks/:userId` for scoped blocking. Public DTOs contain no account email or private application data.

Use `GET /notifications` for the authorized inbox and its unread total. Page with `before` and optionally filter by `unread=true`. Use `PATCH /notifications/:id/read`, `DELETE /notifications/:id` and `POST /notifications/read-all` for individual read, dismissal and all applicable unread items. `GET/PATCH /notification-preferences` manages boolean preferences for replies, mentions, subscriptions, moderation and announcements. A signed-in socket can use the payload-free `community:notificationChanged` event to refresh the authorized inbox. Clients should resolve destination IDs through the same scoped APIs they use normally.

The notification service deduplicates writes by recipient, community and event target. Chat saves durable notification work on the message and retries bounded batches within the existing backend process. An application restart may briefly interrupt live presence or delay a notification while storage recovers. Chat history remains durable. Deployment adds MongoDB collections and indexes to the existing database and reuses the current Socket.IO listener. No third-party messaging or notification service is required.
