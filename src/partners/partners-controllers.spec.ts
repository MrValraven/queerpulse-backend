import { GUARDS_METADATA } from '@nestjs/common/constants';
import { NotRestrictedGuard } from '../auth/guards/not-restricted.guard';
import { PartnerOwnerController } from './partner-owner.controller';
import {
  PARTNER_APPLICATION_THROTTLE_LIMIT,
  PARTNER_APPLICATION_THROTTLE_TTL_SECONDS,
} from './partners.constants';
import { PartnerApplicationsController } from './partners.controller';

// @nestjs/throttler does not re-export `throttler.constants` from its package
// root; `@Throttle` writes `THROTTLER:LIMIT` and `THROTTLER:TTL` plus the
// throttler name onto the handler (see `community-badges.controller.spec.ts`).
const THROTTLER_LIMIT = 'THROTTLER:LIMIT';
const THROTTLER_TTL = 'THROTTLER:TTL';

function handlerOf(
  controller: { prototype: object },
  handlerName: string,
): object {
  return Reflect.get(controller.prototype, handlerName) as object;
}

describe('Partner controller route metadata', () => {
  it('refuses a restricted member editing a public partner page (SEC-148)', () => {
    expect(
      Reflect.getMetadata(
        GUARDS_METADATA,
        handlerOf(PartnerOwnerController, 'updateMine'),
      ),
    ).toEqual([NotRestrictedGuard]);
  });

  it('leaves the owner read open to a restricted member', () => {
    expect(
      Reflect.getMetadata(
        GUARDS_METADATA,
        handlerOf(PartnerOwnerController, 'listMine'),
      ),
    ).toBeUndefined();
  });

  it('throttles partner applications per hour (ENG-720)', () => {
    const submit = handlerOf(PartnerApplicationsController, 'submit');
    expect(Reflect.getMetadata(`${THROTTLER_LIMIT}default`, submit)).toBe(
      PARTNER_APPLICATION_THROTTLE_LIMIT,
    );
    expect(Reflect.getMetadata(`${THROTTLER_TTL}default`, submit)).toBe(
      PARTNER_APPLICATION_THROTTLE_TTL_SECONDS * 1000,
    );
  });
});
