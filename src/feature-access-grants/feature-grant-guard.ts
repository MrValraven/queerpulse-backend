import {
  CanActivate,
  ExecutionContext,
  HttpException,
  Injectable,
  Type,
} from '@nestjs/common';
import { PARAMTYPES_METADATA } from '@nestjs/common/constants';
import { CurrentUserData } from '../auth/decorators/current-user.decorator';

/** What the guard reads: the feature's access service. */
export interface GrantHolderCheck {
  hasAccess(userId: string): Promise<boolean>;
}

export interface GrantGuard extends CanActivate {
  canActivate(context: ExecutionContext): Promise<boolean>;
}

export type GrantGuardClass = new (access: GrantHolderCheck) => GrantGuard;

/**
 * Builds a feature's grant guard class, the `AuthGuard('jwt')` idiom: the
 * feature declares `@Injectable() class XAccessGuard extends grantGuard(...)
 * {}` and binds it with `@UseGuards`. The guard passes a member holding the
 * grant and throws `refuse()` for everyone else, a request with no signed in
 * member included (that one reads no grant). One indexed read per request, so
 * a revoked grant stops new requests at once.
 *
 * Nest injects `accessServiceToken` through the constructor parameter types
 * recorded on the class. They are written here directly (no `@Inject`), so
 * module wiring checks that read constructor types see the service class.
 */
export function grantGuard(
  accessServiceToken: Type<GrantHolderCheck>,
  refuse: () => HttpException,
): GrantGuardClass {
  @Injectable()
  class FeatureGrantGuard implements GrantGuard {
    constructor(private readonly access: GrantHolderCheck) {}

    async canActivate(context: ExecutionContext): Promise<boolean> {
      const { user } = context
        .switchToHttp()
        .getRequest<{ user?: CurrentUserData }>();
      if (!user || !(await this.access.hasAccess(user.userId))) {
        throw refuse();
      }
      return true;
    }
  }
  Reflect.defineMetadata(
    PARAMTYPES_METADATA,
    [accessServiceToken],
    FeatureGrantGuard,
  );
  return FeatureGrantGuard;
}
