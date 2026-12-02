import { CommissionInterestsController } from './commission-interests.controller';
import {
  COMMISSION_INTEREST_THROTTLE_LIMIT,
  COMMISSION_INTEREST_THROTTLE_TTL_SECONDS,
} from './culture.constants';

// @nestjs/throttler does not re-export `throttler.constants` from its package
// root; `@Throttle` writes `THROTTLER:LIMIT` and `THROTTLER:TTL` plus the
// throttler name onto the handler (see `community-badges.controller.spec.ts`).
const THROTTLER_LIMIT = 'THROTTLER:LIMIT';
const THROTTLER_TTL = 'THROTTLER:TTL';

describe('CommissionInterestsController route throttle (ENG-727)', () => {
  it('throttles commission interests per hour', () => {
    const create = Reflect.get(
      CommissionInterestsController.prototype,
      'create',
    ) as object;
    expect(Reflect.getMetadata(`${THROTTLER_LIMIT}default`, create)).toBe(
      COMMISSION_INTEREST_THROTTLE_LIMIT,
    );
    expect(Reflect.getMetadata(`${THROTTLER_TTL}default`, create)).toBe(
      COMMISSION_INTEREST_THROTTLE_TTL_SECONDS * 1000,
    );
  });
});
