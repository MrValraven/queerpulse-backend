import { GUARDS_METADATA, HEADERS_METADATA } from '@nestjs/common/constants';
import { IS_PUBLIC_KEY } from '../auth/decorators/public.decorator';
import { ActiveMemberGuard } from '../auth/guards/active-member.guard';
import { OptionalJwtAuthGuard } from '../auth/guards/optional-jwt-auth.guard';
import { HousingGroupsController } from './housing-groups.controller';

/**
 * The housing group reads are for active members only: each carries
 * `ActiveMemberGuard`, none is `@Public()`, and each sends `private, no-store`
 * to the browser and the CDN alike, so no shared cache ever stores a member
 * response.
 */

const MEMBER_ONLY_READ_CACHE = 'private, no-store';

type HousingGroupsHandlerName = keyof HousingGroupsController;

const MEMBER_ONLY_GROUP_READS = [
  'listGroups',
  'getGroup',
  'listListings',
] as const satisfies readonly HousingGroupsHandlerName[];

function handlerOf(handlerName: HousingGroupsHandlerName): object {
  return Object.getOwnPropertyDescriptor(
    HousingGroupsController.prototype,
    handlerName,
  )?.value as object;
}

function declaredHeaders(
  handlerName: HousingGroupsHandlerName,
): Record<string, unknown> {
  const headers: Record<string, unknown> = {};
  const metadata = (Reflect.getMetadata(
    HEADERS_METADATA,
    handlerOf(handlerName),
  ) ?? []) as { name: string; value: unknown }[];
  for (const { name, value } of metadata) headers[name] = value;
  return headers;
}

function routeGuardsOf(handlerName: HousingGroupsHandlerName): unknown[] {
  return (Reflect.getMetadata(GUARDS_METADATA, handlerOf(handlerName)) ??
    []) as unknown[];
}

describe('HousingGroupsController members-only reads', () => {
  it.each(MEMBER_ONLY_GROUP_READS)('%s is not @Public()', (handlerName) => {
    expect(
      Reflect.getMetadata(IS_PUBLIC_KEY, handlerOf(handlerName)),
    ).toBeUndefined();
  });

  it.each(MEMBER_ONLY_GROUP_READS)(
    '%s is guarded by ActiveMemberGuard and drops the optional auth guard',
    (handlerName) => {
      expect(routeGuardsOf(handlerName)).toContain(ActiveMemberGuard);
      expect(routeGuardsOf(handlerName)).not.toContain(OptionalJwtAuthGuard);
    },
  );

  it.each(MEMBER_ONLY_GROUP_READS)(
    '%s sends private, no-store to the browser and the CDN',
    (handlerName) => {
      expect(declaredHeaders(handlerName)).toEqual({
        'Cache-Control': MEMBER_ONLY_READ_CACHE,
        'CDN-Cache-Control': MEMBER_ONLY_READ_CACHE,
      });
    },
  );

  it('keeps join-requests/mine open to any signed-in caller', () => {
    expect(
      Reflect.getMetadata(IS_PUBLIC_KEY, handlerOf('listMyJoinRequests')),
    ).toBeUndefined();
    expect(routeGuardsOf('listMyJoinRequests')).not.toContain(
      ActiveMemberGuard,
    );
  });
});
