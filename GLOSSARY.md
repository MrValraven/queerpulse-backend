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
