import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateMembershipJoinRequestDto } from './dto/create-join-request.dto';
import { ListJoinRequestsQuery } from './dto/list-join-requests.query';

/**
 * `join_requests.source` is a free `varchar(64)` with no enum or allowlist, so
 * the signed-out Cinema "Request an invite" button can send
 * `source: 'cinema_landing'` with no backend change (`studio_landing` and
 * `studio_artist` are accepted the same way). It files no Cinema access
 * request: invite-time filing stays Studio only.
 */
describe('cinema_landing join request source', () => {
  const validJoinRequestBody = {
    name: 'Alex',
    email: 'alex@example.com',
    message: 'I would like to join.',
    ageAttested: true,
    termsVersion: '2026-01',
    heardFrom: 'A friend',
  };

  it('accepts cinema_landing as a join request source and as a queue filter', async () => {
    expect(
      await validate(
        plainToInstance(CreateMembershipJoinRequestDto, {
          ...validJoinRequestBody,
          source: 'cinema_landing',
        }),
      ),
    ).toEqual([]);
    expect(
      await validate(
        plainToInstance(ListJoinRequestsQuery, { source: 'cinema_landing' }),
      ),
    ).toEqual([]);
  });
});
