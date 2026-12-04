# QueerPulse Backend

The server side of QueerPulse: it holds member data, decides who may see what, sends notifications, takes reports and produces a member's data export.

## Language

### Events

**Event read scope**:
The one rule for which events a viewer may read on a given **Event read surface**. It combines five facts: status (published, or drafts for organizers), audience (the visibility tier), takedown (a moderator hid or removed the event), blocks (the viewer and the host blocked each other) and community hiding (communities the viewer hid from browse, and spaces the viewer does not stand in). Code: `src/events/event-read-surfaces.ts` and `EventReadScopeService`.
_Avoid_: visibility filter, event gate (the gate is the audience part only)

**Event read surface**:
A named place that lists or shows events (browse, search, saved list, calendar feed, venue owner inbox, landing, ...). Each surface has one row in `EVENT_READ_SURFACES` saying which of the five facts of the **Event read scope** it applies and where (in the query, on loaded rows, or at the site). A new place that shows events gets a new row.

**Discoverable**:
The audience form used by browse, search and a visitor's view of a member profile: public and members events, network events from the viewer's connections, community events from communities the viewer belongs to, never invite-only or extended network, and spaces only for viewers who stand in them. Narrower than what the detail page admits.

**Full audience gate**:
The per-event audience decision (`EventAudienceGateService`) that, beyond **Discoverable**, also admits invited members, second-degree viewers for extended network, and organizers. Used on the detail page, the saved list and a community's member lane.

### Notifications

**Delivery**:
Whether a member can mute a **Notification kind**. A kind is either tied to a **Notification category** the member can switch off, or always delivered for a stated reason: safety, lifecycle, governance or decision. Older kinds that nobody has classified yet are always delivered with no stated reason.

**Notification kind**:
One of the fixed types of notification a member can receive, such as a new message or an event reminder. Each kind has its own delivery rule and, if it is pushed, its own push wording.
_Avoid_: notification type

**Notification category**:
A group of **Notification kinds** that a member can switch off together in their notification settings.

**Push copy catalog**:
The full set of push notification wording in English and Portuguese, with each text written once beside its **Notification kind**. Every place that shows push text reads its wording from the catalog.

**Push copy drift**:
A push text whose wording differs between the server and the installed app's background push handler, kept on purpose until someone decides which wording wins.
_Avoid_: lockstep

### Reports

**Report subject**:
A kind of thing a member can report, such as a member, a post, a venue or a studio release. Each report names one such thing.

**Report subject contract**:
The shared list of **Report subject** types and the reason codes each one offers. The frontend and the backend each check their own lists against it.

**Takedown support**:
Whether a takedown, which hides or removes content, can apply to a **Report subject**. Where it cannot, the subject carries a stated refusal reason, such as being moderated one message at a time or through its owning entity.

**Report audience**:
The people a report is routed to: the member the report is about, the staff of the business that runs the **Report subject**, and the staff of the community it belongs to.
_Avoid_: fan-out

### Moderation and persona visibility

**Moderation subject**:
One kind of content a moderator takedown can be filed against, with the `content_moderation` subject types it is filed under and the key that names it there. Persona: `subprofile`, keyed by the persona uuid as text. Listing: `business` or `listing`, keyed by slug. Member: `member`, keyed by profile slug or user id as text. Post: `post` or `reply`, keyed by uuid as text. One subject gives both the SQL fragment and the row check. Code: `ModerationSubject`, `PERSONA_MODERATION_SUBJECT` and friends in `src/content-moderation/moderation-subject.ts`.

**Takedown rule**:
Which takedown states count for a read. `withheld` counts hidden or removed (every public read that drops the subject). `removed` counts removed only (community badge counts keep hidden content). Hidden but not removed stays the tombstone rule of `ContentModerationService.excludeHidden`.

**Persona public visibility variant**:
A named rule for "this persona is shown", as an ordered list of clauses (present, published, has handle, open, open or network, unlinked, linked, not taken down, creator active). Seven variants today: `listenableState`, `listenable`, `previewable`, `teamEligible`, `signedOutPage`, `followedByViewer`, `linkedActivity`. Code: `PERSONA_PUBLIC_VISIBILITY` in `src/subprofiles/persona-public-visibility.ts`.
_Avoid_: "the persona visibility check" without naming the variant, since the variants differ on purpose

