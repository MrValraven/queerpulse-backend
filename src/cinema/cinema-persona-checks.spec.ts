import type { EntityManager } from 'typeorm';
import {
  ASSIGN_CREDIT_POSITIONS_SQL,
  SHIFT_CREDIT_POSITIONS_SQL,
  rewriteCreditPositionsWithin,
} from './cinema-credit-positions';
import {
  LINKABLE_PERSONA_SQL,
  assertLinkablePersona,
  findLinkablePersona,
} from './cinema-persona-checks';
import { linkableCinemaPersonaSql } from './cinema-visibility';

const PERSONA_ROW = {
  id: 'persona-1',
  handle: 'ana',
  display_name: 'Ana',
  kind: 'curator',
  avatar_url: null,
};

describe('cinema persona checks', () => {
  let runner: { query: jest.Mock };

  beforeEach(() => {
    runner = { query: jest.fn() };
  });

  it('asks for the persona under the listenable rule', async () => {
    runner.query.mockResolvedValue([PERSONA_ROW]);
    await findLinkablePersona(runner, 'persona-1');
    expect(LINKABLE_PERSONA_SQL).toContain(linkableCinemaPersonaSql('persona'));
    expect(runner.query).toHaveBeenCalledWith(LINKABLE_PERSONA_SQL, [
      'persona-1',
    ]);
  });

  it('returns the ref of a listenable persona', async () => {
    runner.query.mockResolvedValue([PERSONA_ROW]);
    await expect(assertLinkablePersona(runner, 'persona-1')).resolves.toEqual({
      id: 'persona-1',
      handle: 'ana',
      name: 'Ana',
      kind: 'curator',
      avatarUrl: null,
    });
  });

  it('answers 422 cinema_persona_not_linkable for an unknown or failing persona', async () => {
    runner.query.mockResolvedValue([]);
    await expect(
      assertLinkablePersona(runner, 'persona-1'),
    ).rejects.toMatchObject({
      response: { code: 'cinema_persona_not_linkable', statusCode: 422 },
    });
    await expect(findLinkablePersona(runner, 'persona-1')).resolves.toBeNull();
  });

  it('accepts a curator persona when a curator is required', async () => {
    runner.query.mockResolvedValue([PERSONA_ROW]);
    await expect(
      assertLinkablePersona(runner, 'persona-1', { requiredKind: 'curator' }),
    ).resolves.toMatchObject({ id: 'persona-1' });
  });

  it('answers 422 cinema_curator_persona_kind for a filmmaker named as curator', async () => {
    runner.query.mockResolvedValue([{ ...PERSONA_ROW, kind: 'filmmaker' }]);
    await expect(
      assertLinkablePersona(runner, 'persona-1', { requiredKind: 'curator' }),
    ).rejects.toMatchObject({
      response: { code: 'cinema_curator_persona_kind', statusCode: 422 },
    });
  });

  it('accepts any kind when no kind is required', async () => {
    runner.query.mockResolvedValue([{ ...PERSONA_ROW, kind: 'filmmaker' }]);
    await expect(
      assertLinkablePersona(runner, 'persona-1'),
    ).resolves.toMatchObject({ kind: 'filmmaker' });
  });
});

describe('rewriteCreditPositionsWithin', () => {
  it('shifts then assigns credit positions', async () => {
    const manager = { query: jest.fn().mockResolvedValue([]) };
    await rewriteCreditPositionsWithin(
      manager as unknown as EntityManager,
      'title-1',
      ['c2', 'c1'],
    );
    expect(manager.query.mock.calls).toEqual([
      [SHIFT_CREDIT_POSITIONS_SQL, ['title-1']],
      [ASSIGN_CREDIT_POSITIONS_SQL, ['title-1', ['c2', 'c1']]],
    ]);
  });
});
