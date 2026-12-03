import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Report, ReportSubjectType } from '../reports/entities/report.entity';
import { markdownLitePlainText } from '../communities/markdown-lite-plain-text';
import type {
  ExcerptShape,
  SubjectLookup,
} from '../reports/subjects/report-subject-descriptor';
import { REPORT_SUBJECTS } from '../reports/subjects/report-subjects';

// The lookup statements moved to `report-subject-lookup-statements.ts`; this
// one stays importable from here because specs already read it from the
// resolver.
export { CINEMA_TITLE_SUBJECT_SQL } from '../reports/subjects/report-subject-lookup-statements';

/**
 * What a report is actually about, resolved from its `(subjectType,
 * subjectId)` pair.
 *
 * Every field is independently nullable: a `venue` report has neither an
 * author nor a community, a `message` has an author but no community, and a
 * `community` report has both a community and (usually) an owner.
 */
export interface ReportSubjectResolution {
  /** The member who authored the reported content, or `null`. */
  authorUserId: string | null;
  /** A short plain-text excerpt of the reported content, or `null`. */
  excerpt: string | null;
  /** The community the reported thing belongs to, or `null`. */
  communityId: string | null;
  /**
   * True when this subject covers content written by MORE THAN ONE member and
   * the report does not record which of them was reported, so
   * {@link authorUserId} is one of the candidates rather than the answer.
   *
   * Only the `review` subject can be true today. One row holds a member's
   * review AND the reviewed party's single public reply under it (a listing
   * owner, an employer, or a lister), and one report control sits below both
   * halves (`CompanyTabs.tsx`, `HousingReviewCard.tsx`). The taxonomy says so
   * itself: `ReportSubjectType.Review`'s own doc records that a review's reply
   * is deliberately not separately takedown-able, because a reply read without
   * the review it answers is not the same statement. That reasoning makes the
   * pair one subject, and it makes the author of the reported half unknowable.
   *
   * Read by the enforcement path, which must refuse rather than sanction a
   * coin-flip: a wrong ban costs someone their place in a community they are
   * probably relying on, and the platform never learns it was wrong. The read
   * path is free to keep showing `authorUserId` (the reviewer opened the
   * exchange), because naming who is on screen is not the same act as
   * choosing who to punish.
   */
  isAuthorAmbiguous: boolean;
  /**
   * PRD-360: the conversation a reported MESSAGE lives in. Present only for a
   * `message` subject whose row still exists; absent for every other subject.
   * `ModerationService.buildDetail` reads it to say whether the staff
   * conversation viewer can open anything.
   */
  conversationId?: string | null;
  /**
   * Business mailboxes, design section 9: the identity a reported MESSAGE was
   * sent as (`messages.sender_identity_id`). Present only for a `message`
   * subject that carries one. `authorUserId` still names the human, and
   * `ModerationService.buildDetail` shows the moderator both.
   */
  senderIdentityId?: string | null;
}

/**
 * The shape every lookup statement in
 * `../reports/subjects/report-subject-lookup-statements.ts` selects.
 *
 * `is_author_ambiguous` is the one OPTIONAL alias: only a statement whose
 * subject can genuinely cover two authors selects it, and node-postgres yields
 * `undefined` for a column a statement never named, which {@link
 * ReportSubjectResolverService.runLookup} reads as `false`. Adding a constant
 * `FALSE AS is_author_ambiguous` to the statements whose subject has exactly
 * one author would say nothing they do not already say by omission.
 */
interface RawSubjectRow {
  key: string;
  author_user_id: string | null;
  excerpt: string | null;
  community_id: string | null;
  is_author_ambiguous?: boolean | null;
  /** Selected by `MESSAGE_SQL` only (PRD-360); undefined everywhere else. */
  conversation_id?: string | null;
  /** Selected by `MESSAGE_SQL` only; undefined everywhere else. */
  sender_identity_id?: string | null;
}

const UNRESOLVED: ReportSubjectResolution = {
  authorUserId: null,
  excerpt: null,
  communityId: null,
  isAuthorAmbiguous: false,
};

