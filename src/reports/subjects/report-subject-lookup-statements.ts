/**
 * The read-only lookup statements behind every report subject, moved here from
 * `src/moderation/report-subject-resolver.service.ts` so the subject map in
 * `./report-subjects.ts` can name them. The resolver service still runs them;
 * its class doc carries the "WHY RAW SQL" note the comments below refer to.
 */

/*
 * Every statement below selects the same four aliases (`key`,
 * `author_user_id`, `excerpt`, `community_id`) so {@link
 * ReportSubjectResolverService.runLookup} can stay one generic reader, plus an
 * optional fifth (`is_author_ambiguous`) that only the one statement whose
 * subject can cover two authors bothers to name. `$1` is always the array of
 * subject ids; `= ANY(...)` keeps it a single indexed lookup regardless of page
 * size.
 *
 * The `author_user_id` column is nullable on most of these tables because
 * erasing an account sets it NULL and keeps the content (see
 * `SetNullContentAuthorFksOnUserErasure`). An erased author resolves to `null`,
 * which is the honest answer: there is no account left to notify or sanction.
 */

export const PROFILE_BY_USER_ID_SQL = `
  SELECT p.user_id::text AS key,
         p.user_id       AS author_user_id,
         NULL::text      AS excerpt,
         NULL::uuid      AS community_id
  FROM profiles p
  WHERE p.user_id = ANY($1::uuid[])
`;

export const PROFILE_BY_SLUG_SQL = `
  SELECT p.slug     AS key,
         p.user_id  AS author_user_id,
         NULL::text AS excerpt,
         NULL::uuid AS community_id
  FROM profiles p
  WHERE p.slug = ANY($1::text[])
`;

export const COMMUNITY_POST_SQL = `
  SELECT cp.id::text     AS key,
         cp.author_id    AS author_user_id,
         cp.body         AS excerpt,
         cp.community_id AS community_id
  FROM community_posts cp
  WHERE cp.id = ANY($1::uuid[])
`;

export const COMMUNITY_REPLY_SQL = `
  SELECT cpr.id::text    AS key,
         cpr.author_id   AS author_user_id,
         cpr.body        AS excerpt,
         cp.community_id AS community_id
  FROM community_post_replies cpr
  LEFT JOIN community_posts cp ON cp.id = cpr.post_id
  WHERE cpr.id = ANY($1::uuid[])
`;

// One table backs both a forum thread's opening post and every reply under it,
// so the same statement answers a `post` and a `reply` subject. Forum threads
// live outside communities, hence the constant NULL community.
export const FORUM_POST_SQL = `
  SELECT fp.id::text  AS key,
         fp.author_id AS author_user_id,
         fp.body      AS excerpt,
         NULL::uuid   AS community_id
  FROM forum_post fp
  WHERE fp.id = ANY($1::uuid[])
`;

export const MESSAGE_SQL = `
  SELECT m.id::text         AS key,
         m.sender_id        AS author_user_id,
         m.body             AS excerpt,
         NULL::uuid         AS community_id,
         m.conversation_id  AS conversation_id,
         m.sender_identity_id AS sender_identity_id
  FROM messages m
  WHERE m.id = ANY($1::uuid[])
`;

/*
 * THE THREE `review` STATEMENTS.
 *
 * A `review` report is keyed by a bare uuid and can name a row in any of
 * `listing_reviews`, `company_reviews` or `housing_reviews`. All three are read
 * and merged (see `resolveSubjectIds`).
 *
 * ONE SUBJECT COVERS THE REVIEW AND THE REPLY UNDER IT, on all three. That is
 * the taxonomy's own stated rule (`ReportSubjectType.Review`) and both newer
 * verticals were built to it: the reviewed party's single public answer lives
 * on the review row (`owner_reply_text` / `lister_reply_text`), it is not
 * separately takedown-able, and the one "Report this" control on the card sits
 * below both halves. Two things follow, and both are safety-relevant.
 *
 *  1. The excerpt SHOWS THE REPLY when there is one. A moderator reading only
 *     the review is judging half an exchange, and the half they cannot see is
 *     the half a reporter may well have meant.
 *  2. `is_author_ambiguous` is TRUE when a reply exists. `author_user_id`
 *     stays the reviewer, because the drawer has to name somebody and they
 *     opened the exchange; the flag is what stops `restrict`/`suspend`/`ban`
 *     landing on them for words the employer, the listing owner or the lister
 *     wrote. Without it, a report filed against an abusive employer reply
 *     resolves to the REVIEWER and bans the person the reply was aimed at.
 *
 * A blank or absent reply is not two authors, so the flag is false there and
 * the ordinary case (a review nobody has answered) stays fully actionable.
 */

