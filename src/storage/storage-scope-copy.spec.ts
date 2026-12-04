import { ConfigService } from '@nestjs/config';
import { BadRequestException } from '@nestjs/common';
import { CopyObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { StorageService } from './storage.service';
import { KEY_SCOPES, KEY_SCOPE_ORDER, KeyScope } from './key-scopes';
import {
  isHomepageLandingScopedKey,
  isMemberAvatarKey,
  isMemberScopedKey,
  isPersonaScopedExtension,
  isPersonaScopedKey,
  isPublicCopyKey,
  isStudioLandingScopedKey,
  parseStorageKey,
  storageKeyOwnerId,
} from './storage-key';
import { UPLOAD_KIND_SPECS } from './upload-kinds';

// `StorageService.copyObjectToScope` answers every `copyObjectTo*Scope`
// delegate from the scope table. This suite runs each delegate and the
// generic method over the same source rows and checks both against the
// accepted-source rules the delegates carried before the table existed
// (written out below as `isAcceptedByPinnedRule`), with the P3 round (F7)
// refusal of session-gated and VJ sources for the persona, Studio scene and
// Studio landing scopes.

const BUCKET = 'queerpulse-prod';
const OWNER_ID = '11111111-2222-4333-8444-555555555555';
const RANDOM_SEGMENT = '66666666-7777-4888-9999-000000000000';
const OTHER_RANDOM_SEGMENT = '66666666-7777-4888-9999-000000000001';

const CONFIG_VALUES: Record<string, string> = {
  'storage.endpoint': 'https://storage.railway.app',
  'storage.region': 'auto',
  'storage.bucket': BUCKET,
  'storage.accessKey': 'test-access-key',
  'storage.secretKey': 'test-secret-key',
};

function buildService(): StorageService {
  const configService = {
    get: (key: string) => CONFIG_VALUES[key],
  } as unknown as ConfigService;
  return new StorageService(configService);
}

function ownedKey(prefix: string, extension: string): string {
  return `${prefix}/${OWNER_ID}/${RANDOM_SEGMENT}${extension}`;
}

function scopedKey(prefix: string, extension: string): string {
  return `${prefix}/${RANDOM_SEGMENT}/${OTHER_RANDOM_SEGMENT}${extension}`;
}

// The source rows the old per-scope specs pinned, plus one key of every
// scope.
const SOURCE_ROWS: readonly [label: string, sourceKey: string][] = [
  ['a legacy avatar', ownedKey('avatars', '.jpg')],
  ['a work image', ownedKey('work', '.jpg')],
  ['a story cover', ownedKey('story-covers', '.png')],
  ['a community cover', ownedKey('community-covers', '.jpg')],
  ['a DM image', ownedKey('message-images', '.jpg')],
  ['an event photo', ownedKey('gathering-photos', '.jpg')],
  ['a listing menu PDF', ownedKey('listing-menus', '.pdf')],
  ['an owner-free member avatar', scopedKey('member-avatars', '.png')],
  ['a persona-scoped image', scopedKey('persona', '.webp')],
  ['a scene-scoped cover', scopedKey('studio-scene', '.jpg')],
  ['a Studio landing copy', scopedKey('studio-landing', '.jpg')],
  ['a homepage landing copy', scopedKey('homepage-landing', '.jpg')],
  ['a public copy', scopedKey('public-copies', '.jpg')],
  ['a VJ clip', scopedKey('vj-clips', '.mp4')],
  ['a VJ thumbnail', scopedKey('vj-thumbnails', '.webp')],
  ['a VJ preview', scopedKey('vj-previews', '.webm')],
  ['a malformed avatar key', 'avatars/not-a-key.jpg'],
  ['a malformed work key', 'work/not-a-key.jpg'],
  ['an external URL', 'https://lh3.googleusercontent.com/a/photo.jpg'],
];

function extensionOf(sourceKey: string): string {
  return sourceKey.slice(sourceKey.lastIndexOf('.'));
}

function isMemberReadableKey(sourceKey: string): boolean {
  return parseStorageKey(sourceKey)?.requiresSession === false;
}

function isVjKey(sourceKey: string): boolean {
  return ['vj-clips/', 'vj-thumbnails/', 'vj-previews/'].some((prefix) =>
    sourceKey.startsWith(prefix),
  );
}

function isServerMadeCopyKey(sourceKey: string): boolean {
  return (
    isHomepageLandingScopedKey(sourceKey) ||
    isStudioLandingScopedKey(sourceKey) ||
    isPublicCopyKey(sourceKey)
  );
}

// The accepted-source rule each `copyObjectTo*Scope` method held before the
// scope table, condition for condition.
function isAcceptedByPinnedRule(
  scope: KeyScope,
  sourceKey: string,
  isSameScopeSourceAllowed: boolean,
): boolean {
  const isImageExtension = isPersonaScopedExtension(extensionOf(sourceKey));
  switch (scope) {
    case 'persona':
      return (
        parseStorageKey(sourceKey) !== null &&
        isMemberReadableKey(sourceKey) &&
        !isVjKey(sourceKey) &&
        !isPublicCopyKey(sourceKey) &&
        (!isPersonaScopedKey(sourceKey) || isSameScopeSourceAllowed) &&
        isImageExtension
      );
    case 'member-avatars':
      return (
        parseStorageKey(sourceKey) === UPLOAD_KIND_SPECS.avatar &&
        storageKeyOwnerId(sourceKey) !== null &&
        isImageExtension
      );
    case 'studio-scene':
      return (
        isMemberScopedKey(sourceKey) &&
        isMemberReadableKey(sourceKey) &&
        isImageExtension
      );
    case 'studio-landing':
      return (
        storageKeyOwnerId(sourceKey) !== null &&
        isMemberReadableKey(sourceKey) &&
        isImageExtension
      );
    case 'homepage-landing':
      return (
        (storageKeyOwnerId(sourceKey) !== null ||
          isMemberAvatarKey(sourceKey) ||
          isPersonaScopedKey(sourceKey)) &&
        !isServerMadeCopyKey(sourceKey) &&
        parseStorageKey(sourceKey)?.requiresSession === false &&
        isImageExtension
      );
    case 'public-copies':
      return (
        parseStorageKey(sourceKey)?.requiresSession === false &&
        !isServerMadeCopyKey(sourceKey) &&
        isImageExtension
      );
    default:
      return false;
  }
}

interface ScopeDelegateCase {
  scope: KeyScope;
  isSameScopeSourceAllowed: boolean;
  callDelegate: (service: StorageService, sourceKey: string) => Promise<string>;
}

const SCOPE_DELEGATE_CASES: readonly ScopeDelegateCase[] = [
  {
    scope: 'persona',
    isSameScopeSourceAllowed: false,
    callDelegate: (service, sourceKey) =>
      service.copyObjectToPersonaScope(sourceKey),
  },
  {
    scope: 'persona',
    isSameScopeSourceAllowed: true,
    callDelegate: (service, sourceKey) =>
      service.copyObjectToPersonaScope(sourceKey, {
        allowsPersonaScopedSource: true,
      }),
  },
  {
    scope: 'member-avatars',
    isSameScopeSourceAllowed: false,
    callDelegate: (service, sourceKey) =>
      service.copyObjectToMemberAvatarScope(sourceKey),
  },
  {
    scope: 'studio-scene',
    isSameScopeSourceAllowed: false,
    callDelegate: (service, sourceKey) =>
      service.copyObjectToStudioSceneScope(sourceKey),
  },
  {
    scope: 'studio-landing',
    isSameScopeSourceAllowed: false,
    callDelegate: (service, sourceKey) =>
      service.copyObjectToStudioLandingScope(sourceKey),
  },
  {
    scope: 'homepage-landing',
    isSameScopeSourceAllowed: false,
    callDelegate: (service, sourceKey) =>
      service.copyObjectToHomepageLandingScope(sourceKey),
  },
  {
    scope: 'public-copies',
    isSameScopeSourceAllowed: false,
    callDelegate: (service, sourceKey) =>
      service.copyObjectToPublicCopyScope(sourceKey),
  },
];

type CopyAnswer = { isRefused: true } | { isRefused: false; key: string };

async function answerOf(copy: Promise<string>): Promise<CopyAnswer> {
  try {
    return { isRefused: false, key: await copy };
  } catch (error) {
    expect(error).toEqual(new BadRequestException('Invalid storage key'));
    return { isRefused: true };
  }
}

describe('StorageService scope copies', () => {
  let send: jest.SpiedFunction<S3Client['send']>;

  beforeEach(() => {
    send = jest
      .spyOn(S3Client.prototype, 'send')
      .mockResolvedValue({} as never);
  });

  afterEach(() => {
    send.mockRestore();
  });

  it('gives every scope with a copy target a delegate in this suite', () => {
    const scopesWithCopyTarget = KEY_SCOPE_ORDER.filter(
      (scope) => KEY_SCOPES[scope].copyTarget !== null,
    );
    const scopesWithDelegate = [
      ...new Set(
        SCOPE_DELEGATE_CASES.map((delegateCase) => delegateCase.scope),
      ),
    ];
    expect(scopesWithDelegate.sort()).toEqual([...scopesWithCopyTarget].sort());
  });

  describe.each(
    SCOPE_DELEGATE_CASES.map(
      (delegateCase) =>
        [
          `${delegateCase.scope}${delegateCase.isSameScopeSourceAllowed ? ' (same scope allowed)' : ''}`,
          delegateCase,
        ] as const,
    ),
  )('%s', (_scopeLabel, delegateCase) => {
    it.each(SOURCE_ROWS)(
      'answers %s the same through the delegate and copyObjectToScope',
      async (_sourceLabel, sourceKey) => {
        const service = buildService();
        const isExpectedAccepted = isAcceptedByPinnedRule(
          delegateCase.scope,
          sourceKey,
          delegateCase.isSameScopeSourceAllowed,
        );
        const scopePattern = KEY_SCOPES[delegateCase.scope].pattern;

        const delegateAnswer = await answerOf(
          delegateCase.callDelegate(service, sourceKey),
        );
        const scopeAnswer = await answerOf(
          service.copyObjectToScope(delegateCase.scope, sourceKey, {
            allowsSameScopeSource: delegateCase.isSameScopeSourceAllowed,
          }),
        );

        expect(delegateAnswer.isRefused).toBe(!isExpectedAccepted);
        expect(scopeAnswer.isRefused).toBe(!isExpectedAccepted);
        if (!isExpectedAccepted) {
          expect(send).not.toHaveBeenCalled();
          return;
        }
        for (const answer of [delegateAnswer, scopeAnswer]) {
          if (answer.isRefused) {
            throw new Error('an accepted source was refused');
          }
          expect(answer.key).toMatch(scopePattern);
          expect(extensionOf(answer.key)).toBe(extensionOf(sourceKey));
          expect(answer.key).not.toContain(OWNER_ID);
        }
        expect(send).toHaveBeenCalledTimes(2);
        const copiedKeys = send.mock.calls.map((call) => {
          const [command] = call as unknown as [CopyObjectCommand];
          expect(command).toBeInstanceOf(CopyObjectCommand);
          expect(command.input.Bucket).toBe(BUCKET);
          expect(command.input.CopySource).toBe(`${BUCKET}/${sourceKey}`);
          return command.input.Key;
        });
        expect(copiedKeys).toEqual([
          delegateAnswer.isRefused ? undefined : delegateAnswer.key,
          scopeAnswer.isRefused ? undefined : scopeAnswer.key,
        ]);
      },
    );
  });

  it.each(
    KEY_SCOPE_ORDER.filter((scope) => KEY_SCOPES[scope].copyTarget === null),
  )('refuses every source for %s, which has no copy target', async (scope) => {
    for (const [, sourceKey] of SOURCE_ROWS) {
      await expect(
        buildService().copyObjectToScope(scope, sourceKey),
      ).rejects.toThrow(new BadRequestException('Invalid storage key'));
    }
    expect(send).not.toHaveBeenCalled();
  });

  describe('copyObjectToOwner', () => {
    // F8: a VJ key names no owner either, so its copy is refused like
    // every other scope's.
    it.each([
      ['a VJ clip', scopedKey('vj-clips', '.mp4')],
      ['a VJ thumbnail', scopedKey('vj-thumbnails', '.webp')],
      ['a VJ preview', scopedKey('vj-previews', '.webm')],
    ])('refuses %s', async (_label, sourceKey) => {
      await expect(
        buildService().copyObjectToOwner(sourceKey, OWNER_ID),
      ).rejects.toThrow(new BadRequestException('Invalid storage key'));
      expect(send).not.toHaveBeenCalled();
    });

    it.each(
      KEY_SCOPE_ORDER.filter((scope) => !scope.startsWith('vj-')).map(
        (scope) => [scope, scopedKey(KEY_SCOPES[scope].prefix, '.jpg')],
      ),
    )('refuses a %s key', async (_scope, sourceKey) => {
      await expect(
        buildService().copyObjectToOwner(sourceKey, OWNER_ID),
      ).rejects.toThrow(new BadRequestException('Invalid storage key'));
      expect(send).not.toHaveBeenCalled();
    });

    it('marks every scope as a refused owner copy source', () => {
      for (const scope of KEY_SCOPE_ORDER) {
        expect(KEY_SCOPES[scope].isRefusedAsOwnerCopySource).toBe(true);
      }
    });

    it('still copies a legacy member key under the owner given', async () => {
      const sourceKey = ownedKey('work', '.jpg');
      const otherOwnerId = '22222222-3333-4444-8555-666666666666';
      const key = await buildService().copyObjectToOwner(
        sourceKey,
        otherOwnerId,
      );
      expect(key.startsWith(`work/${otherOwnerId}/`)).toBe(true);
    });
  });
});
