import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
  isoOrNull,
} from '../account/data-export-contributor';
import { Report, ReportSubjectType } from './entities/report.entity';

/** The evidence types the reporter attached. Every other entry is a server
 * snapshot of the reported thing (`report-evidence.ts`), which holds somebody
 * else's content. */
const REPORTER_EVIDENCE_TYPES: ReadonlySet<string> = new Set([
  'url',
  'screenshot',
]);

/** The evidence entries the reporter attached themselves. */
function reporterEvidenceOf(evidence: unknown[] | null): unknown[] {
  return (evidence ?? []).filter(
    (entry) =>
      typeof entry === 'object' &&
      entry !== null &&
      REPORTER_EVIDENCE_TYPES.has(String((entry as { type?: unknown }).type)),
  );
}

/**
 * `reports` -> `reportsFiled`: the reports the member filed, with what they
 * reported, the reason they picked, their own words, the evidence they
 * attached, whether they filed anonymously, and where each report stands.
 *
 * The moderation side stays out: severity, SLA, assignee, the resolving
 * moderator, the action taken and the resolution note are the moderators'
 * working record about somebody else. So do the server snapshots in
 * `evidence`, which copy the reported person's content. `resolvedAt` travels
 * as the date the member's report was closed.
 */
@ExportContributor({ covers: [Report] })
export class ReportsFiledExportContributor implements DataExportContribution {
  readonly category = 'reports';
  readonly archiveKey = 'reportsFiled';

  constructor(
    @InjectRepository(Report)
    private readonly reports: Repository<Report>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const rows = await this.reports.find({
      where: { reporterId: userId },
      order: { createdAt: 'ASC' },
    });
    const matchedChatMemberIds = await this.matchedChatMemberIds(userId, rows);
    return rows.map((report) => ({
      id: report.id,
      subjectType: report.subjectType,
      // PRD-423: a member the reporter shares a matched Go together chat
      // with is someone they may only know by first name (a report filed by
      // member key, or from the group sheet), so the archive names no user
      // id for them.
      ...(report.subjectType === ReportSubjectType.Member &&
      matchedChatMemberIds.has(report.subjectId)
        ? { isMatchedChatReport: true as const }
        : { subjectId: report.subjectId }),
      reasonCode: report.reasonCode,
      detail: report.detail,
      evidence: reporterEvidenceOf(report.evidence),
      anonymous: report.anonymous,
      status: report.status,
      createdAt: report.createdAt.toISOString(),
      resolvedAt: isoOrNull(report.resolvedAt),
    }));
  }

  /** PRD-423: which of the member subjects of `rows` hold a seat in a
   *  matched Go together chat the reporter holds one in too. One query, and
   *  none when the archive reports no member. */
  private async matchedChatMemberIds(
    userId: string,
    rows: Report[],
  ): Promise<Set<string>> {
    const memberSubjectIds = [
      ...new Set(
        rows
          .filter((report) => report.subjectType === ReportSubjectType.Member)
          .map((report) => report.subjectId),
      ),
    ];
    if (!memberSubjectIds.length) return new Set();
    const shared: Array<{ userId: string }> = await this.reports.manager.query(
      `SELECT DISTINCT "other_seat"."user_id"::text AS "userId"
         FROM "conversation_participants" "own_seat"
         JOIN "conversation_participants" "other_seat"
           ON "other_seat"."conversation_id" = "own_seat"."conversation_id"
         JOIN "conversations" "matched_chat"
           ON "matched_chat"."id" = "own_seat"."conversation_id"
        WHERE "own_seat"."user_id" = $1
          AND "other_seat"."user_id"::text = ANY($2)
          AND ("matched_chat"."is_go_together_chat"
            OR "matched_chat"."event_match_group_id" IS NOT NULL)`,
      [userId, memberSubjectIds],
    );
    return new Set(shared.map((row) => row.userId));
  }
}