export const LISTING_REVIEW_SQL = `
  SELECT lr.id::text    AS key,
         lr.reviewer_id AS author_user_id,
         CASE
           WHEN NULLIF(btrim(lr.owner_reply_text), '') IS NULL THEN lr.text
           ELSE concat_ws(' ', NULLIF(btrim(lr.text), ''), '/ reply:',
                          lr.owner_reply_text)
         END            AS excerpt,
         NULL::uuid     AS community_id,
         (NULLIF(btrim(lr.owner_reply_text), '') IS NOT NULL)
                        AS is_author_ambiguous
  FROM listing_reviews lr
  WHERE lr.id = ANY($1::uuid[])
`;

// `company_reviews.body` is a jsonb ARRAY of paragraphs, so the readable text
// has to be joined back together; `title` leads it, because that is the line
// the page shows first and often the whole complaint. `jsonb_typeof` guards the
// join: a row whose `body` was somehow not an array would otherwise raise and
// take out the WHOLE moderation queue page this statement is batching for.
//
// `author_id` is nullable (`ON DELETE SET NULL` on account erasure), so an
// erased reviewer resolves to `null` and the enforcement path answers
// `no_account` and sanctions nobody.
export const COMPANY_REVIEW_SQL = `
  SELECT cr.id::text  AS key,
         cr.author_id AS author_user_id,
         CASE
           WHEN NULLIF(btrim(cr.owner_reply_text), '') IS NULL
             THEN NULLIF(written.body, '')
           ELSE concat_ws(' ', NULLIF(written.body, ''), '/ reply:',
                          cr.owner_reply_text)
         END        AS excerpt,
         NULL::uuid AS community_id,
         (NULLIF(btrim(cr.owner_reply_text), '') IS NOT NULL)
                    AS is_author_ambiguous
  FROM company_reviews cr
  LEFT JOIN LATERAL (
    SELECT btrim(concat_ws(
             ' ',
             NULLIF(btrim(cr.title), ''),
             CASE
               WHEN jsonb_typeof(cr.body) = 'array' THEN (
                 SELECT string_agg(paragraph, ' ')
                 FROM jsonb_array_elements_text(cr.body) AS paragraph
               )
             END
           )) AS body
  ) written ON TRUE
  WHERE cr.id = ANY($1::uuid[])
`;

/**
 * The anti-retaliation window from `HousingReviewsService.REVEAL_WINDOW_MS`,
 * spelled as a Postgres interval.
 *
 * DUPLICATED ON PURPOSE, like every table and column name in this file: the
 * constant is `private static` on a service in `HousingReviewsModule`, and
 * importing that module to read one number is exactly the dependency edge the
 * "WHY RAW SQL" note above exists to avoid. If the product changes the window,
 * change it in both places; the two are named after each other so a grep for
 * either finds the other.
 */
const HOUSING_REVIEW_REVEAL_WINDOW = '14 days';

/**
 * A housing review, which is BLIND until it reveals.
 *
 * `author_id` IS NULLABLE and `subject_id` IS THE OTHER PARTY. Reading
 * `subject_id` when `author_id` is null would resolve an enforcement action
 * onto the person the review is ABOUT, which is the worst outcome this file
 * can produce, so an erased author resolves to `null` and the enforcement path
 * answers `no_account`. Nothing here ever falls back to `subject_id`.
 *
 * WHAT AN UNREVEALED REVIEW SHOWS, and why: the text, marked as not yet
 * revealed. Reveal is a rule BETWEEN THE TWO PARTIES (neither reads the other
 * until both have written, or the window elapses) and it exists so neither can
 * write in retaliation for what the other said. A moderator is neither party.
 * Withholding the text would hand them a report they cannot judge while its SLA
 * runs, and the drawer is staff-gated, so showing it leaks nothing to either
 * side. The marker is still worth carrying because it changes the reading: a
 * review nobody has seen yet has done no harm yet, and that belongs in the
 * severity call.
 *
 * The reveal predicate is the same one the reads use
 * (`HousingReviewsService.isRevealed`): the pair is complete, counted over
 * every review sharing the viewing, or the window has elapsed since submission.
 */
