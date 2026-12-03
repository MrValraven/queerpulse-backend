import { Logger } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { DataSource, Repository } from 'typeorm';
import { ModAuditService } from '../moderation/mod-audit.service';
import {
  ASSIGN_CREDIT_POSITIONS_SQL,
  SHIFT_CREDIT_POSITIONS_SQL,
} from './cinema-credit-positions';
import {
  CINEMA_CREDIT_OWNER_SQL,
  CINEMA_LOCK_TITLE_SQL,
  CINEMA_MY_CREDITS_SQL,
  CINEMA_TITLE_CREDIT_IDS_SQL,
  CinemaCreditsService,
} from './cinema-credits.service';
import { SetCinemaIdentityTagsDto } from './dto/cinema-credit-owner.dto';
import { CinemaTitleCredit } from './entities/cinema-title-credit.entity';

const CREDIT_ID = 'dd000000-0000-4000-8000-000000000001';
const TITLE_ID = 'dd000000-0000-4000-8000-0000000000a1';
const PERSONA_ID = 'dd000000-0000-4000-8000-0000000000b1';
const OWNER = 'dd000000-0000-4000-8000-0000000000c1';
const STRANGER = 'dd000000-0000-4000-8000-0000000000c2';

function creditRow(overrides: Record<string, unknown> = {}) {
  return {
    credit_id: CREDIT_ID,
    role: 'director',
    credit_display_name: 'Ana Films',
    identity_tags: ['queer'],
    title_id: TITLE_ID,
    title_slug: 'night',
    title_name: 'Night',
    title_status: 'ready',
    title_published_at: new Date('2026-11-01T00:00:00Z'),
    title_removed_at: null,
    id: PERSONA_ID,
    handle: 'ana',
    display_name: 'Ana',
    kind: 'artist',
    avatar_url: null,
    ...overrides,
  };
}

