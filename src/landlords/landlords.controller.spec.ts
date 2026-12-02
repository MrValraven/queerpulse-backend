import {
  LANDLORD_INTRO_THROTTLE_LIMIT,
  LANDLORD_INTRO_THROTTLE_TTL_SECONDS,
  LANDLORD_SUGGESTION_THROTTLE_LIMIT,
  LANDLORD_SUGGESTION_THROTTLE_TTL_SECONDS,
} from './landlords.constants';
import { LandlordsController } from './landlords.controller';

// @nestjs/throttler does not re-export `throttler.constants` from its package
// root; `@Throttle` writes `THROTTLER:LIMIT` and `THROTTLER:TTL` plus the
// throttler name onto the handler (see `community-badges.controller.spec.ts`).
const THROTTLER_LIMIT = 'THROTTLER:LIMIT';
const THROTTLER_TTL = 'THROTTLER:TTL';

function handlerOf(handlerName: string): object {
  return Reflect.get(LandlordsController.prototype, handlerName) as object;
}

describe('LandlordsController route throttles (ENG-720)', () => {
  it('throttles landlord suggestions per hour', () => {
    const suggest = handlerOf('suggest');
    expect(Reflect.getMetadata(`${THROTTLER_LIMIT}default`, suggest)).toBe(
      LANDLORD_SUGGESTION_THROTTLE_LIMIT,
    );
    expect(Reflect.getMetadata(`${THROTTLER_TTL}default`, suggest)).toBe(
      LANDLORD_SUGGESTION_THROTTLE_TTL_SECONDS * 1000,
    );
  });

  it('throttles landlord intro requests per hour', () => {
    const introRequest = handlerOf('introRequest');
    expect(Reflect.getMetadata(`${THROTTLER_LIMIT}default`, introRequest)).toBe(
      LANDLORD_INTRO_THROTTLE_LIMIT,
    );
    expect(Reflect.getMetadata(`${THROTTLER_TTL}default`, introRequest)).toBe(
      LANDLORD_INTRO_THROTTLE_TTL_SECONDS * 1000,
    );
  });
});
