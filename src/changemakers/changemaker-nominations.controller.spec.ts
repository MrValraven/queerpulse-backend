import { ChangemakerNominationsController } from './changemaker-nominations.controller';
import {
  CHANGEMAKER_NOMINATION_THROTTLE_LIMIT,
  CHANGEMAKER_NOMINATION_THROTTLE_TTL_SECONDS,
} from './changemakers.constants';

// @nestjs/throttler does not re-export `throttler.constants` from its package
// root; `@Throttle` writes `THROTTLER:LIMIT` and `THROTTLER:TTL` plus the
// throttler name onto the handler (see `community-badges.controller.spec.ts`).
const THROTTLER_LIMIT = 'THROTTLER:LIMIT';
const THROTTLER_TTL = 'THROTTLER:TTL';

describe('ChangemakerNominationsController route throttle (ENG-720)', () => {
  it('throttles nominations per hour', () => {
    const create = Reflect.get(
      ChangemakerNominationsController.prototype,
      'create',
    ) as object;
    expect(Reflect.getMetadata(`${THROTTLER_LIMIT}default`, create)).toBe(
      CHANGEMAKER_NOMINATION_THROTTLE_LIMIT,
    );
    expect(Reflect.getMetadata(`${THROTTLER_TTL}default`, create)).toBe(
      CHANGEMAKER_NOMINATION_THROTTLE_TTL_SECONDS * 1000,
    );
  });
});
