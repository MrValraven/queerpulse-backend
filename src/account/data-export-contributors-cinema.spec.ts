import { DataSource } from 'typeorm';
import { NEW_DOMAIN_EXPORT_CONTRIBUTORS } from './data-export-contributors';
import {
  CinemaAccessRequestExportContributor,
  CinemaCreditsExportContributor,
  CinemaSubmissionsExportContributor,
} from './data-export-contributors-cinema';
import { EXPORT_CSV_CATEGORIES } from './export-archive';

const MEMBER_ID = 'member-1';

interface DataSourceStandIn {
  query: jest.Mock;
}

// Cinema v1: the member's own Cinema records belong in their export. Identity
// tags are sensitive, so they appear only through the credits contributor,
// which reads only credits on personas the caller runs.
describe('Cinema export contributors', () => {
  let dataSource: DataSourceStandIn;
  let accessRequestContributor: CinemaAccessRequestExportContributor;
  let submissionsContributor: CinemaSubmissionsExportContributor;
  let creditsContributor: CinemaCreditsExportContributor;

  beforeEach(() => {
    dataSource = { query: jest.fn().mockResolvedValue([]) };
    const dataSourceStandIn = dataSource as unknown as DataSource;
    accessRequestContributor = new CinemaAccessRequestExportContributor(
      dataSourceStandIn,
    );
    submissionsContributor = new CinemaSubmissionsExportContributor(
      dataSourceStandIn,
    );
    creditsContributor = new CinemaCreditsExportContributor(dataSourceStandIn);
  });

  it('exports the waiting access request', async () => {
    dataSource.query.mockResolvedValueOnce([
      { created_at: new Date('2026-11-30T10:00:00.123Z') },
    ]);

    expect(await accessRequestContributor.buildContribution(MEMBER_ID)).toEqual(
      [{ requestedAt: '2026-11-30T10:00:00.123Z' }],
    );
    expect(dataSource.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM "cinema_access_requests"'),
      [MEMBER_ID],
    );
  });

  it('exports an empty list for a member with no waiting request', async () => {
    expect(await accessRequestContributor.buildContribution(MEMBER_ID)).toEqual(
      [],
    );
  });

  it('exports the member submissions with their own screener URL and notes', async () => {
    dataSource.query.mockResolvedValueOnce([
      {
        id: 'submission-1',
        title: 'Night',
        original_title: null,
        director_name: 'Ana Reis',
        year: 2025,
        runtime_minutes: 14,
        country: 'PT',
        language: 'pt',
        format: 'short',
        synopsis: 'A night swim.',
        statement: null,
        content_notes: null,
        caption_availability: 'none',
        caption_languages: null,
        poster_key: null,
        screener_url: 'https://vimeo.com/1',
        notes: 'pw: lilac',
        rights_confirmed_at: new Date('2026-11-01T09:00:00.000Z'),
        terms_version: '2026-11-29',
        status: 'declined',
        decision_note: 'Not this round',
        decided_at: new Date('2026-11-05T09:00:00.000Z'),
        open_call_title: null,
        persona_name: null,
        created_title_slug: null,
        created_at: new Date('2026-11-01T09:00:00.000Z'),
      },
    ]);

    const result = await submissionsContributor.buildContribution(MEMBER_ID);

    expect(result).toEqual([
      expect.objectContaining({
        title: 'Night',
        screenerUrl: 'https://vimeo.com/1',
        notes: 'pw: lilac',
        decisionNote: 'Not this round',
        decidedAt: '2026-11-05T09:00:00.000Z',
        contentNotes: [],
        captionLanguages: [],
        openCallTitle: null,
        personaName: null,
      }),
    ]);
    expect(dataSource.query).toHaveBeenCalledWith(
      expect.stringContaining('"submission"."submitter_user_id" = $1'),
      [MEMBER_ID],
    );
  });

  it('exports a null screener URL for a submission that has a film file instead', async () => {
    dataSource.query.mockResolvedValueOnce([
      {
        id: 'submission-2',
        title: 'Tide',
        original_title: null,
        director_name: 'Ana Reis',
        year: 2026,
        runtime_minutes: 9,
        country: null,
        language: null,
        format: 'short',
        synopsis: 'A tide.',
        statement: null,
        content_notes: null,
        caption_availability: 'none',
        caption_languages: null,
        poster_key: null,
        screener_url: null,
        notes: null,
        rights_confirmed_at: new Date('2026-11-01T09:00:00.000Z'),
        terms_version: '2026-11-29',
        status: 'pending',
        decision_note: null,
        decided_at: null,
        open_call_title: null,
        persona_name: null,
        created_title_slug: null,
        created_at: new Date('2026-11-01T09:00:00.000Z'),
      },
    ]);

    expect(await submissionsContributor.buildContribution(MEMBER_ID)).toEqual([
      expect.objectContaining({ title: 'Tide', screenerUrl: null }),
    ]);
  });

  it('exports credits on personas the member runs, with their identity tags', async () => {
    dataSource.query.mockResolvedValueOnce([
      {
        credit_id: 'credit-1',
        film_title: 'Night',
        role: 'director',
        display_name: 'Ana Reis',
        persona_name: 'Ana Reis Studio',
        identity_tags: ['trans-woman'],
        created_at: new Date('2026-11-10T09:00:00.000Z'),
      },
    ]);

    expect(await creditsContributor.buildContribution(MEMBER_ID)).toEqual([
      {
        filmTitle: 'Night',
        role: 'director',
        displayName: 'Ana Reis',
        personaName: 'Ana Reis Studio',
        identityTags: ['trans-woman'],
        creditedAt: '2026-11-10T09:00:00.000Z',
      },
    ]);
  });

  it('reads credits only through the memberships of the caller', async () => {
    await creditsContributor.buildContribution(MEMBER_ID);

    const [creditsSql, creditsParams] = dataSource.query.mock.calls[0] as [
      string,
      unknown[],
    ];
    expect(creditsSql).toContain('INNER JOIN "subprofile_members" "member"');
    expect(creditsSql).toContain('"member"."user_id" = $1');
    expect(creditsParams).toEqual([MEMBER_ID]);
  });

  it('keeps identity tags out of the access request and submissions exports', async () => {
    dataSource.query.mockResolvedValue([]);
    await accessRequestContributor.buildContribution(MEMBER_ID);
    await submissionsContributor.buildContribution(MEMBER_ID);

    const executedSql = (dataSource.query.mock.calls as Array<[string]>)
      .map(([sql]) => sql)
      .join('\n');
    expect(executedSql).not.toContain('identity_tags');
  });

  it('files each contributor under its category and archive key', () => {
    expect([
      [accessRequestContributor.category, accessRequestContributor.archiveKey],
      [submissionsContributor.category, submissionsContributor.archiveKey],
      [creditsContributor.category, creditsContributor.archiveKey],
    ]).toEqual([
      ['profile', 'cinemaAccessRequest'],
      ['activityLog', 'cinemaSubmissions'],
      ['subprofiles', 'cinemaCredits'],
    ]);
  });

  it('registers the three contributors and CSV keys after the community ownership offers', () => {
    const csvKeys: readonly string[] = EXPORT_CSV_CATEGORIES;
    expect(csvKeys.slice(-3)).toEqual([
      'cinemaAccessRequest',
      'cinemaSubmissions',
      'cinemaCredits',
    ]);
    expect(csvKeys.indexOf('communityOwnershipOffers')).toBe(
      csvKeys.length - 4,
    );
    expect(NEW_DOMAIN_EXPORT_CONTRIBUTORS).toEqual(
      expect.arrayContaining([
        CinemaAccessRequestExportContributor,
        CinemaSubmissionsExportContributor,
        CinemaCreditsExportContributor,
      ]),
    );
  });
});
