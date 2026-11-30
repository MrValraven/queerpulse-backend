import { HttpException, NotFoundException } from '@nestjs/common';
import { Repository } from 'typeorm';
import { StudioLinkParam } from './studio-link-param';
import {
  STUDIO_LINK_CANDIDATE_LIMIT,
  StudioLinkReadOptions,
  findStudioLinkCandidateIds,
  readByStudioLinkParam,
} from './studio-link-reads';
import { studioError } from './studio.constants';

interface FakeItem {
  id: string;
  name: string;
}

const ITEM_UUID = '052f33ca-1111-4111-8111-111111111111';
const FIRST_CANDIDATE_ID = '052f33ca-0000-4000-8000-00000000000a';
const SECOND_CANDIDATE_ID = '052f33ca-0000-4000-8000-00000000000b';
const THIRD_CANDIDATE_ID = '052f33ca-0000-4000-8000-00000000000c';

const codeParam = (slug: string): StudioLinkParam => ({
  kind: 'code',
  code: '052f33ca',
  slug,
});

/** A candidate read that answers each id from `answers`: an item, or the
 *  error that read throws. */
function readByIdFrom(
  answers: Record<string, FakeItem | Error>,
): jest.Mock<Promise<FakeItem>, [string]> {
  return jest.fn((id: string) => {
    const answer = answers[id];
    if (answer === undefined) {
      return Promise.reject(new NotFoundException('Item not found'));
    }
    return answer instanceof Error
      ? Promise.reject(answer)
      : Promise.resolve(answer);
  });
}

function readOptions(
  linkParam: StudioLinkParam,
  candidateIds: string[],
  readById: jest.Mock<Promise<FakeItem>, [string]>,
): StudioLinkReadOptions<FakeItem> & { findCandidateIds: jest.Mock } {
  return {
    linkParam,
    findCandidateIds: jest.fn().mockResolvedValue(candidateIds),
    readById,
    nameOf: (item) => item.name,
    notFound: () => new NotFoundException('Item not found'),
  };
}

/** What a rejected promise threw, for status and body checks. */
const thrownBy = async (pending: Promise<unknown>): Promise<unknown> => {
  try {
    await pending;
  } catch (error) {
    return error;
  }
  throw new Error('Expected the call to throw');
};

