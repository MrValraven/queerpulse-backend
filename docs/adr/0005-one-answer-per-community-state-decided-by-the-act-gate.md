# One answer per community state, decided by the act gate

Archived, frozen and taken-down communities answered differently depending on the path. An archived community answered 404, 403 or 409 under four codes. Only board writes, joins and space creation checked a freeze. Staff acts never checked a takedown. Callers off the roster heard different sentences from acts that mean the same thing. Every state answer now lives in one row of `COMMUNITY_ACTS` (`src/communities/community-act-gate.ts`) and nowhere else:

- **Archived:** every staff, board and forum write answers 409 `COMMUNITY_ARCHIVED`. The gate checks it after the takedown, private-outsider and role checks, so the answer never reveals a private community. Reads keep their archived behaviour.
- **Frozen:** a freeze blocks new board activity, new forum threads, replies and poll votes, with staff exempt. It also blocks join approvals, staff included, with 409 `COMMUNITY_FROZEN_NO_APPROVALS`.
- **Taken down:** checked first. Staff acts are `closedToAll`: staff hear 403 `COMMUNITY_TAKEN_DOWN` and everyone else 404. Staff reads and member writes are `hiddenExceptStaff`. Nobody speaks for a taken-down community.
- **Off roster on a staff act:** one code, `COMMUNITY_STAFF_ROLE_REQUIRED`.
- **Owner only:** read from `Community.ownerId` through `isCommunityOwnerOfRecord`.
- **Ownership hand-over** (offer, cancel, respond) stays open in archived and taken-down communities, so someone can still take responsibility for one. `archive` is refused for a taken-down community: its owner, staff and a space's parent owner hear 403 `COMMUNITY_TAKEN_DOWN`, anyone else 404.
- A removed or banned author may delete their own post or reply (the archived rule still applies). They may not read its edit history.

## Considered Options

- **Answer by path, as before, with a shared helper per state.** Each new act would have to remember to call every helper in the right order. That is how the four archived codes came about.
- **404 for every state.** It hides a private community, but staff and members of a live community would lose the reason their write failed.

## Consequences

- A new act or a new state rule is a row change with a pinned spec table. Callers hand in the community (with `archivedAt` and `frozenAt` where the row reads them) and a takedown probe, and the gate refuses to run without them.
- Retired codes: `COMMUNITY_ARCHIVED_READ_ONLY`, `COMMUNITY_ARCHIVED_NOT_EDITABLE`, `FORUM_COMMUNITY_ARCHIVED`, `COMMUNITY_OWNER_OR_MOD_REQUIRED`, `COMMUNITY_MODERATOR_REQUIRED`, `COMMUNITY_UNDER_REVIEW_NO_SPACES`. Following ADR 0003, the backend ships first and the frontend straight after.