export const HOUSING_REVIEW_SQL = `
  SELECT hr.id::text  AS key,
         hr.author_id AS author_user_id,
         concat_ws(
           ' ',
           CASE WHEN revealed.is_revealed THEN NULL ELSE '(not revealed yet)' END,
           CASE
             WHEN NULLIF(btrim(hr.lister_reply_text), '') IS NULL
               THEN NULLIF(btrim(hr.text), '')
             ELSE concat_ws(' ', NULLIF(btrim(hr.text), ''), '/ reply:',
                            hr.lister_reply_text)
           END
         )          AS excerpt,
         NULL::uuid AS community_id,
         (NULLIF(btrim(hr.lister_reply_text), '') IS NOT NULL)
                    AS is_author_ambiguous
  FROM housing_reviews hr
  LEFT JOIN LATERAL (
    SELECT (
      (
        SELECT count(*) FROM housing_reviews pair
        WHERE pair.viewing_id = hr.viewing_id
      ) >= 2
      OR hr.submitted_at <= now() - interval '${HOUSING_REVIEW_REVEAL_WINDOW}'
    ) AS is_revealed
  ) revealed ON TRUE
  WHERE hr.id = ANY($1::uuid[])
`;

export const MAGAZINE_COMMENT_SQL = `
  SELECT mrc.id::text  AS key,
         mrc.author_id AS author_user_id,
         mrc.body      AS excerpt,
         NULL::uuid    AS community_id
  FROM magazine_reader_comment mrc
  WHERE mrc.id = ANY($1::uuid[])
`;

export const SUBPROFILE_BY_ID_SQL = `
  SELECT s.id::text AS key,
         s.user_id  AS author_user_id,
         COALESCE(NULLIF(s.tagline, ''), NULLIF(s.bio, ''), s.display_name)
                    AS excerpt,
         NULL::uuid AS community_id
  FROM subprofiles s
  WHERE s.id = ANY($1::uuid[])
`;

export const SUBPROFILE_BY_SLUG_SQL = `
  SELECT s.slug     AS key,
         s.user_id  AS author_user_id,
         COALESCE(NULLIF(s.tagline, ''), NULLIF(s.bio, ''), s.display_name)
                    AS excerpt,
         NULL::uuid AS community_id
  FROM subprofiles s
  WHERE s.slug = ANY($1::text[])
`;

// A gathering hosted inside a community carries that community, so a report
// about it lands on the right room's tally.
export const EVENT_SQL = `
  SELECT e.slug         AS key,
         e.host_id      AS author_user_id,
         COALESCE(NULLIF(e.title, ''), NULLIF(e.description, ''))
                        AS excerpt,
         e.community_id AS community_id
  FROM events e
  WHERE e.slug = ANY($1::text[])
`;

/**
 * ONE photograph in a gathering's album.
 *
 * WHAT A MODERATOR GETS FOR A SUBJECT MADE ENTIRELY OF IMAGE. There is no body
 * to quote, and an empty excerpt would fall through to the reporter's own words
 * (`ModerationService.buildDetail` reads `subject.excerpt ?? report.detail`),
 * which reads on the queue exactly like a photo whose caption says what the
 * reporter says. So the excerpt is deliberate instead: a marker naming the
 * subject as a photograph, THE GATHERING WHOSE ALBUM IT IS IN, and then the
 * caption, or the fact that there is none. The marker convention is the one
 * `HOUSING_REVIEW_SQL` already uses for `(not revealed yet)`.
 *
 * THE GATHERING COMES BEFORE THE CAPTION on purpose. `toExcerpt` cuts at 280
 * characters, and a long caption must never be what pushes the gathering's name
 * off the row: a moderator judging "is this photo outing someone" is judging it
 * against the event it was taken at, and a picture in a trans support group's
 * album is not the same report as the same picture in a public street party's.
 *
 * `uploader_id` IS NULLABLE (`ON DELETE SET NULL`, see
 * `AddEventPhotoAndFeaturedCommunityForeignKeys1785001300000`), so an uploader
 * who erased their account resolves to `null` and the enforcement path answers
 * `no_account`. It never falls back to the gathering's `host_id`: the host is a
 * different person from the uploader on most albums, and resolving an
 * enforcement action onto them would sanction somebody who did nothing but run
 * the event.
 *
 * The gathering's community rides along, exactly as `EVENT_SQL` does it, so a
 * photo reported out of a community's gathering lands on that community's
 * tally. `LEFT JOIN` because a photo whose gathering is somehow gone still has
 * an uploader worth naming.
 *
 * NOT AUTHOR-AMBIGUOUS, and the statement therefore does not name that column.
 * A photo row carries exactly one member's contribution: the uploader supplied
 * the image, and the caption is theirs too. Attach is organizer-only
 * (`EventPhotosService.attach`) AND the global `StorageKeyOwnershipInterceptor`
 * only lets a member send a storage key they uploaded, with
 * `EventPhotosController` deliberately absent from `shared-upload-handlers.ts`.
 * The one caption-editing path is a repeat POST of the same key, so only the
 * uploader can ever have written the caption. There is no reply, no second
 * field, and nobody else's words on the row.
 */