describe('CinemaCreditsService', () => {
  let query: jest.Mock;
  let transactionQuery: jest.Mock;
  let findOneCredit: jest.Mock;
  let deleteCredit: jest.Mock;
  let update: jest.Mock;
  let writeAuditLog: jest.Mock;
  let ownerRows: unknown[];
  let loggerSpies: jest.SpyInstance[];
  let transactionManager: {
    query: jest.Mock;
    findOne: jest.Mock;
    delete: jest.Mock;
  };
  let service: CinemaCreditsService;

  function storedCredit(overrides: Partial<CinemaTitleCredit> = {}) {
    return {
      id: CREDIT_ID,
      titleId: TITLE_ID,
      personaId: PERSONA_ID,
      identityTags: [],
      ...overrides,
    } as CinemaTitleCredit;
  }

  function updatedTags(): unknown {
    const [firstCall] = update.mock.calls as [
      unknown,
      { identityTags: unknown },
    ][];
    expect(firstCall).toBeDefined();
    return firstCall?.[1].identityTags;
  }

  beforeEach(() => {
    ownerRows = [{ is_owner: 1 }];
    query = jest.fn((sql: string) => {
      if (sql === CINEMA_CREDIT_OWNER_SQL) {
        return Promise.resolve(ownerRows);
      }
      return Promise.resolve([creditRow()]);
    });
    transactionQuery = jest.fn((sql: string) => {
      if (sql === CINEMA_CREDIT_OWNER_SQL) {
        return Promise.resolve(ownerRows);
      }
      if (sql === CINEMA_TITLE_CREDIT_IDS_SQL) {
        return Promise.resolve([{ id: 'credit-2' }, { id: 'credit-3' }]);
      }
      return Promise.resolve([]);
    });
    findOneCredit = jest.fn().mockResolvedValue(storedCredit());
    deleteCredit = jest.fn().mockResolvedValue({ affected: 1 });
    update = jest.fn().mockResolvedValue({ affected: 1 });
    writeAuditLog = jest.fn().mockResolvedValue('audit-1');
    transactionManager = {
      query: transactionQuery,
      findOne: jest.fn().mockResolvedValue(storedCredit()),
      delete: deleteCredit,
    };
    const dataSource = {
      query,
      transaction: jest.fn((run: (manager: unknown) => Promise<unknown>) =>
        run(transactionManager),
      ),
    };
    loggerSpies = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map(
      (method) => jest.spyOn(Logger.prototype, method).mockImplementation(),
    );
    service = new CinemaCreditsService(
      dataSource as unknown as DataSource,
      {
        findOne: findOneCredit,
        update,
      } as unknown as Repository<CinemaTitleCredit>,
      { writeAuditLog } as unknown as ModAuditService,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('lists credits of personas the caller co-owns, including a persona that stopped being listenable', async () => {
    query.mockResolvedValue([
      creditRow(),
      creditRow({
        credit_id: 'credit-2',
        title_id: 'title-2',
        title_slug: 'dawn',
        title_name: 'Dawn',
        title_status: 'ready',
        title_published_at: new Date('2026-11-02T00:00:00Z'),
        title_removed_at: new Date('2026-11-20T00:00:00Z'),
        identity_tags: null,
      }),
    ]);
    const credits = await service.listMine(OWNER);
    expect(query).toHaveBeenCalledWith(CINEMA_MY_CREDITS_SQL, [OWNER, null]);
    expect(CINEMA_MY_CREDITS_SQL).toContain('"subprofile_members"');
    expect(CINEMA_MY_CREDITS_SQL).toContain('LIMIT 500');
    expect(CINEMA_MY_CREDITS_SQL).not.toContain(
      '"persona"."handle" IS NOT NULL',
    );
    expect(CINEMA_MY_CREDITS_SQL).toContain(
      'ORDER BY "title"."title" ASC, "credit"."position" ASC',
    );
    expect(credits[0]).toEqual({
      id: CREDIT_ID,
      role: 'director',
      displayName: 'Ana Films',
      persona: {
        id: PERSONA_ID,
        handle: 'ana',
        name: 'Ana',
        kind: 'artist',
        avatarUrl: null,
      },
      identityTags: ['queer'],
      title: { id: TITLE_ID, slug: 'night', title: 'Night', isVisible: true },
    });
    expect(credits[1]?.title.isVisible).toBe(false);
    expect(credits[1]?.identityTags).toEqual([]);
  });

  it('answers 403 cinema_not_credit_owner for a stranger and 404 cinema_credit_not_found for an unknown id', async () => {
    ownerRows = [];
    await expect(
      service.setIdentityTags(STRANGER, CREDIT_ID, { identityTags: ['gay'] }),
    ).rejects.toMatchObject({
      response: { code: 'cinema_not_credit_owner', statusCode: 403 },
    });
    findOneCredit.mockResolvedValue(storedCredit({ personaId: null }));
    await expect(service.removeMine(OWNER, CREDIT_ID)).rejects.toMatchObject({
      response: { code: 'cinema_not_credit_owner', statusCode: 403 },
    });
    findOneCredit.mockResolvedValue(null);
    await expect(
      service.setIdentityTags(OWNER, CREDIT_ID, { identityTags: [] }),
    ).rejects.toMatchObject({
      response: { code: 'cinema_credit_not_found', statusCode: 404 },
    });
    await expect(service.removeMine(OWNER, 'not-a-uuid')).rejects.toMatchObject(
      {
        response: { code: 'cinema_credit_not_found', statusCode: 404 },
      },
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('stores identity tags in vocabulary order and clears them with []', async () => {
    await service.setIdentityTags(OWNER, CREDIT_ID, {
      identityTags: ['queer', 'trans-woman'],
    });
    expect(update).toHaveBeenCalledWith(
      { id: CREDIT_ID },
      { identityTags: ['trans-woman', 'queer'] },
    );
    expect(query).toHaveBeenCalledWith(CINEMA_CREDIT_OWNER_SQL, [
      PERSONA_ID,
      OWNER,
    ]);
    update.mockClear();
    await service.setIdentityTags(OWNER, CREDIT_ID, { identityTags: [] });
    expect(updatedTags()).toEqual([]);
  });

  it('answers 404 and re-inserts nothing when the credit vanished before the update', async () => {
    update.mockResolvedValue({ affected: 0 });
    await expect(
      service.setIdentityTags(OWNER, CREDIT_ID, { identityTags: ['queer'] }),
    ).rejects.toMatchObject({
      response: { code: 'cinema_credit_not_found', statusCode: 404 },
    });
  });

  it('returns the credit the owner sees after the change', async () => {
    const credit = await service.setIdentityTags(OWNER, CREDIT_ID, {
      identityTags: ['queer'],
    });
    expect(query).toHaveBeenCalledWith(CINEMA_MY_CREDITS_SQL, [
      OWNER,
      CREDIT_ID,
    ]);
    expect(credit.id).toBe(CREDIT_ID);
  });

  it('writes no audit and no log for an identity tag change', async () => {
    await service.setIdentityTags(OWNER, CREDIT_ID, {
      identityTags: ['trans-man'],
    });
    expect(writeAuditLog).not.toHaveBeenCalled();
    for (const loggerSpy of loggerSpies) {
      expect(loggerSpy).not.toHaveBeenCalled();
    }
  });

  it('removes my credit, recompacts positions and audits cinema_credit_removed_by_owner', async () => {
    await service.removeMine(OWNER, CREDIT_ID);
    expect(transactionQuery).toHaveBeenCalledWith(CINEMA_LOCK_TITLE_SQL, [
      TITLE_ID,
    ]);
    expect(deleteCredit).toHaveBeenCalledWith(CinemaTitleCredit, {
      id: CREDIT_ID,
    });
    // The two-pass rewrite: shift every position out of the way, then write
    // the remaining credits back as 0, 1 in their old order.
    const positionWrites = (
      transactionQuery.mock.calls as [string, unknown[]][]
    ).filter(
      ([sql]) =>
        sql === SHIFT_CREDIT_POSITIONS_SQL ||
        sql === ASSIGN_CREDIT_POSITIONS_SQL,
    );
    expect(positionWrites).toEqual([
      [SHIFT_CREDIT_POSITIONS_SQL, [TITLE_ID]],
      [ASSIGN_CREDIT_POSITIONS_SQL, [TITLE_ID, ['credit-2', 'credit-3']]],
    ]);
    expect(writeAuditLog).toHaveBeenCalledWith(
      null,
      OWNER,
      'cinema_credit_removed_by_owner',
      undefined,
      TITLE_ID,
      undefined,
      transactionManager,
      null,
    );
  });

  it('skips the recompaction when the removed credit was the last one', async () => {
    transactionQuery.mockImplementation((sql: string) =>
      Promise.resolve(sql === CINEMA_CREDIT_OWNER_SQL ? ownerRows : []),
    );
    await service.removeMine(OWNER, CREDIT_ID);
    expect(
      transactionQuery.mock.calls.filter(([sql]) =>
        String(sql).includes('UPDATE "cinema_title_credits"'),
      ),
    ).toHaveLength(0);
    expect(writeAuditLog).toHaveBeenCalledTimes(1);
  });

  it('answers 404 when staff removed the credit between the check and the lock', async () => {
    transactionManager.findOne.mockResolvedValue(null);
    await expect(service.removeMine(OWNER, CREDIT_ID)).rejects.toMatchObject({
      response: { code: 'cinema_credit_not_found', statusCode: 404 },
    });
    expect(deleteCredit).not.toHaveBeenCalled();
    expect(writeAuditLog).not.toHaveBeenCalled();
  });

  it('refuses duplicate or unknown tags with 400', async () => {
    const duplicate = plainToInstance(SetCinemaIdentityTagsDto, {
      identityTags: ['queer', 'queer'],
    });
    const unknown = plainToInstance(SetCinemaIdentityTagsDto, {
      identityTags: ['not-a-tag'],
    });
    const valid = plainToInstance(SetCinemaIdentityTagsDto, {
      identityTags: [],
    });
    const tooMany = plainToInstance(SetCinemaIdentityTagsDto, {
      identityTags: Array.from({ length: 10 }, () => 'queer'),
    });
    expect(await validate(duplicate)).not.toHaveLength(0);
    expect(await validate(unknown)).not.toHaveLength(0);
    expect(await validate(tooMany)).not.toHaveLength(0);
    expect(await validate(valid)).toHaveLength(0);
  });
});
