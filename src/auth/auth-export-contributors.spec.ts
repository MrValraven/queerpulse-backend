import { Repository } from 'typeorm';
import { SessionsExportContributor } from './auth-export-contributors';
import { RefreshToken } from './entities/refresh-token.entity';

/** A repository stub exposing only the given finder methods. */
function repositoryWith<Entity extends object>(
  methods: Partial<Record<'find' | 'findOne', jest.Mock>>,
): Repository<Entity> {
  return methods as unknown as Repository<Entity>;
}

describe('SessionsExportContributor', () => {
  const tokenRow = (overrides: Partial<RefreshToken>): RefreshToken =>
    ({
      id: 'token-1',
      familyId: 'family-1',
      deviceLabel: 'Firefox on Linux',
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Firefox/130.0',
      sessionStartedAt: new Date('2026-01-01T00:00:00.000Z'),
      lastSeenAt: null,
      expiresAt: new Date('2026-01-31T00:00:00.000Z'),
      revokedAt: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      ...overrides,
    }) as RefreshToken;

  it('reads only the columns that describe a session, leaving the token hash in the database', async () => {
    const find = jest.fn().mockResolvedValue([]);
    const contributor = new SessionsExportContributor(repositoryWith({ find }));

    await contributor.buildContribution('user-1');

    const [options] = find.mock.calls[0] as [
      { select: Record<string, boolean>; where: unknown },
    ];
    expect(options.where).toEqual({ userId: 'user-1' });
    expect(options.select).not.toHaveProperty('tokenHash');
    expect(options.select).not.toHaveProperty('replacedBy');
  });

  it('folds each token family into one session described by its newest row', async () => {
    const contributor = new SessionsExportContributor(
      repositoryWith({
        find: jest.fn().mockResolvedValue([
          tokenRow({
            id: 'token-1',
            revokedAt: new Date('2026-01-01T00:15:00.000Z'),
          }),
          tokenRow({
            id: 'token-2',
            createdAt: new Date('2026-01-01T00:15:00.000Z'),
            lastSeenAt: new Date('2026-01-01T00:15:00.000Z'),
            revokedAt: new Date('2026-01-02T09:00:00.000Z'),
          }),
        ]),
      }),
    );

    const result = await contributor.buildContribution('user-1');

    expect(result).toEqual([
      {
        id: 'token-2',
        deviceLabel: 'Firefox on Linux',
        userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Firefox/130.0',
        createdAt: '2026-01-01T00:00:00.000Z',
        lastUsedAt: '2026-01-01T00:15:00.000Z',
        expiresAt: '2026-01-31T00:00:00.000Z',
        revokedAt: '2026-01-02T09:00:00.000Z',
      },
    ]);
    expect(JSON.stringify(result)).not.toContain('family-1');
  });

  it('orders sessions by when they began and falls back to the mint time for last use', async () => {
    const contributor = new SessionsExportContributor(
      repositoryWith({
        find: jest.fn().mockResolvedValue([
          tokenRow({
            id: 'late-session',
            familyId: 'family-late',
            sessionStartedAt: new Date('2026-03-01T00:00:00.000Z'),
            createdAt: new Date('2026-03-05T00:00:00.000Z'),
          }),
          tokenRow({
            id: 'early-session',
            familyId: 'family-early',
            sessionStartedAt: new Date('2026-02-01T00:00:00.000Z'),
            createdAt: new Date('2026-03-06T00:00:00.000Z'),
          }),
        ]),
      }),
    );

    const rows = (await contributor.buildContribution('user-1')) as Record<
      string,
      unknown
    >[];

    expect(rows.map((row) => [row.id, row.lastUsedAt])).toEqual([
      ['early-session', '2026-03-06T00:00:00.000Z'],
      ['late-session', '2026-03-05T00:00:00.000Z'],
    ]);
  });
});