export const EVENT_PHOTO_SQL = `
  SELECT ep.id::text    AS key,
         ep.uploader_id AS author_user_id,
         concat_ws(
           ' ',
           CASE
             WHEN e.id IS NULL THEN '(photo, event not found)'
             ELSE concat('(photo in the album for: ',
                         COALESCE(NULLIF(btrim(e.title), ''), e.slug), ')')
           END,
           CASE
             WHEN NULLIF(btrim(ep.caption), '') IS NULL THEN 'no caption'
             ELSE concat('caption: ', btrim(ep.caption))
           END
         )              AS excerpt,
         e.community_id AS community_id
  FROM event_photos ep
  LEFT JOIN events e ON e.id = ep.event_id
  WHERE ep.id = ANY($1::uuid[])
`;

// `owner_id` is NULL for an unclaimed directory entry, which is exactly right:
// nobody wrote it, so nobody can be warned for it.
export const LISTING_SQL = `
  SELECT l.slug     AS key,
         l.owner_id AS author_user_id,
         COALESCE(NULLIF(l.blurb, ''), NULLIF(l.tagline, ''), NULLIF(l.name, ''))
                    AS excerpt,
         NULL::uuid AS community_id
  FROM listings l
  WHERE l.slug = ANY($1::text[])
`;

export const HOUSING_LISTING_SQL = `
  SELECT h.slug     AS key,
         h.owner_id AS author_user_id,
         COALESCE(NULLIF(h.title, ''), NULLIF(h.description, ''))
                    AS excerpt,
         NULL::uuid AS community_id
  FROM housing_listings h
  WHERE h.slug = ANY($1::text[])
`;

export const FLATMATE_PROFILE_SQL = `
  SELECT f.slug         AS key,
         f.owner_id     AS author_user_id,
         NULLIF(f.about, '') AS excerpt,
         NULL::uuid     AS community_id
  FROM flatmate_profiles f
  WHERE f.slug = ANY($1::text[])
`;

// The community's own row: its owner answers for it, and it IS its own
// community for attribution.
export const COMMUNITY_SQL = `
  SELECT c.slug     AS key,
         c.owner_id AS author_user_id,
         COALESCE(NULLIF(c.tagline, ''), NULLIF(c.purpose, ''), NULLIF(c.name, ''))
                    AS excerpt,
         c.id       AS community_id
  FROM communities c
  WHERE c.slug = ANY($1::text[])
`;

// PRD-356: a GROUP messaging conversation, keyed by its own uuid. The
// correlated subquery picks the seated `owner` participant (there is at most
// one at a time: group role transfer always demotes the outgoing owner in
// the same write); `COALESCE` falls back to `created_by` for a group whose
// owner has left with nobody promoted in their place. `kind = 'group'`
// excludes every DM, which this subject type never addresses.
export const CONVERSATION_SQL = `
  SELECT c.id::text  AS key,
         COALESCE(
           (SELECT cp.user_id
              FROM conversation_participants cp
             WHERE cp.conversation_id = c.id
               AND cp.role = 'owner'
               AND cp.left_at IS NULL
             LIMIT 1),
           c.created_by
         )            AS author_user_id,
         c.title      AS excerpt,
         NULL::uuid   AS community_id
  FROM conversations c
  WHERE c.id = ANY($1::uuid[])
    AND c.kind = 'group'
`;

