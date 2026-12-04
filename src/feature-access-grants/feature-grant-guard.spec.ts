import {
  ExecutionContext,
  ForbiddenException,
  HttpException,
  Injectable,
} from '@nestjs/common';
import {
  PARAMTYPES_METADATA,
  SELF_DECLARED_DEPS_METADATA,
} from '@nestjs/common/constants';
import { GrantHolderCheck, grantGuard } from './feature-grant-guard';

class SampleAccessService implements GrantHolderCheck {
  hasAccess(_userId: string): Promise<boolean> {
    return Promise.resolve(false);
  }
}

@Injectable()
class SampleAccessGuard extends grantGuard(
  SampleAccessService,
  () =>
    new ForbiddenException({
      statusCode: 403,
      code: 'sample_access_required',
    }),
) {}

const contextFor = (user: { userId: string } | undefined): ExecutionContext =>
  ({
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  }) as unknown as ExecutionContext;

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return ((error as HttpException).getResponse() as { code?: string }).code;
  }
}

describe('grantGuard', () => {
  let hasAccess: jest.Mock<Promise<boolean>, [string]>;
  let guard: SampleAccessGuard;

  beforeEach(() => {
    hasAccess = jest.fn<Promise<boolean>, [string]>().mockResolvedValue(true);
    const access: GrantHolderCheck = { hasAccess };
    guard = new SampleAccessGuard(access);
  });

  it('passes a member holding the grant', async () => {
    await expect(
      guard.canActivate(contextFor({ userId: 'member-1' })),
    ).resolves.toBe(true);
    expect(hasAccess).toHaveBeenCalledWith('member-1');
  });

  it('refuses a member without the grant with the feature refusal', async () => {
    hasAccess.mockResolvedValue(false);
    expect(
      await codeOf(guard.canActivate(contextFor({ userId: 'member-1' }))),
    ).toBe('sample_access_required');
  });

  it('refuses a request with no signed in member without reading a grant', async () => {
    expect(await codeOf(guard.canActivate(contextFor(undefined)))).toBe(
      'sample_access_required',
    );
    expect(hasAccess).not.toHaveBeenCalled();
  });

  it('asks Nest for the access service through the constructor types alone', () => {
    expect(Reflect.getMetadata(PARAMTYPES_METADATA, SampleAccessGuard)).toEqual(
      [SampleAccessService],
    );
    expect(
      Reflect.getMetadata(SELF_DECLARED_DEPS_METADATA, SampleAccessGuard),
    ).toBeUndefined();
  });

  it('builds a separate class for each feature', () => {
    const OtherGuard = grantGuard(
      SampleAccessService,
      () => new ForbiddenException(),
    );
    expect(OtherGuard).not.toBe(Object.getPrototypeOf(SampleAccessGuard));
  });
});
