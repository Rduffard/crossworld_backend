# Squash release validation

## Repeatable checks

- In the backend checkout, install the locked dependencies and run
  `npm test -- tests/squash/work.test.mjs`. The full backend pipeline runs
  this suite in its own MongoDB test slot.
- In the Squash checkout, install locked dependencies, install Chromium
  with `npx playwright install chromium`, and run `npm run test:browser`.
  The default sibling checkout is `../crossworld_backend`. Set
  `SQUASH_BACKEND_DIR` to use another checkout. Both suites launch a
  verified loopback MongoDB replica set with a disposable database.
- With MongoDB Database Tools on PATH, run
  `node tests/squash/restore-drill.mjs` from the backend checkout. Alternatively
  set `SQUASH_MONGO_TOOLS` to their executable directory. The drill starts two
  distinct fixture processes, dumps the source database, remaps the namespace
  during restore and compares BSON records and attachment bytes at the target.

## Completion

A standalone story, task, bug or subtask uses its stored workflow status
and is effectively complete only when its applicable prerequisites are
complete and it has no pending revalidation. An item with children uses
verified descendant work. Milestones, releases and epics use hierarchy
scope. Empty planning branches contribute zero units and are incomplete.
Sprints use their assigned items and their descendants. Each actionable
leaf counts once per scope, including when both a parent and descendant
are assigned to the same sprint. Sprint membership does not add units to
project progress. Explicit prerequisites apply through hierarchy and
sprint membership. Circles in the effective graph are rejected.

A blocked new Done transition returns 409 with prerequisite names. Reopening
a prerequisite leaves dependent historical Done records and evidence intact,
flags them through the dependency chain and removes them from verified
completion. Completing a prerequisite again leaves revalidation pending.
Revalidate writes a history event after prerequisite checks succeed. The
Work Tree and Kanban distinguish verified completion from historical Done.
Existing stored statuses and history are preserved. Older inconsistent
Done records can be surfaced by reads and flagged during subsequent normal
graph writes, without a bulk migration.

## Ticket creation

Send a UUIDv4 in `Idempotency-Key` to the work creation endpoint. The
authenticated actor, project and create endpoint scope the key. The graph
compare-and-swap persists the ticket and its operation record together.
Replays return 201 and the original ticket identity. Conflicting normalized
payloads return 409. New intentions use fresh keys. Legacy calls without
the header remain supported, with one creation per successful call.

A successful creation retains its identity for 168 hours from its stored
creation timestamp. At the boundary it becomes eligible for reuse as a
new operation. Expired records are ignored and pruned on the next graph
write. Tickets survive expiry. The browser stores an unresolved operation
with its original payload in session storage for the actor and project,
recovers it when opening New item after reload, and stops offering a safe
replay after the known window has elapsed.

## Deploy and rollback

1. Release the backend via its main-branch CI and Deploy Backend workflows.
   Match the successful run SHA to the `X-Crossworld-Revision` header on
   the public `/healthz` response and confirm HTTP 200.
2. Release the frontend via Deploy Squash on main. The workflow records
   the frontend SHA and tested backend SHA in `/release.json`.
   Match the manifest to the validated pair and verify the hosted deep link
   and authenticated read-only Work access.
3. Backend activation automatically restores the prior runtime when health
   or finalization fails. For an already finalized release, use a reviewed
   forward revert through the existing backend CI. Revert the frontend
   first if the backend must lose API support for pending creation or
   revalidation. A frontend revert must use the existing Deploy Squash
   workflow. While the backend is rolled back, legacy creation remains
   available, but retry protection requires the idempotent backend.
4. Code rollback leaves MongoDB data in place. Use the disposable drill to
   verify backup recovery mechanics. Production data recovery requires a
   separate operational decision and a verified recovery point.
