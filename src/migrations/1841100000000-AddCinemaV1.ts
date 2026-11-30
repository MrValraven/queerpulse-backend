// DO NOT RUN: authored for review only; the maintainer runs migrations.
import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Cinema v1 (`QUEERPULSE-CINEMA-V1-CONTRACT-2026-11-29.md`): a per-member
 * access grant and request queue copied from Studio, a staff-programmed
 * catalogue (credits, content notes, caption tracks, collections with
 * curators, a weekly programme, open calls), member submissions with a saved
 * rights warranty, and a reversible take down on `cinema_titles`.
 *
 * `cinema_titles` gains 13 columns. Existing titles get a backfilled slug,
 * `<ascii title slug, max 71>-<first 8 hex of id>` (both ends trimmed of
 * `-` after the cut, so the slug check holds), which makes the new
 * `NOT NULL UNIQUE` column safe without a collision step. Vocabulary columns
 * are `varchar` with `CHECK` constraints (vocabulary arrays use `<@ ARRAY`),
 * so the vocabulary can grow without a two-phase enum migration. The enum
 * labels this feature needs are in `AddCinemaV1EnumValues1841100100000`.
 *
 * This migration adds no enum label, so the default migration transaction
 * stays. The new tables are empty, so their indexes build empty inside it;
 * the `cinema_titles` and `cinema_watch_progress` indexes build over the
 * existing (small, staff-made) rows.
 *
 * Indexes and the reads they back:
 * - `UQ_cinema_titles_slug` serves the film page read by slug and keeps slugs
 *   unique.
 * - `IDX_cinema_titles_visible_published` (partial on the visibility rule)
 *   serves browse sorted newest first and the hub's newest rail.
 * - `IDX_cinema_titles_visible_title_lower` (partial on the visibility rule)
 *   serves browse sorted by title.
 * - `IDX_cinema_titles_countries` and `IDX_cinema_titles_moods` (GIN) serve
 *   the browse country and mood filters and their facets.
 * - `IDX_cinema_titles_updated_at` serves the admin title list.
 * - `IDX_cinema_titles_removed_by_id` and
 *   `IDX_cinema_titles_source_submission_id` back their `ON DELETE SET NULL`
 *   keys; the second also serves the title to submission join.
 * - `IDX_cinema_watch_progress_user_updated` serves continue watching and the
 *   member data export.
 * - `UQ_cinema_access_grants_user_id` serves the access guard's lookup;
 *   `IDX_cinema_access_grants_granted_by_id` backs its `ON DELETE SET NULL`
 *   key.
 * - `UQ_cinema_access_requests_user` keeps one request per member;
 *   `IDX_cinema_access_requests_queue` serves the staff queue, oldest first.
 * - `UQ_cinema_title_credits_title_position` serves a title's credits in
 *   order; `IDX_cinema_title_credits_persona_id` serves the filmmaker page,
 *   `GET /cinema/credits/mine` and its `ON DELETE SET NULL` key;
 *   `IDX_cinema_title_credits_identity_tags` (GIN) serves the browse `madeBy`
 *   filter and facets.
 * - `UQ_cinema_content_notes_title_position` serves a title's notes in order.
 * - `UQ_cinema_caption_tracks_title_language_cc` keeps one track per title,
 *   language and closed-captions flag; `UQ_cinema_caption_tracks_mux_track_id`
 *   serves the text-track webhook lookup; `IDX_cinema_caption_tracks_pending`
 *   serves the reconciliation sweep; `IDX_cinema_caption_tracks_ready_title`
 *   serves playback captions and the browse captions filter;
 *   `IDX_cinema_caption_tracks_vtt_key` serves the media reference lookup of
 *   caption objects.
 * - `UQ_cinema_collections_slug` serves the collection page;
 *   `IDX_cinema_collections_status_position` serves the published collection
 *   list in order; `IDX_cinema_collections_cover_image_url` serves the media
 *   reference lookup; `IDX_cinema_collections_created_by_id` backs its
 *   `ON DELETE SET NULL` key.
 * - `UQ_cinema_collection_curators_collection_persona` serves a collection's
 *   curators and keeps each persona once; `IDX_cinema_collection_curators_persona_id`
 *   serves the curator page and the persona's `ON DELETE CASCADE` key.
 * - `UQ_cinema_collection_titles_collection_title` keeps a title once per
 *   collection; `IDX_cinema_collection_titles_collection_position` serves a
 *   collection's titles in order; `IDX_cinema_collection_titles_title_id`
 *   serves the collections a film appears in and its cascade key;
 *   `IDX_cinema_collection_titles_why_curator` backs its `ON DELETE SET NULL`
 *   key.
 * - `UQ_cinema_programme_picks_week_title` and
 *   `UQ_cinema_programme_picks_week_position` serve one week's picks in order;
 *   `IDX_cinema_programme_picks_title_week` serves the curated browse sort (a
 *   title's latest picked week) and its cascade key;
 *   `IDX_cinema_programme_picks_curator_week` serves the curator page picks;
 *   `IDX_cinema_programme_picks_created_by_id` backs its `ON DELETE SET NULL`
 *   key.
 * - `UQ_cinema_open_calls_slug` serves the open call page;
 *   `IDX_cinema_open_calls_status_deadline` serves the open call list;
 *   `IDX_cinema_open_calls_created_by_id` backs its `ON DELETE SET NULL` key.
 * - `IDX_cinema_submissions_submitter_created` serves "my submissions" and
 *   the member export and erasure; `IDX_cinema_submissions_status_created`
 *   serves the staff queue; `UQ_cinema_submissions_created_title_id` keeps
 *   one title per submission; `IDX_cinema_submissions_poster_key` serves the
 *   media reference lookup; the partial `open_call_id`, `persona_id` and
 *   `decided_by_id` indexes back their `ON DELETE SET NULL` keys.
 */
export class AddCinemaV1_1841100000000 implements MigrationInterface {
  name = 'AddCinemaV1_1841100000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // 1. cinema_titles columns
    await queryRunner.query(
      `ALTER TABLE "cinema_titles"
        ADD COLUMN "slug" character varying(80),
        ADD COLUMN "format" character varying(16),
        ADD COLUMN "year" integer,
        ADD COLUMN "countries" character varying(2)[] NOT NULL DEFAULT '{}',
        ADD COLUMN "spoken_languages" character varying(2)[] NOT NULL DEFAULT '{}',
        ADD COLUMN "director_statement" text,
        ADD COLUMN "moods" character varying(16)[] NOT NULL DEFAULT '{}',
        ADD COLUMN "has_photosensitivity_warning" boolean NOT NULL DEFAULT false,
        ADD COLUMN "removed_at" TIMESTAMP WITH TIME ZONE,
        ADD COLUMN "removed_reason_code" character varying(32),
        ADD COLUMN "removed_note" character varying(500),
        ADD COLUMN "removed_by_id" uuid,
        ADD COLUMN "source_submission_id" uuid`,
    );

    // 2. Backfill the slug of every existing title, then NOT NULL. The outer
    // trim runs after the 71-character cut, so a cut landing on a `-` never
    // leaves `--` before the id suffix.
    await queryRunner.query(
      `UPDATE "cinema_titles" SET "slug" =
        COALESCE(NULLIF(trim(both '-' from left(trim(both '-' from regexp_replace(lower("title"), '[^a-z0-9]+', '-', 'g')), 71)), ''), 'film')
        || '-' || left(replace("id"::text, '-', ''), 8)`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_titles" ALTER COLUMN "slug" SET NOT NULL`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_cinema_titles_slug" ON "cinema_titles" ("slug")`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_titles"
        ADD CONSTRAINT "CHK_cinema_titles_slug" CHECK ("slug" ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
        ADD CONSTRAINT "CHK_cinema_titles_format" CHECK ("format" IS NULL OR "format" IN ('narrative','documentary','experimental','animation','essay','hybrid')),
        ADD CONSTRAINT "CHK_cinema_titles_moods" CHECK ("moods" <@ ARRAY['slow','tender','political','funny','healing','joyful']::character varying(16)[] AND cardinality("moods") <= 3),
        ADD CONSTRAINT "CHK_cinema_titles_countries" CHECK (cardinality("countries") <= 10),
        ADD CONSTRAINT "CHK_cinema_titles_spoken_languages" CHECK (cardinality("spoken_languages") <= 10),
        ADD CONSTRAINT "CHK_cinema_titles_removed_reason" CHECK ("removed_reason_code" IS NULL OR "removed_reason_code" IN ('report_upheld','rights_claim','filmmaker_withdrawn','staff_decision')),
        ADD CONSTRAINT "CHK_cinema_titles_removed_pair" CHECK (("removed_at" IS NULL) = ("removed_reason_code" IS NULL)),
        ADD CONSTRAINT "FK_cinema_titles_removed_by" FOREIGN KEY ("removed_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION`,
    );

    // Browse and admin indexes
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_titles_visible_published" ON "cinema_titles" ("published_at" DESC, "id")
        WHERE "status" = 'ready' AND "published_at" IS NOT NULL AND "removed_at" IS NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_titles_visible_title_lower" ON "cinema_titles" (lower("title"), "id")
        WHERE "status" = 'ready' AND "published_at" IS NOT NULL AND "removed_at" IS NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_titles_countries" ON "cinema_titles" USING GIN ("countries")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_titles_moods" ON "cinema_titles" USING GIN ("moods")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_titles_updated_at" ON "cinema_titles" ("updated_at" DESC, "id")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_titles_removed_by_id" ON "cinema_titles" ("removed_by_id") WHERE "removed_by_id" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_watch_progress_user_updated" ON "cinema_watch_progress" ("user_id", "updated_at" DESC)`,
    );

    // 3. Access
    await queryRunner.query(
      `CREATE TABLE "cinema_access_grants" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "user_id" uuid NOT NULL,
        "granted_by_id" uuid,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_cinema_access_grants" PRIMARY KEY ("id"),
        CONSTRAINT "FK_cinema_access_grants_user" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
        CONSTRAINT "FK_cinema_access_grants_granted_by" FOREIGN KEY ("granted_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION
      )`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_cinema_access_grants_user_id" ON "cinema_access_grants" ("user_id")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_access_grants_granted_by_id" ON "cinema_access_grants" ("granted_by_id") WHERE "granted_by_id" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE TABLE "cinema_access_requests" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "user_id" uuid NOT NULL,
        "created_at" TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_cinema_access_requests" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_cinema_access_requests_user" UNIQUE ("user_id"),
        CONSTRAINT "FK_cinema_access_requests_user" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION
      )`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_access_requests_queue" ON "cinema_access_requests" ("created_at" ASC, "id" ASC)`,
    );

    // 4. Credits, notes, captions
    await queryRunner.query(
      `CREATE TABLE "cinema_title_credits" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "title_id" uuid NOT NULL,
        "role" character varying(24) NOT NULL,
        "persona_id" uuid,
        "display_name" character varying(120) NOT NULL,
        "position" integer NOT NULL,
        "identity_tags" character varying(16)[] NOT NULL DEFAULT '{}',
        "owners_notified_at" TIMESTAMP WITH TIME ZONE,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_cinema_title_credits" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_cinema_title_credits_role" CHECK ("role" IN ('director','co_director','writer','producer','cinematographer','editor','composer','cast','other')),
        CONSTRAINT "CHK_cinema_title_credits_identity_tags" CHECK ("identity_tags" <@ ARRAY['lesbian','gay','bi','trans-woman','trans-man','non-binary','queer','intersex','asexual']::character varying(16)[]),
        CONSTRAINT "CHK_cinema_title_credits_position" CHECK ("position" >= 0),
        CONSTRAINT "FK_cinema_title_credits_title" FOREIGN KEY ("title_id") REFERENCES "cinema_titles"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
        CONSTRAINT "FK_cinema_title_credits_persona" FOREIGN KEY ("persona_id") REFERENCES "subprofiles"("id") ON DELETE SET NULL ON UPDATE NO ACTION
      )`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_cinema_title_credits_title_position" ON "cinema_title_credits" ("title_id", "position")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_title_credits_persona_id" ON "cinema_title_credits" ("persona_id") WHERE "persona_id" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_title_credits_identity_tags" ON "cinema_title_credits" USING GIN ("identity_tags")`,
    );
    await queryRunner.query(
      `CREATE TABLE "cinema_content_notes" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "title_id" uuid NOT NULL,
        "topic" character varying(80) NOT NULL,
        "detail" character varying(500),
        "start_seconds" integer,
        "end_seconds" integer,
        "position" integer NOT NULL,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_cinema_content_notes" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_cinema_content_notes_seconds" CHECK (("start_seconds" IS NULL OR "start_seconds" >= 0) AND ("end_seconds" IS NULL OR "end_seconds" >= 0) AND ("start_seconds" IS NULL OR "end_seconds" IS NULL OR "end_seconds" >= "start_seconds")),
        CONSTRAINT "FK_cinema_content_notes_title" FOREIGN KEY ("title_id") REFERENCES "cinema_titles"("id") ON DELETE CASCADE ON UPDATE NO ACTION
      )`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_cinema_content_notes_title_position" ON "cinema_content_notes" ("title_id", "position")`,
    );
    await queryRunner.query(
      `CREATE TABLE "cinema_caption_tracks" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "title_id" uuid NOT NULL,
        "language" character varying(5) NOT NULL,
        "label" character varying(60) NOT NULL,
        "is_closed_captions" boolean NOT NULL,
        "vtt_key" character varying(512) NOT NULL,
        "mux_asset_id" character varying,
        "mux_track_id" character varying,
        "status" character varying(16) NOT NULL DEFAULT 'pending',
        "error_message" text,
        "attach_requested_at" TIMESTAMP WITH TIME ZONE,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_cinema_caption_tracks" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_cinema_caption_tracks_status" CHECK ("status" IN ('pending','ready','errored')),
        CONSTRAINT "CHK_cinema_caption_tracks_language" CHECK ("language" ~ '^[a-z]{2}(-[A-Z]{2})?$'),
        CONSTRAINT "FK_cinema_caption_tracks_title" FOREIGN KEY ("title_id") REFERENCES "cinema_titles"("id") ON DELETE CASCADE ON UPDATE NO ACTION
      )`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_cinema_caption_tracks_title_language_cc" ON "cinema_caption_tracks" ("title_id", "language", "is_closed_captions")`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_cinema_caption_tracks_mux_track_id" ON "cinema_caption_tracks" ("mux_track_id") WHERE "mux_track_id" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_caption_tracks_pending" ON "cinema_caption_tracks" ("attach_requested_at") WHERE "status" = 'pending'`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_caption_tracks_ready_title" ON "cinema_caption_tracks" ("title_id") WHERE "status" = 'ready'`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_caption_tracks_vtt_key" ON "cinema_caption_tracks" ("vtt_key")`,
    );

    // 5. Collections and programme
    await queryRunner.query(
      `CREATE TABLE "cinema_collections" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "slug" character varying(80) NOT NULL,
        "title" character varying(120) NOT NULL,
        "tagline" character varying(200),
        "essay" text,
        "cover_image_url" character varying,
        "status" character varying(16) NOT NULL DEFAULT 'draft',
        "is_shorts_shelf" boolean NOT NULL DEFAULT false,
        "position" integer NOT NULL,
        "published_at" TIMESTAMP WITH TIME ZONE,
        "created_by_id" uuid,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_cinema_collections" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_cinema_collections_slug" CHECK ("slug" ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
        CONSTRAINT "CHK_cinema_collections_status" CHECK ("status" IN ('draft','published')),
        CONSTRAINT "CHK_cinema_collections_published_at" CHECK ("status" <> 'published' OR "published_at" IS NOT NULL),
        CONSTRAINT "FK_cinema_collections_created_by" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION
      )`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_cinema_collections_slug" ON "cinema_collections" ("slug")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_collections_status_position" ON "cinema_collections" ("status", "position", "id")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_collections_cover_image_url" ON "cinema_collections" ("cover_image_url") WHERE "cover_image_url" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_collections_created_by_id" ON "cinema_collections" ("created_by_id") WHERE "created_by_id" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE TABLE "cinema_collection_curators" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "collection_id" uuid NOT NULL,
        "persona_id" uuid NOT NULL,
        "role" character varying(16) NOT NULL,
        "position" integer NOT NULL,
        CONSTRAINT "PK_cinema_collection_curators" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_cinema_collection_curators_collection_persona" UNIQUE ("collection_id", "persona_id"),
        CONSTRAINT "CHK_cinema_collection_curators_role" CHECK ("role" IN ('lead','co_curator')),
        CONSTRAINT "FK_cinema_collection_curators_collection" FOREIGN KEY ("collection_id") REFERENCES "cinema_collections"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
        CONSTRAINT "FK_cinema_collection_curators_persona" FOREIGN KEY ("persona_id") REFERENCES "subprofiles"("id") ON DELETE CASCADE ON UPDATE NO ACTION
      )`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_collection_curators_persona_id" ON "cinema_collection_curators" ("persona_id")`,
    );
    await queryRunner.query(
      `CREATE TABLE "cinema_collection_titles" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "collection_id" uuid NOT NULL,
        "title_id" uuid NOT NULL,
        "position" integer NOT NULL,
        "why_note" character varying(1000),
        "why_curator_persona_id" uuid,
        CONSTRAINT "PK_cinema_collection_titles" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_cinema_collection_titles_collection_title" UNIQUE ("collection_id", "title_id"),
        CONSTRAINT "FK_cinema_collection_titles_collection" FOREIGN KEY ("collection_id") REFERENCES "cinema_collections"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
        CONSTRAINT "FK_cinema_collection_titles_title" FOREIGN KEY ("title_id") REFERENCES "cinema_titles"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
        CONSTRAINT "FK_cinema_collection_titles_why_curator" FOREIGN KEY ("why_curator_persona_id") REFERENCES "subprofiles"("id") ON DELETE SET NULL ON UPDATE NO ACTION
      )`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_collection_titles_collection_position" ON "cinema_collection_titles" ("collection_id", "position")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_collection_titles_title_id" ON "cinema_collection_titles" ("title_id")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_collection_titles_why_curator" ON "cinema_collection_titles" ("why_curator_persona_id") WHERE "why_curator_persona_id" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE TABLE "cinema_programme_picks" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "week_starts_on" date NOT NULL,
        "title_id" uuid NOT NULL,
        "position" integer NOT NULL,
        "note" character varying(1000),
        "curator_persona_id" uuid,
        "created_by_id" uuid,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_cinema_programme_picks" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_cinema_programme_picks_week_title" UNIQUE ("week_starts_on", "title_id"),
        CONSTRAINT "UQ_cinema_programme_picks_week_position" UNIQUE ("week_starts_on", "position"),
        CONSTRAINT "CHK_cinema_programme_picks_monday" CHECK (EXTRACT(ISODOW FROM "week_starts_on") = 1),
        CONSTRAINT "CHK_cinema_programme_picks_position" CHECK ("position" BETWEEN 0 AND 7),
        CONSTRAINT "FK_cinema_programme_picks_title" FOREIGN KEY ("title_id") REFERENCES "cinema_titles"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
        CONSTRAINT "FK_cinema_programme_picks_curator" FOREIGN KEY ("curator_persona_id") REFERENCES "subprofiles"("id") ON DELETE SET NULL ON UPDATE NO ACTION,
        CONSTRAINT "FK_cinema_programme_picks_created_by" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION
      )`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_programme_picks_title_week" ON "cinema_programme_picks" ("title_id", "week_starts_on" DESC)`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_programme_picks_curator_week" ON "cinema_programme_picks" ("curator_persona_id", "week_starts_on" DESC) WHERE "curator_persona_id" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_programme_picks_created_by_id" ON "cinema_programme_picks" ("created_by_id") WHERE "created_by_id" IS NOT NULL`,
    );

    // 6. Open calls and submissions
    await queryRunner.query(
      `CREATE TABLE "cinema_open_calls" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "slug" character varying(80) NOT NULL,
        "title" character varying(120) NOT NULL,
        "call_type" character varying(16) NOT NULL,
        "brief" text NOT NULL,
        "details" jsonb NOT NULL DEFAULT '[]'::jsonb,
        "deadline_at" TIMESTAMP WITH TIME ZONE NOT NULL,
        "status" character varying(16) NOT NULL DEFAULT 'draft',
        "published_at" TIMESTAMP WITH TIME ZONE,
        "created_by_id" uuid,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_cinema_open_calls" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_cinema_open_calls_slug" CHECK ("slug" ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
        CONSTRAINT "CHK_cinema_open_calls_call_type" CHECK ("call_type" IN ('commission','residency','mentorship','programme')),
        CONSTRAINT "CHK_cinema_open_calls_status" CHECK ("status" IN ('draft','published')),
        CONSTRAINT "CHK_cinema_open_calls_details" CHECK (jsonb_typeof("details") = 'array' AND jsonb_array_length("details") <= 20),
        CONSTRAINT "FK_cinema_open_calls_created_by" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION
      )`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_cinema_open_calls_slug" ON "cinema_open_calls" ("slug")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_open_calls_status_deadline" ON "cinema_open_calls" ("status", "deadline_at")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_open_calls_created_by_id" ON "cinema_open_calls" ("created_by_id") WHERE "created_by_id" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE TABLE "cinema_submissions" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "submitter_user_id" uuid NOT NULL,
        "persona_id" uuid,
        "open_call_id" uuid,
        "status" character varying(16) NOT NULL DEFAULT 'received',
        "title" character varying(200) NOT NULL,
        "original_title" character varying(200),
        "director_name" character varying(120) NOT NULL,
        "year" integer,
        "runtime_minutes" integer NOT NULL,
        "country" character varying(2),
        "language" character varying(2),
        "format" character varying(16) NOT NULL,
        "synopsis" character varying(2000) NOT NULL,
        "statement" text,
        "content_notes" jsonb NOT NULL DEFAULT '[]'::jsonb,
        "caption_availability" character varying(8) NOT NULL,
        "caption_languages" character varying(5)[] NOT NULL DEFAULT '{}',
        "poster_key" character varying,
        "screener_url" character varying(2000) NOT NULL,
        "notes" character varying(2000),
        "rights_confirmed_at" TIMESTAMP WITH TIME ZONE NOT NULL,
        "terms_version" character varying(64) NOT NULL,
        "decided_by_id" uuid,
        "decided_at" TIMESTAMP WITH TIME ZONE,
        "decision_note" character varying(2000),
        "created_title_id" uuid,
        "created_at" TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_cinema_submissions" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_cinema_submissions_status" CHECK ("status" IN ('received','in_review','accepted','declined','withdrawn')),
        CONSTRAINT "CHK_cinema_submissions_format" CHECK ("format" IN ('narrative','documentary','experimental','animation','essay','hybrid')),
        CONSTRAINT "CHK_cinema_submissions_caption_availability" CHECK ("caption_availability" IN ('have','help','none')),
        CONSTRAINT "CHK_cinema_submissions_runtime" CHECK ("runtime_minutes" BETWEEN 1 AND 600),
        CONSTRAINT "CHK_cinema_submissions_screener_https" CHECK ("screener_url" LIKE 'https://%'),
        CONSTRAINT "FK_cinema_submissions_submitter" FOREIGN KEY ("submitter_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
        CONSTRAINT "FK_cinema_submissions_persona" FOREIGN KEY ("persona_id") REFERENCES "subprofiles"("id") ON DELETE SET NULL ON UPDATE NO ACTION,
        CONSTRAINT "FK_cinema_submissions_open_call" FOREIGN KEY ("open_call_id") REFERENCES "cinema_open_calls"("id") ON DELETE SET NULL ON UPDATE NO ACTION,
        CONSTRAINT "FK_cinema_submissions_decided_by" FOREIGN KEY ("decided_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION,
        CONSTRAINT "FK_cinema_submissions_created_title" FOREIGN KEY ("created_title_id") REFERENCES "cinema_titles"("id") ON DELETE SET NULL ON UPDATE NO ACTION
      )`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_submissions_submitter_created" ON "cinema_submissions" ("submitter_user_id", "created_at" DESC)`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_submissions_status_created" ON "cinema_submissions" ("status", "created_at", "id")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_submissions_open_call_id" ON "cinema_submissions" ("open_call_id") WHERE "open_call_id" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_submissions_persona_id" ON "cinema_submissions" ("persona_id") WHERE "persona_id" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_submissions_decided_by_id" ON "cinema_submissions" ("decided_by_id") WHERE "decided_by_id" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_cinema_submissions_created_title_id" ON "cinema_submissions" ("created_title_id") WHERE "created_title_id" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_submissions_poster_key" ON "cinema_submissions" ("poster_key") WHERE "poster_key" IS NOT NULL`,
    );

    // 7. The title side of the circular link
    await queryRunner.query(
      `ALTER TABLE "cinema_titles" ADD CONSTRAINT "FK_cinema_titles_source_submission" FOREIGN KEY ("source_submission_id") REFERENCES "cinema_submissions"("id") ON DELETE SET NULL ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_titles_source_submission_id" ON "cinema_titles" ("source_submission_id") WHERE "source_submission_id" IS NOT NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX "public"."IDX_cinema_titles_source_submission_id"`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_titles" DROP CONSTRAINT "FK_cinema_titles_source_submission"`,
    );

    // Dropping a table drops its indexes and constraints with it.
    await queryRunner.query(`DROP TABLE "cinema_submissions"`);
    await queryRunner.query(`DROP TABLE "cinema_open_calls"`);
    await queryRunner.query(`DROP TABLE "cinema_programme_picks"`);
    await queryRunner.query(`DROP TABLE "cinema_collection_titles"`);
    await queryRunner.query(`DROP TABLE "cinema_collection_curators"`);
    await queryRunner.query(`DROP TABLE "cinema_collections"`);
    await queryRunner.query(`DROP TABLE "cinema_caption_tracks"`);
    await queryRunner.query(`DROP TABLE "cinema_content_notes"`);
    await queryRunner.query(`DROP TABLE "cinema_title_credits"`);
    await queryRunner.query(`DROP TABLE "cinema_access_requests"`);
    await queryRunner.query(`DROP TABLE "cinema_access_grants"`);

    await queryRunner.query(
      `DROP INDEX "public"."IDX_cinema_watch_progress_user_updated"`,
    );

    await queryRunner.query(
      `DROP INDEX "public"."IDX_cinema_titles_removed_by_id"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_cinema_titles_updated_at"`,
    );
    await queryRunner.query(`DROP INDEX "public"."IDX_cinema_titles_moods"`);
    await queryRunner.query(
      `DROP INDEX "public"."IDX_cinema_titles_countries"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_cinema_titles_visible_title_lower"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_cinema_titles_visible_published"`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_titles"
        DROP CONSTRAINT "FK_cinema_titles_removed_by",
        DROP CONSTRAINT "CHK_cinema_titles_removed_pair",
        DROP CONSTRAINT "CHK_cinema_titles_removed_reason",
        DROP CONSTRAINT "CHK_cinema_titles_spoken_languages",
        DROP CONSTRAINT "CHK_cinema_titles_countries",
        DROP CONSTRAINT "CHK_cinema_titles_moods",
        DROP CONSTRAINT "CHK_cinema_titles_format",
        DROP CONSTRAINT "CHK_cinema_titles_slug"`,
    );
    await queryRunner.query(`DROP INDEX "public"."UQ_cinema_titles_slug"`);

    await queryRunner.query(
      `ALTER TABLE "cinema_titles"
        DROP COLUMN "source_submission_id",
        DROP COLUMN "removed_by_id",
        DROP COLUMN "removed_note",
        DROP COLUMN "removed_reason_code",
        DROP COLUMN "removed_at",
        DROP COLUMN "has_photosensitivity_warning",
        DROP COLUMN "moods",
        DROP COLUMN "director_statement",
        DROP COLUMN "spoken_languages",
        DROP COLUMN "countries",
        DROP COLUMN "year",
        DROP COLUMN "format",
        DROP COLUMN "slug"`,
    );
  }
}
