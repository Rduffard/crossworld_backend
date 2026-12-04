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

## Verification policy

Owners configure Verification in Project settings. Verification and acceptance
are independent dimensions. Solo / Autonomous selects self-verification and
automatic acceptance. Collaborative selects self-verification and explicit owner
acceptance. Strict Independent QA selects distinct review and explicit owner
acceptance. Owners can choose independent QA with automatic acceptance directly.

Existing projects without a saved policy retain their current Work and defect
behavior. Saving a policy activates the structured Work review workflow. No
data migration rewrites completed tickets, evidence, or previous defect retests.
Every saved policy has a version and a project history entry with the owner,
timestamp, and previous and new configurations. Work in Review needs verification
under the current policy version. This preserves earlier records for audit.

Send functional findings to POST /projects/:projectId/work/:id/verification
with the current item version, a UUIDv4 operationId, testedRevision, evidence,
functionalResult, and one result and evidence entry per current criterion in
order. Supply automatedEvidence separately when applicable. A functional failure
or any failed criterion leaves the item in Review. Retry an ambiguous submission
with the same operation ID and payload. For explicit acceptance the project
owner sends the current item version to POST /projects/:projectId/work/:id/acceptance.
Automatic acceptance runs in the verification transaction and completes eligible
dependent reviews in dependency order. An unresolved linked QA defect blocks
acceptance. A defect retest can clear that blocker, and Work still requires its
own valid functional verification. Reopening a linked defect or prerequisite
invalidates active completion while preserving the historical activity entries.

The configured review and acceptance path uses MongoDB transactions with the
project membership document, the Work graph and any linked defect involved in
acceptance. Use a MongoDB replica set for these transitions.

## Engineering and QA workflow templates

Save a template in Project settings and apply it to an open story, task or bug.
Squash creates two independent assignments and copies the feature's criteria
to QA. The feature retains its identity, history, prerequisites and criteria.
Its release counts the feature as one unit, and the feature shows its own
assignment progress. Updating a template affects subsequent applications.
The same template applied again returns the existing feature and assignments.

Worker API paths are relative to /squash/projects/:projectId/work:

- PUT /templates/:key saves owner-controlled engineering and qa assignments.
  Each contains title, description (optional), assigneeId, and priority.
- POST /:id/template accepts template and the feature version.
- GET /eligible returns the caller's eligible assignments by priority and
  ticket number. Squash checks prerequisites, workflow status, project roles,
  the current QA policy and live claims. The feature's Engineering assignment
  unlocks QA only after delivery.
- POST /:id/claim accepts a caller-generated UUIDv4 claimId and returns the
  updated item version. A claim lasts 15 minutes. Reuse the same ID after an
  ambiguous response. After expiration, issue a fresh claim. Concurrent claims
  with another ID conflict while the first is active.
- POST /:id/delivery accepts claimId, version, testedRevision and evidence.
  Engineering submits its implementation and developer test evidence here.
  Completion unlocks QA and records delivery history.
- POST /:id/verification additionally accepts claimId for a workflow QA
  assignment. Use the revision delivered by Engineering. On failure include
  defect with title and reproduction. Squash saves the failure, creates or
  updates its defect, assigns a correction to Engineering and adds the
  correction prerequisite to QA in one transaction. A missing Engineering
  assignee leaves a visible unassigned correction for the project owner to
  route. A delivered correction unlocks QA retesting. A passing retest records
  the findings and resolves the linked defect. Project policy determines
  automatic or explicit acceptance of the QA assignment.
- Standalone ready work remains claimable and continues through its own
  configured verification workflow.

Engineering delivery and QA verification are recorded separately. A distinct
authorized reviewer is required under independent QA. Same-account QA uses
the self-verification method. Feature and release completion is recalculated
from assignments and prerequisites. Bug quality changes for workflow-managed
defects are made through the linked assignments.

## Archived work and projects

Project owners can archive and restore projects from Project Settings. A project
keeps its tickets, membership and evidence while archived, and authorized members
can read it. Public projections and mutation actions are unavailable until restore.
Permanent deletion requires an archived, private, empty project with no work,
associations, evidence, policy or member history and exact name confirmation.

A ticket's stable link includes its project and ticket UUID. Only an owner can
archive or restore a ticket. Archive is reversible and keeps comments, evidence,
identity and history. An archived ticket is excluded from active rollups and
remains accessible by link or the Show archived filter. Resolve child, inbound
prerequisite, sprint membership and QA links first. Workflow assignments are
managed together through their feature and project. Permanent deletion applies
to archived, unused draft tickets with no evidence, meaningful activity or
prerequisites. Deletion removes ticket content and reserves the old ID and number
so links cannot resolve to another ticket.

Cloning copies type, title, description, priority, labels, estimate and acceptance
criteria text to a fresh Backlog item. Uncheck every criterion. Keep the parent
only when the clone is a subtask, because subtasks require a parent. Assignment,
dates, sprint, prerequisites, QA links, workflow metadata, comments, attachments
and verification history stay associated with their original ticket.

## Invitations and defect evidence

An owner can create an email-bound invitation for an existing or future Crossworld
account. The token is only returned at issuance, is stored as a hash, and expires
after seven days. The link keeps the token in the browser fragment and presents an
explicit acceptance action after login or signup. Acceptance checks the recipient
email and applies the chosen project role once. Replaying an accepted or revoked
invitation cannot reinstate membership. Cancelling leaves an audit record. Project
membership and contents stay private before acceptance.

Defect comment evidence supports HTTPS links without embedded credentials.
Existing references are preserved. Project owners can upload a local copy from
the defect Evidence tab or POST a multipart file to
/squash/comments/:commentId/evidence/:index. Squash stores the original reference
and migration metadata, and serves the protected copy only after fresh authorization
for the recorded project, defect and comment. A protected copy replaces the legacy
link in the active projection. An already distributed external link remains under
the external host's access controls. Migration uploads file bytes directly and
does not request the legacy URL from the backend.

## Public demonstration

Owners can publish up to 30 active Work items as a snapshot after deliberately
making a project public. Confirm the selected titles and work metadata in Public
demo settings. The public response contains the project name, summary and the
snapshot's ticket number, title, type, status, priority and selected parent
number. Assignments, criteria, private descriptions, repositories, attachments,
comments and unselected work are excluded. Work edits do not update an already
published snapshot. Republish to update it. Returning a project to private
clears its demo snapshot and removes it from discovery.

Kanban columns share a height based on the available board viewport. Each ticket
area scrolls independently while its heading and count remain visible. Mobile
uses horizontal column navigation with the existing column selector. Dragging
near the top or bottom scrolls only the current column. Opening a ticket keeps
the board and its scroll positions mounted.