**Refusal clause**:
The first clause of a **Persona public visibility variant** that a loaded persona fails, in list order (`personaVisibilityRefusal`). It lets an ordered gate map each failure to its own answer.

### Data export

**Member data archive**:
The download of everything the platform holds about a member, produced on request under the data portability right (GDPR Art. 20).

**Export contributor**:
The part of the data export that builds one section of a **Member data archive**. Each domain owns the contributors for its own data.

**Archive key**:
The name of one top-level section of the **Member data archive**, such as `blocks` or `studioPlaylists`. Each archive key has exactly one **Export contributor**.

**Archive key order**:
The fixed order in which sections appear in the **Member data archive** that members receive. A new section adds its **Archive key** to it.

**Export exemption**:
A kind of member data that the **Member data archive** leaves out on purpose, with a one-line reason. A reason that starts with `Gap:` marks member data that still needs an **Export contributor**. A derived copy is a table that repeats data another **Archive key** already carries (for example `topic_post`, a copy of the forum threads under `posts`), so it needs no contributor of its own.

### Member photos

**Photo gate**:
The one rule that decides whether a member's face may show: the stored avatar is visible only while the member's "Show your photo" setting is on, or when the viewer is the member themself.
_Avoid_: photo check

**Shown avatar value**:
The avatar a viewer is allowed to see for a member, or none. Every form of the avatar, such as the image address, the crop and the public copy, is built from it.

**Photo viewer**:
Who is looking at a member's face: `self` when the viewer is known to be the member, `others` for everyone else and for every surface that carries no viewer identity.

### Storage and images

**Key scope**:
A family of storage keys whose two path segments are both random, so the key names no uploader (`persona`, `member-avatars`, `studio-scene`, `studio-landing`, `homepage-landing`, `public-copies`, and the three VJ prefixes). Each scope's facts (prefix, read policy, who may send one, the service rule, which sources may be copied into it, how the orphan sweep finds its references) live in one row of `KEY_SCOPES` (`src/storage/key-scopes.ts`).

**Key grant**:
An allowance a request handler declares with `@AcceptsStorageKeys(...)` on its method: `shared-upload` (re-send an image another editor uploaded, as a `/files/<key>` URL), `persona`, `studio-scene`, `studio-landing`, `vj` (send a key of that **Key scope**), `listing-framing-reference-urls`. The ownership interceptor reads grants off the handler function. The golden list is `src/storage/key-scopes.coverage.spec.ts`; adding a row is a security decision.

**Image slot**:
One field of an entity that stores an image a member sent (a post photo, a listing cover, a community avatar). What a slot does with an incoming value is its image slot policy (`IMAGE_SLOT_POLICIES`): the ownership rule, the public photo rule, the kind it copies a library photo into, and whether it **Retires** the value it replaces.

**Slot write**:
One save across one or more **Image slots** (`ImageSlots.begin`), which accepts each value, discards its copies when the save fails, and **Retires** replaced values nothing else shows once the save commits.

**Retire (an image)**:
Delete a value an **Image slot** stopped holding, after commit, only when the orphan sweep's reference check finds no other row showing it.

### Feature access

**Feature access grant**:
The row that lets one member into an invite-only area (Studio, Cinema). One row per member per feature; the row is the grant. Staff grant and revoke it from the member drawer or the **Waiting list**; each change writes one audit row in the same transaction. Staff hold no implicit grant. Code: `defineFeatureAccess` in `src/feature-access-grants/feature-access.ts`, tables `studio_access_grants`, `cinema_access_grants`.

**Access request**:
A member's ask for a **Feature access grant**. One per member per feature, filed from the area's page or at signup from the invite (`is_from_invite`); cancelled by the member, granted or dismissed by staff. A grant deletes it in the grant transaction. Code: `FeatureAccessRequestQueue`.

