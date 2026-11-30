import type { EventEmitter2 } from '@nestjs/event-emitter';
import type { DataSource } from 'typeorm';
import type { ModAuditService } from '../moderation/mod-audit.service';
import { AdminCinemaCreditsService } from './admin-cinema-credits.service';
import type {
  AdminCinemaTitle,
  AdminCinemaTitleReader,
} from './admin-cinema-title-reader.service';
import { CINEMA_CREDITS_VISIBLE } from './cinema.events';
import { CLAIM_CREDIT_NOTICES_SQL } from './cinema-credit-notices';
import {
  ASSIGN_CREDIT_POSITIONS_SQL,
  SHIFT_CREDIT_POSITIONS_SQL,
} from './cinema-credit-positions';
import { LINKABLE_PERSONA_SQL } from './cinema-persona-checks';
import { CinemaContentNote } from './entities/cinema-content-note.entity';
import { CinemaTitleCredit } from './entities/cinema-title-credit.entity';

const STAFF_ID = 'staff-1';
const TITLE_ID = 'title-1';
const EDITOR_TITLE = { id: TITLE_ID } as AdminCinemaTitle;
const PERSONA_ROW = {
  id: 'persona-2',
  handle: 'ana',
  display_name: 'Ana Souza',
  kind: 'filmmaker',
  avatar_url: null,
};

function makeCredit(
  overrides: Partial<CinemaTitleCredit> = {},
): CinemaTitleCredit {
  return {
    id: 'credit-1',
    titleId: TITLE_ID,
    role: 'director',
    displayName: 'Ana',
    personaId: 'persona-1',
    position: 0,
    identityTags: ['trans-woman'],
    ownersNotifiedAt: new Date('2026-11-02T10:00:00.000Z'),
    ...overrides,
  } as CinemaTitleCredit;
}

