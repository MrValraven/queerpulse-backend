import { Repository } from 'typeorm';
import {
  Report,
  ReportSeverity,
  ReportStatus,
  ReportSubjectType,
} from './entities/report.entity';
import { ReportsFiledExportContributor } from './reports-export-contributors';

/** A repository stub exposing only the given finder methods. */
function repositoryWith<Entity extends object>(
  methods: Partial<Record<'find' | 'findOne', jest.Mock>>,
): Repository<Entity> {
  return methods as unknown as Repository<Entity>;
}

describe('ReportsFiledExportContributor', () => {
  const reportRow = {
    id: 'report-1',
    subjectType: ReportSubjectType.Message,
    subjectId: 'message-1',
    reasonCode: 'harassment',
    detail: 'Kept messaging after I said stop',
    anonymous: false,
    contactEmail: null,
    anonymousReporterKey: null,
    evidence: [
      { type: 'url', value: 'https://example.org/thread' },
      { type: 'screenshot', uploadId: 'upload-1' },
      { type: 'message-snapshot', messageId: 'message-1', body: 'their words' },
    ],
    severity: ReportSeverity.High,
    slaDueAt: new Date('2026-06-02T00:00:00.000Z'),
    status: ReportStatus.Resolved,
    reporterId: 'user-1',
    assignedModeratorId: 'moderator-1',
    assignedAt: new Date('2026-06-01T12:00:00.000Z'),
    resolvedAt: new Date('2026-06-01T15:00:00.000Z'),
    resolutionActorId: 'moderator-1',
    resolutionAction: 'restrict',
    resolutionDuration: '7d',
    resolutionNote: 'Restricted for a week',
    resolutionNotified: ['reporter'],
    createdAt: new Date('2026-06-01T00:00:00.000Z'),
  } as Report;

  it('reads the reports the member filed, oldest first', async () => {
    const find = jest.fn().mockResolvedValue([]);
    const contributor = new ReportsFiledExportContributor(
      repositoryWith({ find }),
    );

    await contributor.buildContribution('user-1');

    expect(find).toHaveBeenCalledWith({
      where: { reporterId: 'user-1' },
      order: { createdAt: 'ASC' },
    });
  });

  it('PRD-423: names no user id for a member the reporter shares a matched chat with', async () => {
    const memberReport = {
      ...reportRow,
      id: 'report-2',
      subjectType: ReportSubjectType.Member,
      subjectId: 'user-matched',
    } as Report;
    const plainMemberReport = {
      ...reportRow,
      id: 'report-3',
      subjectType: ReportSubjectType.Member,
      subjectId: 'user-known',
    } as Report;
    const query = jest.fn().mockResolvedValue([{ userId: 'user-matched' }]);
    const contributor = new ReportsFiledExportContributor({
      find: jest.fn().mockResolvedValue([memberReport, plainMemberReport]),
      manager: { query },
    } as unknown as Repository<Report>);

    const [matched, plain] = (await contributor.buildContribution(
      'user-1',
    )) as Array<Record<string, unknown>>;

    expect(matched).not.toHaveProperty('subjectId');
    expect(matched!.isMatchedChatReport).toBe(true);
    expect(plain!.subjectId).toBe('user-known');
    expect(query).toHaveBeenCalledWith(expect.any(String), [
      'user-1',
      ['user-matched', 'user-known'],
    ]);
  });

  it("exports the member's side and leaves out the moderation record", async () => {
    const contributor = new ReportsFiledExportContributor(
      repositoryWith({ find: jest.fn().mockResolvedValue([reportRow]) }),
    );

    const result = await contributor.buildContribution('user-1');

    expect(result).toEqual([
      {
        id: 'report-1',
        subjectType: ReportSubjectType.Message,
        subjectId: 'message-1',
        reasonCode: 'harassment',
        detail: 'Kept messaging after I said stop',
        evidence: [
          { type: 'url', value: 'https://example.org/thread' },
          { type: 'screenshot', uploadId: 'upload-1' },
        ],
        anonymous: false,
        status: ReportStatus.Resolved,
        createdAt: '2026-06-01T00:00:00.000Z',
        resolvedAt: '2026-06-01T15:00:00.000Z',
      },
    ]);
  });
});