**Waiting list**:
The staff list of **Access requests** from active members who hold no grant, oldest first. Studio puts members who want to release music first (the priority column `wants_to_release`, counted as `artistCount`).

**Quiet dismiss**:
Staff remove an **Access request** and the member hears nothing. Cinema also writes an audit row naming the member; Studio does not.

### Refusals

**Refusal**:
A request the backend turns down on purpose (a missing record, a missing permission, a broken rule). Every refusal carries a machine `code`, an HTTP status and an English `message`; the frontend picks its copy by code, the message is for logs and API readers.

**Refusal code**:
The stable machine name of one refusal cause, for example `COMMUNITY_OWNER_OR_MOD_REQUIRED`. A frozen wire name: renaming one needs the frontend change in the same deploy.

**Refusal catalog**:
A domain's table of its refusal codes, statuses and messages (`community-refusals.ts`, `forum-refusals.ts`, `governance-refusals.ts`), built on `src/refusals/refusal-catalog.ts`. Code is thrown by name from the catalog.

**Refusal domain**:
A domain registered in `src/refusals/refusal-domains.ts`. `pnpm run refusals:emit-codes` writes one code union per domain to the frontend (`--check` reports staleness).

### Communities

**Roster tier**:
One of the three role sets every community permission check uses: `member` (any roster role), `staff` (owner, co-owner, moderator), `ownerLevel` (owner, co-owner). Defined once in `ROSTER_TIER_ROLES`.

**Community act**:
A named thing a caller does in a community (`manageAsStaff`, `contributeToBoard`, `speakForCommunity`, ...). Each act is a row of `COMMUNITY_ACTS` saying which **Roster tier** passes and which refusals it answers with.

**Community act gate**:
`enforceCommunityAct`: checks one **Community act** for one caller in a fixed order (takedown, private outsider, no role, below tier, archived, frozen) and returns the caller's role or throws the act's refusal. Reads go through the community read gate.
_Avoid_: permission check (name the act)

**Owner of record**:
The member named by `Community.ownerId`. The owner-only tier (archive, ownership offers, appointing, changing or removing a co-owner) reads it through `isCommunityOwnerOfRecord` in `community-act-gate.ts`, the one owner-only check.

**Staff write / staff read**:
A staff-tier act that changes a community (`manageAsStaff`, `speakForCommunity`, `moderateCommunity`, `governAsOwnerLevel`, freeze, unfreeze) or one that only reads its staff data (`readAsStaff`). A write answers 409 in an archived community and nobody may do it in a taken-down one; a read keeps the archived 404 and lets staff keep reading a taken-down community.

**Takedown kind**:
A **Community act**'s `takedown` field: `open` (takedown not read), `hiddenExceptStaff` (others hear 404, staff pass), `closedToAll` (others hear 404, staff hear 403 `COMMUNITY_TAKEN_DOWN`).

### Listings

**Listing read surface**:
A place that lists, shows, links or names a business listing to someone (the directory grid, a detail page, the "Run by" line, a mention). Each one is a row of `LISTING_READ_SURFACES` in `src/listings/listing-read-surfaces.ts`.

**Listing read fact**:
One of the five conditions a **Listing read surface** may hide a listing on: `live` (moderation reached live), `shown` (its owner has not paused it), `takedown` (no moderator hid or removed it), `trading` (not permanently closed), `adult` (the 18+ category).

