import { Repository } from 'typeorm';
import { User } from '../users/entities/user.entity';
import {
  AFFIRMING_PLEDGE_ACCOUNT_NOT_FOUND_CODE,
  AffirmingPledgeService,
} from './affirming-pledge.service';

describe('AffirmingPledgeService', () => {
  let users: jest.Mocked<Pick<Repository<User>, 'findOne' | 'update'>>;
  let service: AffirmingPledgeService;

  beforeEach(() => {
    users = {
      findOne: jest.fn(),
      update: jest.fn(),
    };
    service = new AffirmingPledgeService(users as unknown as Repository<User>);
  });

  it('answers 404 AFFIRMING_PLEDGE_ACCOUNT_NOT_FOUND on the read when the caller account is gone', async () => {
    users.findOne.mockResolvedValue(null);
    await expect(service.getStatus('gone-user')).rejects.toMatchObject({
      status: 404,
      response: { code: AFFIRMING_PLEDGE_ACCOUNT_NOT_FOUND_CODE },
    });
  });

  it('answers 404 AFFIRMING_PLEDGE_ACCOUNT_NOT_FOUND on accept and writes nothing', async () => {
    users.findOne.mockResolvedValue(null);
    await expect(service.accept('gone-user')).rejects.toMatchObject({
      status: 404,
      response: { code: AFFIRMING_PLEDGE_ACCOUNT_NOT_FOUND_CODE },
    });
    expect(users.update).not.toHaveBeenCalled();
  });

  it('names the code the frontend maps', () => {
    expect(AFFIRMING_PLEDGE_ACCOUNT_NOT_FOUND_CODE).toBe(
      'AFFIRMING_PLEDGE_ACCOUNT_NOT_FOUND',
    );
  });
});
