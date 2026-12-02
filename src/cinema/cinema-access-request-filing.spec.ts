import { EntityManager } from 'typeorm';
import {
  FILE_CINEMA_ACCESS_REQUEST_SQL,
  fileCinemaAccessRequestForInvite,
} from './cinema-access-request-filing';

describe('fileCinemaAccessRequestForInvite', () => {
  const INVITE_ID = 'fb100000-0000-4000-8000-000000000001';
  const USER_ID = 'fb100000-0000-4000-8000-000000000002';

  it('files the request from the cinema_landing join request in one statement', async () => {
    const query = jest
      .fn<Promise<unknown>, [string, unknown[]?]>()
      .mockResolvedValue(undefined);
    const manager = { query } as unknown as EntityManager;

    await fileCinemaAccessRequestForInvite(manager, INVITE_ID, USER_ID);

    expect(query.mock.calls).toEqual([
      [FILE_CINEMA_ACCESS_REQUEST_SQL, [INVITE_ID, USER_ID]],
    ]);
    expect(FILE_CINEMA_ACCESS_REQUEST_SQL).toContain(
      `"join_request"."source" = 'cinema_landing'`,
    );
    expect(FILE_CINEMA_ACCESS_REQUEST_SQL).toContain('"is_from_invite"');
    expect(FILE_CINEMA_ACCESS_REQUEST_SQL).toContain('"cinema_access_grants"');
    expect(FILE_CINEMA_ACCESS_REQUEST_SQL).toContain('HAVING count(*) > 0');
    expect(FILE_CINEMA_ACCESS_REQUEST_SQL).toContain(
      'ON CONFLICT ("user_id") DO NOTHING',
    );
  });
});