// Loose enough to guard a `uuid`-typed column from a Postgres "invalid input
// syntax for type uuid" error when a non-uuid `subjectId` (a slug, the
// `unlinked:<uuid>` id the safety form files, ...) reaches a lookup keyed by
// id. Same pattern (and same reason) as `AccountEnforcementService`'s copy.
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** How long an excerpt may run before it is cut. Long enough to read a whole
 *  short post, short enough to sit on one moderation queue row. */
const EXCERPT_MAX_LENGTH = 280;

/**
 * Collapses a reported body into one line of at most {@link
 * EXCERPT_MAX_LENGTH} characters. Returns `null` for an empty or
 * whitespace-only body so callers can tell "nothing to show" apart from "an
 * empty string is what they wrote".
 */
function toExcerpt(raw: string | null): string | null {
  if (!raw) return null;
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) return null;
  return collapsed.length > EXCERPT_MAX_LENGTH
    ? `${collapsed.slice(0, EXCERPT_MAX_LENGTH).trimEnd()}...`
    : collapsed;
}

/**
 * Resolves a report's subject to the member behind it, a readable excerpt of
 * what was reported, and the community it belongs to.
 *
 * WHY THIS EXISTS: three separate surfaces used to guess. `warn` notified
 * nobody on a content report, `suspend`/`ban`/`restrict` threw a 400 on one,
 * and the queue could only name a community when the community itself was the
 * subject. All three needed the same answer, so they now ask the same object
 * for it.
 *
 * WHY RAW SQL: the subject types this covers span a dozen and more feature
 * modules. Importing those modules (or even their entities) would drag their
 * whole dependency graphs into `ModerationModule` and create real import
 * cycles: `CommunitiesModule` already imports `ContentModerationModule` which
 * `ModerationModule` also imports, and `ForumModule` imports `ModerationModule`
 * itself for `ModAuditService`. A scoped, read-only, parameterized query
 * through the shared `DataSource` reads exactly the columns needed and adds no
 * edge to the module graph at all. Every table and column named here is
 * verified against the entity that owns it; the entity remains the owner, this
 * is a reader.
 *
 * WHY BATCHED: `ModerationService.toRows` builds a whole queue page, and a
 * per-report resolution would be a query per row. {@link resolveMany} groups a
 * page by subject type and issues one query per lookup its descriptor in
 * `REPORT_SUBJECTS` lists (one for most subjects, two for
 * `post`/`reply`/`member`/`subprofile`/`quizshow_game`, three for `review`),
 * so the query count follows the page's subject types and never its length,
 * mirroring the batching `toAppealRows`/`profilesByUserIds` already use.
 */
@Injectable()
export class ReportSubjectResolverService {
  private readonly logger = new Logger(ReportSubjectResolverService.name);

  constructor(private readonly dataSource: DataSource) {}

  /** One report's subject. Never throws: an unresolvable subject reads as
   *  three nulls rather than an error, because every caller is enriching a
   *  decision rather than gating one. */
  async resolve(report: Report): Promise<ReportSubjectResolution> {
    const resolutions = await this.resolveMany([report]);
    return resolutions.get(report.id) ?? UNRESOLVED;
  }

  /**
   * A whole page of reports, keyed by `report.id`.
   *
   * Reports whose subject cannot be resolved are simply absent from the map,
   * so callers should treat absence as {@link UNRESOLVED}.
   *
   * OT-07: never rejects for a failed lookup. Each subject type's lookups are
   * one group behind their own catch: a group that fails is logged with its
   * subject type, its reports stay absent from the map (so they read as
   * {@link UNRESOLVED}), and every other subject type on the page still
   * resolves.
   */
  async resolveMany(
    reports: Report[],
  ): Promise<Map<string, ReportSubjectResolution>> {
    const byReportId = new Map<string, ReportSubjectResolution>();
    if (!reports.length) return byReportId;

    const subjectIdsByType = new Map<ReportSubjectType, Set<string>>();
    for (const report of reports) {
      const existing = subjectIdsByType.get(report.subjectType);
      if (existing) {
        existing.add(report.subjectId);
      } else {
        subjectIdsByType.set(report.subjectType, new Set([report.subjectId]));
      }
    }

    const resolvedByType = new Map<
      ReportSubjectType,
      Map<string, ReportSubjectResolution>
    >();
    await Promise.all(
      [...subjectIdsByType.entries()].map(async ([subjectType, subjectIds]) => {
        try {
          resolvedByType.set(
            subjectType,
            await this.resolveSubjectIds(subjectType, [...subjectIds]),
          );
        } catch (error) {
          this.logger.error(
            `Report subject lookup failed for subject type ${subjectType}`,
            error instanceof Error ? error.stack : String(error),
          );
        }
      }),
    );

    for (const report of reports) {
      const resolved = resolvedByType
        .get(report.subjectType)
        ?.get(report.subjectId);
      if (resolved) byReportId.set(report.id, resolved);
    }
    return byReportId;
  }