describe('readByStudioLinkParam', () => {
  it('reads a bare uuid directly', async () => {
    const item = { id: ITEM_UUID, name: 'Late night' };
    const readById = readByIdFrom({ [ITEM_UUID]: item });
    const options = readOptions(
      { kind: 'id', id: ITEM_UUID },
      [FIRST_CANDIDATE_ID],
      readById,
    );
    await expect(readByStudioLinkParam(options)).resolves.toBe(item);
    expect(options.findCandidateIds).not.toHaveBeenCalled();
    expect(readById).toHaveBeenCalledTimes(1);
    expect(readById).toHaveBeenCalledWith(ITEM_UUID);
  });

  it('returns the single visible match', async () => {
    const item = { id: FIRST_CANDIDATE_ID, name: 'Late night' };
    const options = readOptions(
      codeParam('late-night'),
      [FIRST_CANDIDATE_ID],
      readByIdFrom({ [FIRST_CANDIDATE_ID]: item }),
    );
    await expect(readByStudioLinkParam(options)).resolves.toBe(item);
    expect(options.findCandidateIds).toHaveBeenCalledWith('052f33ca');
  });

  it('returns the single visible match when the slug is stale', async () => {
    const item = { id: FIRST_CANDIDATE_ID, name: 'New Name' };
    const options = readOptions(
      codeParam('old-name'),
      [FIRST_CANDIDATE_ID],
      readByIdFrom({ [FIRST_CANDIDATE_ID]: item }),
    );
    await expect(readByStudioLinkParam(options)).resolves.toBe(item);
  });

  it('skips a hidden candidate that shares the code', async () => {
    const visibleItem = { id: SECOND_CANDIDATE_ID, name: 'Late night' };
    const readById = readByIdFrom({
      [FIRST_CANDIDATE_ID]: new NotFoundException('Item not found'),
      [SECOND_CANDIDATE_ID]: visibleItem,
    });
    const options = readOptions(
      codeParam('late-night'),
      [FIRST_CANDIDATE_ID, SECOND_CANDIDATE_ID],
      readById,
    );
    await expect(readByStudioLinkParam(options)).resolves.toBe(visibleItem);
    expect(readById).toHaveBeenCalledTimes(2);
  });

  it('answers like a missing id when every candidate is hidden', async () => {
    const hiddenFailure = await thrownBy(
      readByStudioLinkParam(
        readOptions(
          codeParam('late-night'),
          [FIRST_CANDIDATE_ID, SECOND_CANDIDATE_ID],
          readByIdFrom({
            [FIRST_CANDIDATE_ID]: new NotFoundException('Item not found'),
            [SECOND_CANDIDATE_ID]: new NotFoundException('Item not found'),
          }),
        ),
      ),
    );
    const missingFailure = await thrownBy(
      readByStudioLinkParam(
        readOptions(codeParam('late-night'), [], readByIdFrom({})),
      ),
    );
    expect(hiddenFailure).toBeInstanceOf(NotFoundException);
    expect(missingFailure).toBeInstanceOf(NotFoundException);
    expect((hiddenFailure as HttpException).getResponse()).toEqual(
      (missingFailure as HttpException).getResponse(),
    );
    expect((hiddenFailure as HttpException).message).toBe(
      (missingFailure as HttpException).message,
    );
  });

  it('picks by slug among several visible matches', async () => {
    const lateNight = { id: FIRST_CANDIDATE_ID, name: 'Late night' };
    const earlyMorning = { id: SECOND_CANDIDATE_ID, name: 'Early morning' };
    const options = readOptions(
      codeParam('early-morning'),
      [FIRST_CANDIDATE_ID, SECOND_CANDIDATE_ID],
      readByIdFrom({
        [FIRST_CANDIDATE_ID]: lateNight,
        [SECOND_CANDIDATE_ID]: earlyMorning,
      }),
    );
    await expect(readByStudioLinkParam(options)).resolves.toBe(earlyMorning);
  });

  it('refuses with studio_link_ambiguous when the slug picks none', async () => {
    const failure = await thrownBy(
      readByStudioLinkParam(
        readOptions(
          codeParam('somewhere-else'),
          [FIRST_CANDIDATE_ID, SECOND_CANDIDATE_ID],
          readByIdFrom({
            [FIRST_CANDIDATE_ID]: {
              id: FIRST_CANDIDATE_ID,
              name: 'Late night',
            },
            [SECOND_CANDIDATE_ID]: {
              id: SECOND_CANDIDATE_ID,
              name: 'Early morning',
            },
          }),
        ),
      ),
    );
    expect(failure).toBeInstanceOf(HttpException);
    expect((failure as HttpException).getResponse()).toEqual(
      expect.objectContaining({
        statusCode: 404,
        code: 'studio_link_ambiguous',
      }),
    );
  });

  it('refuses with studio_link_ambiguous when two visible share the slug', async () => {
    const failure = await thrownBy(
      readByStudioLinkParam(
        readOptions(
          codeParam('late-night'),
          [FIRST_CANDIDATE_ID, SECOND_CANDIDATE_ID, THIRD_CANDIDATE_ID],
          readByIdFrom({
            [FIRST_CANDIDATE_ID]: {
              id: FIRST_CANDIDATE_ID,
              name: 'Late night',
            },
            [SECOND_CANDIDATE_ID]: {
              id: SECOND_CANDIDATE_ID,
              name: 'Late Night!',
            },
            [THIRD_CANDIDATE_ID]: {
              id: THIRD_CANDIDATE_ID,
              name: 'Early morning',
            },
          }),
        ),
      ),
    );
    expect((failure as HttpException).getResponse()).toEqual(
      expect.objectContaining({
        statusCode: 404,
        code: 'studio_link_ambiguous',
      }),
    );
  });

  it('rethrows the single visible 410', async () => {
    const withdrawn = studioError('studio_release_withdrawn');
    const failure = await thrownBy(
      readByStudioLinkParam(
        readOptions(
          codeParam('late-night'),
          [FIRST_CANDIDATE_ID, SECOND_CANDIDATE_ID],
          readByIdFrom({
            [FIRST_CANDIDATE_ID]: new NotFoundException('Item not found'),
            [SECOND_CANDIDATE_ID]: withdrawn,
          }),
        ),
      ),
    );
    expect(failure).toBe(withdrawn);
  });

  it('rethrows a non-HTTP error', async () => {
    const databaseFault = new Error('connection reset');
    const readById = readByIdFrom({
      [FIRST_CANDIDATE_ID]: databaseFault,
      [SECOND_CANDIDATE_ID]: { id: SECOND_CANDIDATE_ID, name: 'Late night' },
    });
    const failure = await thrownBy(
      readByStudioLinkParam(
        readOptions(
          codeParam('late-night'),
          [FIRST_CANDIDATE_ID, SECOND_CANDIDATE_ID],
          readById,
        ),
      ),
    );
    expect(failure).toBe(databaseFault);
    expect(readById).toHaveBeenCalledTimes(1);
  });
});

describe('findStudioLinkCandidateIds', () => {
  it('searches the primary-key range of the code, lowest first, capped at ten', async () => {
    const queryBuilder = {
      select: jest.fn(),
      where: jest.fn(),
      orderBy: jest.fn(),
      limit: jest.fn(),
      getRawMany: jest
        .fn()
        .mockResolvedValue([
          { id: FIRST_CANDIDATE_ID },
          { id: SECOND_CANDIDATE_ID },
        ]),
    };
    queryBuilder.select.mockReturnValue(queryBuilder);
    queryBuilder.where.mockReturnValue(queryBuilder);
    queryBuilder.orderBy.mockReturnValue(queryBuilder);
    queryBuilder.limit.mockReturnValue(queryBuilder);
    const repository = {
      createQueryBuilder: jest.fn().mockReturnValue(queryBuilder),
    };

    const candidateIds = await findStudioLinkCandidateIds(
      repository as unknown as Repository<{ id: string }>,
      '052f33ca',
    );

    expect(candidateIds).toEqual([FIRST_CANDIDATE_ID, SECOND_CANDIDATE_ID]);
    expect(repository.createQueryBuilder).toHaveBeenCalledWith('item');
    expect(queryBuilder.select).toHaveBeenCalledWith('item.id', 'id');
    expect(queryBuilder.where).toHaveBeenCalledWith(
      'item.id BETWEEN :lowestId AND :highestId',
      {
        lowestId: '052f33ca-0000-0000-0000-000000000000',
        highestId: '052f33ca-ffff-ffff-ffff-ffffffffffff',
      },
    );
    expect(queryBuilder.orderBy).toHaveBeenCalledWith('item.id', 'ASC');
    expect(queryBuilder.limit).toHaveBeenCalledWith(10);
    expect(STUDIO_LINK_CANDIDATE_LIMIT).toBe(10);
  });
});
