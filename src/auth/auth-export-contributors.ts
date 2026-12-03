import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
  isoOrNull,
} from '../account/data-export-contributor';
import { RefreshToken } from './entities/refresh-token.entity';

/**
 * `activityLog` -> `sessions`: every sign-in session the member has had,
 * signed out and expired ones included.
 *
 * A session is a family of refresh-token rows: each rotation revokes the old
 * row and mints a new one. So the newest row of each family describes the
 * session: its device, when it was last seen, when it expires and, when the
 * member signed it out, when that happened. Only the columns below are read,
 * so the token hash never leaves the database, and the family id (the
 * session's handle in access tokens) stays out of the archive too.
 */
@ExportContributor({ covers: [RefreshToken] })
export class SessionsExportContributor implements DataExportContribution {
  readonly category = 'activityLog';
  readonly archiveKey = 'sessions';

  constructor(
    @InjectRepository(RefreshToken)
    private readonly refreshTokens: Repository<RefreshToken>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const rows = await this.refreshTokens.find({
      select: {
        id: true,
        familyId: true,
        deviceLabel: true,
        userAgent: true,
        sessionStartedAt: true,
        lastSeenAt: true,
        expiresAt: true,
        revokedAt: true,
        createdAt: true,
      },
      where: { userId },
      order: { createdAt: 'ASC' },
    });
    // Rows arrive oldest first, so the last row seen for a family is its
    // newest.
    const newestPerFamily = new Map<string, RefreshToken>();
    for (const row of rows) {
      newestPerFamily.set(row.familyId, row);
    }
    return [...newestPerFamily.values()]
      .sort(
        (left, right) =>
          left.sessionStartedAt.getTime() - right.sessionStartedAt.getTime(),
      )
      .map((row) => ({
        id: row.id,
        deviceLabel: row.deviceLabel,
        userAgent: row.userAgent,
        createdAt: row.sessionStartedAt.toISOString(),
        // Rows that predate `lastSeenAt` fall back to the newest mint time,
        // as `AccountService.listSessions` does.
        lastUsedAt: (row.lastSeenAt ?? row.createdAt).toISOString(),
        expiresAt: row.expiresAt.toISOString(),
        revokedAt: isoOrNull(row.revokedAt),
      }));
  }
}