  /**
   * Every subject id of ONE type, resolved in a bounded number of queries:
   * one per lookup the subject's descriptor lists in `REPORT_SUBJECTS`
   * (`src/reports/subjects/report-subjects.ts`). That map also says why a
   * subject spans more than one table (`member`, `post`, `reply`,
   * `subprofile`, `review`, `quizshow_game`). The lookups are merged in array
   * order, so a later lookup wins an id both answer, and a subject with no
   * lookups (`venue`) answers an empty map.
   *
   * One subject's lookups run together. `quizshow_game`'s two used to run one
   * after the other; both are read-only statements merged in array order, so
   * the result is the same.
   */
  private async resolveSubjectIds(
    subjectType: ReportSubjectType,
    subjectIds: string[],
  ): Promise<Map<string, ReportSubjectResolution>> {
    const descriptor = REPORT_SUBJECTS[subjectType];
    return this.mergeSources(
      await Promise.all(
        descriptor.lookups.map((lookup) => this.runLookup(lookup, subjectIds)),
      ),
    );
  }

  /**
   * Folds several per-table lookups into one map. LATER sources win, so
   * callers list the weaker source first (a merge only ever fires when two
   * disjoint tables were both asked about the same id, which for uuid keys
   * cannot happen at all).
   */
  private mergeSources(
    sources: Map<string, ReportSubjectResolution>[],
  ): Map<string, ReportSubjectResolution> {
    const merged = new Map<string, ReportSubjectResolution>();
    for (const source of sources) {
      for (const [key, resolution] of source) merged.set(key, resolution);
    }
    return merged;
  }

  /** What each excerpt shape does to a raw excerpt before it is collapsed and
   *  cut: a community post or reply drops its markdown-lite marks, and a plain
   *  excerpt is read as stored. */
  private static readonly EXCERPT_REWRITES: Record<
    ExcerptShape,
    ((rawExcerpt: string) => string) | null
  > = {
    plain: null,
    markdown_lite: markdownLitePlainText,
  };

  /** Runs one lookup. A lookup keyed by a `uuid` column drops non-uuid
   *  subject ids before they can reach Postgres and blow up the whole query;
   *  a lookup keyed by a `varchar` slug column accepts any string. */
  private async runLookup(
    lookup: SubjectLookup,
    subjectIds: string[],
  ): Promise<Map<string, ReportSubjectResolution>> {
    const byKey = new Map<string, ReportSubjectResolution>();
    const keys =
      lookup.keyedBy === 'uuid'
        ? subjectIds.filter((subjectId) => UUID_RE.test(subjectId))
        : subjectIds;
    if (!keys.length) return byKey;

    const excerptRewrite =
      ReportSubjectResolverService.EXCERPT_REWRITES[lookup.excerptShape];
    const rows = await this.dataSource.query<RawSubjectRow[]>(
      lookup.statement,
      [keys],
    );
    for (const row of rows) {
      byKey.set(row.key, {
        authorUserId: row.author_user_id ?? null,
        excerpt: toExcerpt(
          excerptRewrite && row.excerpt
            ? excerptRewrite(row.excerpt)
            : row.excerpt,
        ),
        communityId: row.community_id ?? null,
        // Absent on every statement whose subject has exactly one author.
        // See `RawSubjectRow`.
        isAuthorAmbiguous: row.is_author_ambiguous === true,
        ...(row.conversation_id ? { conversationId: row.conversation_id } : {}),
        ...(row.sender_identity_id
          ? { senderIdentityId: row.sender_identity_id }
          : {}),
      });
    }
    return byKey;
  }
}