**Placement**:
Where a surface applies a **Listing read fact**: `sql`, `find` (TypeORM find options) or `row` (on loaded rows). A fact a surface leaves unapplied is `skip` (deliberate, reason in the row's comment) or `gap` (pinned as found, waiting for a decision).

### Wire contracts and live shows

**Contract file**:
A pure backend `*.contract.ts` module (no runtime imports outside other contract files) holding a feature's wire vocabulary: lists, payload and frame shapes, refusal codes and pure helpers both sides run. Listed in `CONTRACT_EMIT`, it is copied verbatim to the frontend.

**Contract emit**:
The CLI `pnpm run contracts:emit` (`src/contract-emit/`) that copies each **Contract file** and rule file listed in `CONTRACT_EMIT` to `queerpulse/src/shared/contracts/generated/`, rewriting only imports that point at shims; `--check` reports stale or orphaned files.

**Shim** (contract emit):
A hand-written frontend module standing in for a backend import an emitted file needs but which is not itself emitted (for example `class-validator`). Trusted by name only.

**Frame map**:
A type mapping each socket frame name to its payload (server frames) or to its payload and ack success (client frames): `VjClientFrameMap`, `VjServerFrameMap`, `QuizshowClientFrameMap`, `QuizshowServerFrameMap`. A coverage type fails the build when a frame name list and its map disagree.

**Live-show rulebook**:
The pure backend rule files for VJ and Pulse Live that the frontend demo runs as they are, through the **Contract emit**: for VJ `src/vj/stage/vj-landing.ts`, `vj-quantize.ts`, `vj-restore.ts`, the readers they compose and `src/vj/vj-field-checks.ts`; for Pulse Live `quizshow-scoring.ts`, `quizshow-answer-normaliser.ts`, `quizshow-ranks.ts`. A rule change lands in the backend file and the emit carries it to the demo.

**Landing** (VJ):
Placing one accepted stage change: canonical next state, its applyAt from the cause and the tempo grid, departed screens' overrides dropped, time stamps, the noop compare, then revision and pending applyAt. `landVjStageChange` answers it as a value; the live stage service and the demo stage each apply it to their own stage record.

**Restore adoption** (VJ):
A screen's saved stage taken over by a stage still at revision 0: `vjRestoreLookups` names the library reads, a **Lookup resolver** answers them, `adoptVjRestore` builds the restored state.

**Lookup resolver** (VJ):
The adapter that answers a list of `VjCommandLookup` reads. Two exist: live over Postgres (`src/vj/vj-lookup-resolver.ts`, async) and demo over the demo library (`queerpulse/src/features/vj/demo/vjDemoLookupResolver.ts`, sync).

**Rank index** (Pulse Live):
Every entrant with its competition rank, sorted once per frame batch, with an id lookup (`rankIndexOf`, `rankOf` in `src/quizshow/quizshow-ranks.ts`).

### Realtime

**Gateway lifecycle**:
The shared module (`src/realtime-gateway/`, `GatewayLifecycle`) owning what every authenticated socket.io gateway does around its command handlers: handshake and admission, `session:reauth` with a socket ticket, the chained expiry timer, session-revoked and lockdown drops, the limiter registry with per-socket cleanup, and `serverNow` stamping. VJ and Pulse Live use all of it. Chat uses its limiter registry, idle sweep, expiry timer, expired-credential drop, disconnect release and session-revoked drop, and its own handshake and reauth admit a member by the lifecycle's rule (`admittableUserOf`: a missing row, or a banned, suspended or deactivated member, is refused). Server side of the frontend's Authenticated socket.

**Socket profile (server)**:
What a gateway tells the **Gateway lifecycle** about itself as data and small functions: its buckets, accepted credentials, its member check, the lockout order, how a refused reauth ends the socket, its connection ceiling, which sockets a lockdown drops, its log lines. Code: `GatewaySocketProfile`.

**Per-socket bucket / member bucket**:
A rate-limit bucket keyed by the socket id is cleared when that socket disconnects; one keyed by a user, player or pairing id stays until the idle sweep reclaims it, so reconnecting never refills it. Code: `LimiterSpec.keyedBy`.

### Staff workspaces

**Staff workspace**:
A staff-only area whose members can be put in charge of work (today Leads and Cultural Production). Each declares once, in `src/staff-workspaces/staff-workspaces.ts`, the account tiers and staff grants that open it; the class guard, the assignee eligibility SQL and the access-lost hooks all read that declaration.
_Avoid_: console section, queue (a queue is a list of things waiting on staff)

**Access-lost hook**:
What a **Staff workspace** does when a role change or a grant revoke ends someone's access, such as dropping their lead or task assignments. `endLostStaffWorkspaceAccess` asks each workspace whether the change ended access and runs its hook inside the caller's transaction.