// `desc` is a reserved word, hence the quoting.
export const JOB_SQL = `
  SELECT j.slug      AS key,
         j.poster_id AS author_user_id,
         COALESCE(NULLIF(j.title, ''), NULLIF(j."desc", ''))
                     AS excerpt,
         NULL::uuid  AS community_id
  FROM jobs j
  WHERE j.slug = ANY($1::text[])
`;

// The poster is who wrote the listing. Nullable for the same reason
// `LANDLORD_SQL`'s submitter is: an admin-created opportunity, or one whose
// poster has since been erased, still has to resolve for a moderator.
export const VOLUNTEER_OPPORTUNITY_SQL = `
  SELECT vo.slug      AS key,
         vo.poster_id AS author_user_id,
         COALESCE(NULLIF(vo.role, ''), NULLIF(vo."desc", ''), NULLIF(vo.org, ''))
                      AS excerpt,
         vo.community_id AS community_id
  FROM volunteer_opportunities vo
  WHERE vo.slug = ANY($1::text[])
`;

export const COMPANY_SQL = `
  SELECT co.slug     AS key,
         co.owner_id AS author_user_id,
         COALESCE(NULLIF(co.tagline, ''), NULLIF(co.about, ''), NULLIF(co.name_text, ''))
                     AS excerpt,
         NULL::uuid  AS community_id
  FROM companies co
  WHERE co.slug = ANY($1::text[])
`;

// A landlord entry is a community-submitted directory record; the submitter is
// who wrote it (NULL for an admin-created or an erased submitter).
export const LANDLORD_SQL = `
  SELECT la.slug                 AS key,
         la.submitted_by_user_id AS author_user_id,
         COALESCE(NULLIF(la.tagline, ''), NULLIF(la.note, ''), NULLIF(la.name, ''))
                                 AS excerpt,
         NULL::uuid              AS community_id
  FROM landlords la
  WHERE la.slug = ANY($1::text[])
`;

// A room shared inside a housing group (PRD-443). The poster answers for it:
// `posted_by_user_id` is the member who submitted the room, and it is NULL for
// an unattributed row, which resolves to nobody to warn. The room's title is
// the excerpt. A housing group is no community, hence the constant NULL.
export const GROUP_LISTING_SQL = `
  SELECT gl.id::text            AS key,
         gl.posted_by_user_id   AS author_user_id,
         NULLIF(btrim(gl.title), '') AS excerpt,
         NULL::uuid             AS community_id
  FROM group_listings gl
  WHERE gl.id = ANY($1::uuid[])
`;

/**
 * Studio v1: one release. The author is the persona's creator, the person
 * `SUBPROFILE_BY_ID_SQL` names for the persona itself, and moderators alone
 * read it. The excerpt is "<title> by <artist name>", what a moderator needs
 * to find the release in Studio.
 */
export const STUDIO_RELEASE_SQL = `
  SELECT r.id::text AS key,
         s.user_id  AS author_user_id,
         NULLIF(btrim(r.title), '') || ' by ' || s.display_name AS excerpt,
         NULL::uuid AS community_id
  FROM studio_releases r
  JOIN subprofiles s ON s.id = r.subprofile_id
  WHERE r.id = ANY($1::uuid[])
`;

/**
 * Studio v3: one persona post. The author is the persona's creator, the
 * person `STUDIO_RELEASE_SQL` names for a release, read by moderators
 * alone. The excerpt is "<persona name>: <body>", the words that were
 * reported and where they appeared.
 */
export const PERSONA_POST_SQL = `
  SELECT p.id::text AS key,
         s.user_id  AS author_user_id,
         s.display_name || ': ' || NULLIF(btrim(p.body), '') AS excerpt,
         NULL::uuid AS community_id
  FROM subprofile_posts p
  JOIN subprofiles s ON s.id = p.subprofile_id
  WHERE p.id = ANY($1::uuid[])
`;

/**
 * Studio safety and moderation: one track. The author is the persona's
 * creator, the person `STUDIO_RELEASE_SQL` names for the release, read by
 * moderators alone. The excerpt is "<track> on <release> by <artist>", what
 * a moderator needs to find the track. Any state resolves, withheld
 * included, so a report filed before a claim held the track still reads.
 */
export const STUDIO_TRACK_SQL = `
  SELECT t.id::text AS key,
         s.user_id  AS author_user_id,
         NULLIF(btrim(t.title), '') || ' on ' || r.title || ' by ' || s.display_name AS excerpt,
         NULL::uuid AS community_id
  FROM studio_tracks t
  JOIN studio_releases r ON r.id = t.release_id
  JOIN subprofiles s ON s.id = r.subprofile_id
  WHERE t.id = ANY($1::uuid[])
`;