describe('AdminCinemaCreditsService', () => {
  let manager: {
    count: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
    findOne: jest.Mock;
    find: jest.Mock;
    delete: jest.Mock;
    insert: jest.Mock;
    query: jest.Mock;
  };
  let dataSource: { transaction: jest.Mock; manager: { findOne: jest.Mock } };
  let reader: { loadTitleForUpdate: jest.Mock; getTitle: jest.Mock };
  let modAudit: { writeAuditLog: jest.Mock };
  let eventEmitter: { emit: jest.Mock };
  let isPersonaLinkable: boolean;
  let claimedCreditIds: string[];
  let storedCredit: CinemaTitleCredit;
  let service: AdminCinemaCreditsService;

  const savedCredit = (): CinemaTitleCredit =>
    (
      manager.save.mock.calls.find(
        (call: unknown[]) => call[0] === CinemaTitleCredit,
      ) as [unknown, CinemaTitleCredit]
    )[1];
  const auditCalls = (): unknown[][] =>
    modAudit.writeAuditLog.mock.calls as unknown[][];

  beforeEach(() => {
    isPersonaLinkable = true;
    claimedCreditIds = [];
    storedCredit = makeCredit();
    manager = {
      count: jest.fn().mockResolvedValue(2),
      create: jest.fn((_entity: unknown, values: object) => ({ ...values })),
      save: jest.fn((_entity: unknown, values: object) =>
        Promise.resolve({ id: 'credit-new', ...values }),
      ),
      findOne: jest
        .fn()
        .mockImplementation(() => Promise.resolve(storedCredit)),
      find: jest.fn().mockResolvedValue([]),
      delete: jest.fn().mockResolvedValue(undefined),
      insert: jest.fn().mockResolvedValue(undefined),
      query: jest.fn((sql: string) => {
        if (sql === LINKABLE_PERSONA_SQL) {
          return Promise.resolve(isPersonaLinkable ? [PERSONA_ROW] : []);
        }
        if (sql === CLAIM_CREDIT_NOTICES_SQL) {
          return Promise.resolve(claimedCreditIds.map((id) => ({ id })));
        }
        return Promise.resolve([]);
      }),
    };
    dataSource = {
      transaction: jest.fn((work: (entityManager: unknown) => unknown) =>
        work(manager),
      ),
      manager: {
        findOne: jest
          .fn()
          .mockResolvedValue({ id: 'credit-1', titleId: TITLE_ID }),
      },
    };
    reader = {
      loadTitleForUpdate: jest.fn().mockResolvedValue({ id: TITLE_ID }),
      getTitle: jest.fn().mockResolvedValue(EDITOR_TITLE),
    };
    modAudit = { writeAuditLog: jest.fn().mockResolvedValue('audit-1') };
    eventEmitter = { emit: jest.fn() };
    service = new AdminCinemaCreditsService(
      dataSource as unknown as DataSource,
      reader as unknown as AdminCinemaTitleReader,
      modAudit as unknown as ModAuditService,
      eventEmitter as unknown as EventEmitter2,
    );
  });

  describe('addCredit', () => {
    it('adds a plain credit at the end with no identity tags and locks the title first', async () => {
      const result = await service.addCredit(STAFF_ID, TITLE_ID, {
        role: 'writer',
        displayName: 'Rui',
      });
      expect(result).toBe(EDITOR_TITLE);
      expect(reader.loadTitleForUpdate).toHaveBeenCalledWith(manager, TITLE_ID);
      expect(savedCredit()).toMatchObject({
        titleId: TITLE_ID,
        role: 'writer',
        displayName: 'Rui',
        personaId: null,
        position: 2,
        identityTags: [],
      });
      expect(auditCalls()[0]).toEqual([
        null,
        STAFF_ID,
        'cinema_credit_added',
        undefined,
        expect.stringContaining('role=writer'),
        undefined,
        manager,
        null,
      ]);
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('answers 409 cinema_credit_limit for a 51st credit', async () => {
      manager.count.mockResolvedValue(50);
      await expect(
        service.addCredit(STAFF_ID, TITLE_ID, {
          role: 'cast',
          displayName: 'Extra',
        }),
      ).rejects.toMatchObject({
        response: { code: 'cinema_credit_limit', statusCode: 409 },
      });
      expect(manager.save).not.toHaveBeenCalled();
    });

    it('answers 422 cinema_persona_not_linkable for a draft persona', async () => {
      isPersonaLinkable = false;
      await expect(
        service.addCredit(STAFF_ID, TITLE_ID, {
          role: 'director',
          displayName: 'Ana',
          personaId: 'persona-2',
        }),
      ).rejects.toMatchObject({
        response: { code: 'cinema_persona_not_linkable', statusCode: 422 },
      });
      expect(manager.save).not.toHaveBeenCalled();
      expect(auditCalls()).toHaveLength(0);
    });

    it('claims the credit notice for a linked persona and emits it after the transaction', async () => {
      claimedCreditIds = ['credit-new'];
      await service.addCredit(STAFF_ID, TITLE_ID, {
        role: 'director',
        displayName: 'Ana',
        personaId: 'persona-2',
      });
      expect(manager.query).toHaveBeenCalledWith(CLAIM_CREDIT_NOTICES_SQL, [
        null,
        'credit-new',
      ]);
      expect(eventEmitter.emit).toHaveBeenCalledWith(CINEMA_CREDITS_VISIBLE, {
        creditIds: ['credit-new'],
      });
      expect(dataSource.transaction.mock.invocationCallOrder[0]).toBeLessThan(
        eventEmitter.emit.mock.invocationCallOrder[0] ?? 0,
      );
    });
  });

  describe('updateCredit', () => {
    it('answers 404 cinema_credit_not_found for an unknown credit', async () => {
      dataSource.manager.findOne.mockResolvedValue(null);
      await expect(
        service.updateCredit(STAFF_ID, 'missing', { role: 'editor' }),
      ).rejects.toMatchObject({
        response: { code: 'cinema_credit_not_found', statusCode: 404 },
      });
    });

    it('clears identity tags and the notice stamp when staff relink a credit', async () => {
      claimedCreditIds = ['credit-1'];
      await service.updateCredit(STAFF_ID, 'credit-1', {
        personaId: 'persona-2',
      });
      expect(savedCredit()).toMatchObject({
        personaId: 'persona-2',
        identityTags: [],
        ownersNotifiedAt: null,
      });
      expect(manager.query).toHaveBeenCalledWith(CLAIM_CREDIT_NOTICES_SQL, [
        null,
        'credit-1',
      ]);
      expect(eventEmitter.emit).toHaveBeenCalledWith(CINEMA_CREDITS_VISIBLE, {
        creditIds: ['credit-1'],
      });
    });

    it('clears identity tags and the stamp when staff unlink the persona, and claims nothing', async () => {
      await service.updateCredit(STAFF_ID, 'credit-1', { personaId: null });
      expect(savedCredit()).toMatchObject({
        personaId: null,
        identityTags: [],
        ownersNotifiedAt: null,
      });
      expect(manager.query).not.toHaveBeenCalledWith(
        CLAIM_CREDIT_NOTICES_SQL,
        expect.anything(),
      );
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('answers 422 for a persona that is not linkable and saves nothing', async () => {
      isPersonaLinkable = false;
      await expect(
        service.updateCredit(STAFF_ID, 'credit-1', { personaId: 'persona-2' }),
      ).rejects.toMatchObject({
        response: { code: 'cinema_persona_not_linkable', statusCode: 422 },
      });
      expect(manager.save).not.toHaveBeenCalled();
    });

    it('keeps identity tags untouched when only the role changes', async () => {
      await service.updateCredit(STAFF_ID, 'credit-1', { role: 'co_director' });
      expect(savedCredit()).toMatchObject({
        role: 'co_director',
        personaId: 'persona-1',
        identityTags: ['trans-woman'],
      });
      expect(savedCredit().ownersNotifiedAt).toEqual(
        new Date('2026-11-02T10:00:00.000Z'),
      );
      expect(auditCalls()[0]?.[4]).toContain('fields=role');
    });

    it('keeps identity tags when the same persona is sent again', async () => {
      await service.updateCredit(STAFF_ID, 'credit-1', {
        personaId: 'persona-1',
        displayName: 'Ana S.',
      });
      expect(savedCredit()).toMatchObject({
        displayName: 'Ana S.',
        identityTags: ['trans-woman'],
      });
      expect(manager.query).not.toHaveBeenCalledWith(
        LINKABLE_PERSONA_SQL,
        expect.anything(),
      );
    });

    it('writes nothing when no field changes', async () => {
      const result = await service.updateCredit(STAFF_ID, 'credit-1', {
        role: 'director',
      });
      expect(result).toBe(EDITOR_TITLE);
      expect(manager.save).not.toHaveBeenCalled();
      expect(auditCalls()).toHaveLength(0);
    });
  });

  describe('removeCredit', () => {
    it('recompacts positions after a removal through the two-pass helper', async () => {
      manager.find.mockResolvedValue([
        { id: 'credit-a', position: 0 },
        { id: 'credit-c', position: 2 },
      ]);
      await service.removeCredit(STAFF_ID, 'credit-1');
      expect(manager.delete).toHaveBeenCalledWith(CinemaTitleCredit, {
        id: 'credit-1',
      });
      expect(manager.query).toHaveBeenNthCalledWith(
        1,
        SHIFT_CREDIT_POSITIONS_SQL,
        [TITLE_ID],
      );
      expect(manager.query).toHaveBeenNthCalledWith(
        2,
        ASSIGN_CREDIT_POSITIONS_SQL,
        [TITLE_ID, ['credit-a', 'credit-c']],
      );
      expect(auditCalls()[0]?.[2]).toBe('cinema_credit_removed');
    });

    it('skips the rewrite when no credit remains', async () => {
      await service.removeCredit(STAFF_ID, 'credit-1');
      expect(manager.query).not.toHaveBeenCalled();
    });

    it('answers 404 cinema_credit_not_found when the credit is gone under the lock', async () => {
      storedCredit = null as unknown as CinemaTitleCredit;
      await expect(
        service.removeCredit(STAFF_ID, 'credit-1'),
      ).rejects.toMatchObject({
        response: { code: 'cinema_credit_not_found', statusCode: 404 },
      });
      expect(manager.delete).not.toHaveBeenCalled();
    });
  });

  describe('reorderCredits', () => {
    beforeEach(() => {
      manager.find.mockResolvedValue([
        { id: 'credit-a' },
        { id: 'credit-b' },
        { id: 'credit-c' },
      ]);
    });

    it('writes the requested order through the two-pass helper', async () => {
      await service.reorderCredits(STAFF_ID, TITLE_ID, {
        creditIds: ['credit-c', 'credit-a', 'credit-b'],
      });
      expect(manager.query).toHaveBeenNthCalledWith(
        2,
        ASSIGN_CREDIT_POSITIONS_SQL,
        [TITLE_ID, ['credit-c', 'credit-a', 'credit-b']],
      );
      expect(auditCalls()[0]?.[2]).toBe('cinema_credits_reordered');
    });

    it.each([
      ['a missing id', ['credit-a', 'credit-b']],
      ['a repeated id', ['credit-a', 'credit-a', 'credit-b']],
      ['an unknown id', ['credit-a', 'credit-b', 'credit-z']],
      ['an extra id', ['credit-a', 'credit-b', 'credit-c', 'credit-d']],
    ])(
      'answers 409 cinema_credit_order_mismatch for %s',
      async (_label, ids) => {
        await expect(
          service.reorderCredits(STAFF_ID, TITLE_ID, { creditIds: ids }),
        ).rejects.toMatchObject({
          response: { code: 'cinema_credit_order_mismatch', statusCode: 409 },
        });
        expect(manager.query).not.toHaveBeenCalled();
        expect(auditCalls()).toHaveLength(0);
      },
    );
  });

  describe('replaceContentNotes', () => {
    it('answers 409 cinema_content_note_limit for 21 notes', async () => {
      const notes = Array.from({ length: 21 }, (_unused, index) => ({
        topic: `Topic ${index}`,
      }));
      await expect(
        service.replaceContentNotes(STAFF_ID, TITLE_ID, { notes }),
      ).rejects.toMatchObject({
        response: { code: 'cinema_content_note_limit', statusCode: 409 },
      });
      expect(manager.delete).not.toHaveBeenCalled();
    });

    it('stores positions by array order, empty details as null, after deleting the old notes', async () => {
      await service.replaceContentNotes(STAFF_ID, TITLE_ID, {
        notes: [
          { topic: 'Strobing', detail: '', startSeconds: 10, endSeconds: 20 },
          { topic: 'Violence', detail: 'Off screen' },
        ],
      });
      expect(manager.delete).toHaveBeenCalledWith(CinemaContentNote, {
        titleId: TITLE_ID,
      });
      expect(manager.insert).toHaveBeenCalledWith(CinemaContentNote, [
        {
          titleId: TITLE_ID,
          topic: 'Strobing',
          detail: null,
          startSeconds: 10,
          endSeconds: 20,
          position: 0,
        },
        {
          titleId: TITLE_ID,
          topic: 'Violence',
          detail: 'Off screen',
          startSeconds: null,
          endSeconds: null,
          position: 1,
        },
      ]);
      expect(manager.delete.mock.invocationCallOrder[0]).toBeLessThan(
        manager.insert.mock.invocationCallOrder[0] ?? 0,
      );
      expect(auditCalls()[0]?.[4]).toContain('count=2');
    });

    it('clears the notes for an empty list without an insert', async () => {
      await service.replaceContentNotes(STAFF_ID, TITLE_ID, { notes: [] });
      expect(manager.delete).toHaveBeenCalled();
      expect(manager.insert).not.toHaveBeenCalled();
    });
  });

  it('never writes identity tags into an audit detail', async () => {
    await service.updateCredit(STAFF_ID, 'credit-1', {
      personaId: 'persona-2',
      role: 'editor',
    });
    await service.updateCredit(STAFF_ID, 'credit-1', { role: 'writer' });
    manager.find.mockResolvedValue([]);
    await service.removeCredit(STAFF_ID, 'credit-1');
    expect(auditCalls().length).toBeGreaterThan(0);
    expect(JSON.stringify(auditCalls())).not.toContain('trans-woman');
  });
});
