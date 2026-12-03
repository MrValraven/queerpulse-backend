import {
  GUARDS_METADATA,
  HEADERS_METADATA,
  INTERCEPTORS_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';
import { IS_PUBLIC_KEY } from '../auth/decorators/public.decorator';
import { ActiveMemberGuard } from '../auth/guards/active-member.guard';
import { OptionalJwtAuthGuard } from '../auth/guards/optional-jwt-auth.guard';
import { DirectoryController } from './directory.controller';

/**
 * The directory is for active members only. Every read is guarded by the
 * class-level `ActiveMemberGuard`, none is `@Public()`, and every read sends
 * `private, no-store` to the browser and the CDN alike, so no shared cache
 * ever stores a member response.
 */

const MEMBER_ONLY_READ_CACHE = 'private, no-store';

type DirectoryHandlerName = keyof DirectoryController;

const MEMBER_ONLY_READS = [
  'listPartnerSpaces',
  'listDirectoryPartners',
  'listAttributeVocabulary',
  'listDirectory',
  'listSafeSpaces',
  'getSafeSpace',
  'listByMember',
  'listAdultDirectory',
  'getDirectoryListing',
  'listReviews',
] as const satisfies readonly DirectoryHandlerName[];

function handlerOf(handlerName: DirectoryHandlerName): object {
  return Object.getOwnPropertyDescriptor(
    DirectoryController.prototype,
    handlerName,
  )?.value as object;
}

function declaredHeaders(
  handlerName: DirectoryHandlerName,
): Record<string, unknown> {
  const headers: Record<string, unknown> = {};
  const metadata = (Reflect.getMetadata(
    HEADERS_METADATA,
    handlerOf(handlerName),
  ) ?? []) as { name: string; value: unknown }[];
  for (const { name, value } of metadata) headers[name] = value;
  return headers;
}

describe('DirectoryController members-only reads', () => {
  it('guards the whole controller with ActiveMemberGuard', () => {
    const classGuards = (Reflect.getMetadata(
      GUARDS_METADATA,
      DirectoryController,
    ) ?? []) as unknown[];
    expect(classGuards).toContain(ActiveMemberGuard);
  });

  it.each(MEMBER_ONLY_READS)('%s is not @Public()', (handlerName) => {
    expect(
      Reflect.getMetadata(IS_PUBLIC_KEY, handlerOf(handlerName)),
    ).toBeUndefined();
  });

  it.each(MEMBER_ONLY_READS)(
    '%s sends private, no-store to the browser and the CDN',
    (handlerName) => {
      expect(declaredHeaders(handlerName)).toEqual({
        'Cache-Control': MEMBER_ONLY_READ_CACHE,
        'CDN-Cache-Control': MEMBER_ONLY_READ_CACHE,
      });
    },
  );

  it.each(MEMBER_ONLY_READS)(
    '%s carries no anonymous cache interceptor and no optional auth guard',
    (handlerName) => {
      expect(
        Reflect.getMetadata(INTERCEPTORS_METADATA, handlerOf(handlerName)),
      ).toBeUndefined();
      const routeGuards = (Reflect.getMetadata(
        GUARDS_METADATA,
        handlerOf(handlerName),
      ) ?? []) as unknown[];
      expect(routeGuards).not.toContain(OptionalJwtAuthGuard);
    },
  );

  it('serves the attribute vocabulary at attributes', () => {
    expect(
      Reflect.getMetadata(PATH_METADATA, handlerOf('listAttributeVocabulary')),
    ).toBe('attributes');
  });

  it('no longer serves the tag vocabulary', () => {
    expect(
      Object.getOwnPropertyNames(DirectoryController.prototype),
    ).not.toContain('listTagVocabulary');
  });

  it('serves the directory partners at partners', () => {
    expect(
      Reflect.getMetadata(PATH_METADATA, handlerOf('listDirectoryPartners')),
    ).toBe('partners');
  });

  it('declares partners above the :slug detail route', () => {
    const handlerNames = Object.getOwnPropertyNames(
      DirectoryController.prototype,
    );
    expect(handlerNames.indexOf('listDirectoryPartners')).toBeGreaterThan(-1);
    expect(handlerNames.indexOf('listDirectoryPartners')).toBeLessThan(
      handlerNames.indexOf('getDirectoryListing'),
    );
  });
});