/**
 * Pulse Live: one party answer. The author is the player's account and the
 * excerpt is "<screen name>: <text>". The row is deleted 30 days after the
 * night, and the snapshot captured at filing keeps the facts after that, so a
 * missing row answers unresolved.
 */
export const QUIZSHOW_ANSWER_SQL = `
  SELECT a.id::text AS key,
         p.user_id AS author_user_id,
         p.screen_name || ': ' || NULLIF(btrim(a.payload ->> 'text'), '') AS excerpt,
         NULL::uuid AS community_id
  FROM quizshow_answers a
  JOIN quizshow_players p ON p.id = a.player_id
  WHERE a.id = ANY($1::uuid[])
`;

/**
 * Pulse Live: one game session. The author is the game owner and the excerpt
 * is the game title. A game with no owner (account erased) stays unresolved.
 */
export const QUIZSHOW_GAME_SQL = `
  SELECT s.id::text AS key,
         q.owner_user_id AS author_user_id,
         NULLIF(btrim(q.title), '') AS excerpt,
         NULL::uuid AS community_id
  FROM quizshow_sessions s
  JOIN quizshow_quizzes q ON q.id = s.quiz_id
  WHERE s.id = ANY($1::uuid[])
    AND q.owner_user_id IS NOT NULL
`;

/**
 * Pulse Live: the owner and title captured in the report's evidence when it
 * was filed, which keeps the facts once the game is deleted. Server snapshots
 * are trusted because the create-report DTO admits only `url` and
 * `screenshot` client evidence. One row per subject, from the oldest report.
 */
export const QUIZSHOW_GAME_SNAPSHOT_SQL = `
  SELECT DISTINCT ON (r.subject_id)
         r.subject_id AS key,
         (entry ->> 'ownerUserId')::uuid AS author_user_id,
         entry ->> 'quizTitle' AS excerpt,
         NULL::uuid AS community_id
  FROM reports r
  CROSS JOIN LATERAL jsonb_array_elements(r.evidence) AS entry
  WHERE r.subject_type = 'quizshow_game'
    AND r.subject_id = ANY($1::text[])
    AND entry ->> 'type' = 'quizshow-game-snapshot'
  ORDER BY r.subject_id, r.created_at ASC
`;

/**
 * Community badges: ONE staff gift, resolved to its sender, with the note as
 * the excerpt (the gift key when the note is empty). A removed gift still
 * resolves so a moderator can read what was reported. The community id stays
 * null so the queue never routes a gift report to a community: gift reports
 * go to platform moderation only. A deleted sender leaves `sender_id` null.
 */
export const COMMUNITY_GIFT_SQL = `
  SELECT "g"."id"::text AS key, "g"."sender_id" AS author_user_id,
         COALESCE(NULLIF(btrim("g"."note"), ''), "g"."gift_key") AS excerpt, NULL::uuid AS community_id
  FROM "community_gifts" "g" WHERE "g"."id" = ANY($1::uuid[])
`;

/**
 * Cinema: ONE film, resolved to no author and the film title as the excerpt.
 * Films are staff-owned, so a sanction must never land on a staff member
 * through a film report. A taken-down or unpublished film still resolves so a
 * moderator can read what was reported.
 */
export const CINEMA_TITLE_SUBJECT_SQL = `
  SELECT t.id::text AS key,
         NULL::uuid AS author_user_id,
         NULLIF(btrim(t.title), '') AS excerpt,
         NULL::uuid AS community_id
  FROM cinema_titles t
  WHERE t.id = ANY($1::uuid[])
`;

/**
 * ONE tenant's recommendation of a landlord: stars plus text, one row per
 * member per landlord.
 *
 * The recommendation's own text IS the excerpt. It is the whole of what was
 * reported, and it is what tenants write to warn each other, so a moderator
 * reads the words themselves, with no summary of the directory entry they
 * hang under. `NULLIF(btrim(...))` so a whitespace-only row reads as nothing to
 * show, with no blank quote.
 *
 * `author_user_id` IS NULLABLE. The FK moved from `ON DELETE CASCADE` to `ON
 * DELETE SET NULL` (`SetNullLandlordRecommendationAuthorFk1797900000000`) so
 * that erasing an account stops silently deleting the warnings other tenants
 * are relying on, which leaves author-less rows behind exactly as an erased
 * housing reviewer does: they resolve to `null`, the enforcement path answers
 * `no_account`, and nothing here ever falls back to `landlord_id`, which names
 * the landlord the recommendation is ABOUT. That fallback is the same mistake
 * `HOUSING_REVIEW_SQL` refuses for `subject_id`, and it would aim a sanction at
 * the reported party.
 *
 * A landlord entry belongs to no community, hence the constant NULL.
 *
 * AUTHOR-AMBIGUOUS SINCE PRD-249, and this comment used to say the opposite.
 * The row carried `(landlord_id, author_user_id, stars, text, created_at)` and
 * nothing else, so the reported words could only ever be the one author's. It
 * now also carries `landlord_reply_text`: the named landlord's single public
 * answer, published by staff on their behalf because a landlord holds no
 * account here. That is the same shape `listing_reviews.owner_reply_text` and
 * `housing_reviews.lister_reply_text` have, and it is handled the same way, for
 * the same two safety reasons.
 *
 *  1. The excerpt SHOWS THE REPLY when there is one. The report control on the
 *     card sits under both halves, so a moderator reading only the tenant's
 *     words is judging half an exchange, and the half they cannot see may be
 *     exactly what the reporter meant.
 *  2. `is_author_ambiguous` is TRUE when a reply stands. `author_user_id` stays
 *     the recommending member, because the drawer has to name somebody and they
 *     opened the exchange; the flag is what stops `restrict`/`suspend`/`ban`
 *     landing on a TENANT for words their landlord wrote. That failure would be
 *     the worst version of it available on this platform: the reported party is
 *     the one with power over the reporter's home, and the sanction would fall
 *     on the person warning others about them.
 *
 * A blank or absent reply is not two authors, so the flag is false there and
 * the ordinary case (a recommendation nobody has answered) stays fully
 * actionable.
 */
export const LANDLORD_RECOMMENDATION_SQL = `
  SELECT lrec.id::text       AS key,
         lrec.author_user_id AS author_user_id,
         CASE
           WHEN NULLIF(btrim(lrec.landlord_reply_text), '') IS NULL
             THEN NULLIF(btrim(lrec.text), '')
           ELSE concat_ws(' ', NULLIF(btrim(lrec.text), ''), '/ reply:',
                          lrec.landlord_reply_text)
         END                 AS excerpt,
         NULL::uuid          AS community_id,
         (NULLIF(btrim(lrec.landlord_reply_text), '') IS NOT NULL)
                             AS is_author_ambiguous
  FROM landlord_recommendations lrec
  WHERE lrec.id = ANY($1::uuid[])
`;

/*
 * A business-mailbox identity (`ReportSubjectType.Identity`), joined to the
 * one owner entity its `kind` names. `author_user_id` is the owner column of
 * that entity (`listings.owner_id`, `subprofiles.user_id`,
 * `companies.owner_id`), which is NULL for an ownerless listing. `excerpt` is
 * the name the business shows its customers, the same column
 * `IdentitiesService.describeIdentities` reads for each kind. A `profile`
 * identity never resolves here (a person is reported through `member`), and
 * neither does an identity whose entity row is gone.
 */
export const IDENTITY_SQL = `
  SELECT i.id::text AS key,
         CASE i.kind
           WHEN 'listing'    THEN l.owner_id
           WHEN 'subprofile' THEN s.user_id
           WHEN 'company'    THEN co.owner_id
         END        AS author_user_id,
         CASE i.kind
           WHEN 'listing'    THEN l.name
           WHEN 'subprofile' THEN s.display_name
           WHEN 'company'    THEN co.name_text
         END        AS excerpt,
         NULL::uuid AS community_id
  FROM identities i
  LEFT JOIN listings l     ON i.kind = 'listing'    AND l.id  = i.listing_id
  LEFT JOIN subprofiles s  ON i.kind = 'subprofile' AND s.id  = i.subprofile_id
  LEFT JOIN companies co   ON i.kind = 'company'    AND co.id = i.company_id
  WHERE i.id = ANY($1::uuid[])
    AND i.kind IN ('listing', 'subprofile', 'company')
    AND (l.id IS NOT NULL OR s.id IS NOT NULL OR co.id IS NOT NULL)
`;
