import {
  CopySourceFacts,
  KEY_SCOPES,
  KEY_SCOPE_ORDER,
  KeyScope,
  KeyScopeBodyRule,
  KeyScopeServiceRule,
  KeyScopeSpec,
  ScopeCopyOptions,
  isKeyInScope,
  keyScopeOf,
  mintScopedKey,
} from './key-scopes';
import {
  HOMEPAGE_LANDING_SCOPED_KIND_SPEC,
  MEMBER_AVATAR_SCOPED_KIND_SPEC,
  PERSONA_SCOPED_KIND_SPEC,
  PUBLIC_COPY_SCOPED_KIND_SPEC,
  STUDIO_LANDING_SCOPED_KIND_SPEC,
  STUDIO_SCENE_SCOPED_KIND_SPEC,
  isPersonaScopedExtension,
  parseStorageKey,
  storageKeyOwnerId,
} from './storage-key';
import { UPLOAD_KIND_SPECS, UploadKindSpec } from './upload-kinds';

// Pins today's per-scope answers (start commit 5c0cf0e9). Every expected value
// below is a literal read off today's code, so a change to the table shows up
// here as a failing row.

const OWNER_USER_ID = '11111111-1111-4111-8111-111111111111';
const FIRST_RANDOM_SEGMENT = '22222222-2222-4222-8222-222222222222';
const SECOND_RANDOM_SEGMENT = '33333333-3333-4333-8333-333333333333';

const SAMPLE_EXTENSION_BY_SCOPE = {
  persona: '.jpg',
  'member-avatars': '.jpg',
  'studio-scene': '.jpg',
  'studio-landing': '.jpg',
  'homepage-landing': '.jpg',
  'public-copies': '.jpg',
  'vj-clips': '.mp4',
  'vj-thumbnails': '.webp',
  'vj-previews': '.webm',
} satisfies Record<KeyScope, string>;

const SAMPLE_PREFIX_BY_SCOPE = {
  persona: 'persona',
  'member-avatars': 'member-avatars',
  'studio-scene': 'studio-scene',
  'studio-landing': 'studio-landing',
  'homepage-landing': 'homepage-landing',
  'public-copies': 'public-copies',
  'vj-clips': 'vj-clips',
  'vj-thumbnails': 'vj-thumbnails',
  'vj-previews': 'vj-previews',
} satisfies Record<KeyScope, string>;

function sampleKeyOf(scope: KeyScope): string {
  return `${SAMPLE_PREFIX_BY_SCOPE[scope]}/${FIRST_RANDOM_SEGMENT}/${SECOND_RANDOM_SEGMENT}${SAMPLE_EXTENSION_BY_SCOPE[scope]}`;
}

function legacyKeyOf(prefix: string, extension: string): string {
  return `${prefix}/${OWNER_USER_ID}/${SECOND_RANDOM_SEGMENT}${extension}`;
}

/** The facts a caller computes from storage-key.ts for a copy source. */
function copySourceFactsOf(sourceKey: string): CopySourceFacts {
  return {
    sourceScope: keyScopeOf(sourceKey),
    parsedKindSpec: parseStorageKey(sourceKey),
    legacyOwnerUserId: storageKeyOwnerId(sourceKey),
    isImageExtension: isPersonaScopedExtension(
      sourceKey.slice(sourceKey.lastIndexOf('.')),
    ),
  };
}

describe('KEY_SCOPES', () => {
  it('lists every scope once, in the order parseStorageKey tried them', () => {
    expect(KEY_SCOPE_ORDER).toEqual([
      'persona',
      'member-avatars',
      'studio-scene',
      'studio-landing',
      'homepage-landing',
      'public-copies',
      'vj-clips',
      'vj-thumbnails',
      'vj-previews',
    ]);
    expect(new Set(Object.keys(KEY_SCOPES))).toEqual(new Set(KEY_SCOPE_ORDER));
    expect(Object.keys(KEY_SCOPES)).toHaveLength(KEY_SCOPE_ORDER.length);
  });

  describe.each(KEY_SCOPE_ORDER.map((scope) => [scope]))('%s', (scope) => {
    const sampleKey = sampleKeyOf(scope);

    it('has the prefix today mints', () => {
      expect(KEY_SCOPES[scope].prefix).toBe(SAMPLE_PREFIX_BY_SCOPE[scope]);
    });

    it('resolves its sample key to itself and no other scope matches it', () => {
      expect(keyScopeOf(sampleKey)).toBe(scope);
      expect(isKeyInScope(sampleKey, scope)).toBe(true);
      const otherMatchingScopes = KEY_SCOPE_ORDER.filter(
        (otherScope) =>
          otherScope !== scope &&
          KEY_SCOPES[otherScope].pattern.test(sampleKey),
      );
      expect(otherMatchingScopes).toEqual([]);
    });

    it('refuses a legacy owner shape, uppercase extension and traversal', () => {
      const legacyShapedKey = `${SAMPLE_PREFIX_BY_SCOPE[scope]}/not-a-uuid/${SECOND_RANDOM_SEGMENT}${SAMPLE_EXTENSION_BY_SCOPE[scope]}`;
      expect(keyScopeOf(legacyShapedKey)).toBeNull();
      expect(
        keyScopeOf(
          sampleKey.replace(/\.[a-z0-9]+$/, (extension) =>
            extension.toUpperCase(),
          ),
        ),
      ).toBeNull();
      expect(keyScopeOf(`../${sampleKey}`)).toBeNull();
      expect(keyScopeOf(`${sampleKey}/..`)).toBeNull();
    });

    it('answers parseStorageKey with its kindSpec', () => {
      expect(parseStorageKey(sampleKey)).toBe(KEY_SCOPES[scope].kindSpec);
    });

    it('mints a fresh key its own pattern accepts', () => {
      const mintedKey = mintScopedKey(scope, SAMPLE_EXTENSION_BY_SCOPE[scope]);
      expect(KEY_SCOPES[scope].pattern.test(mintedKey)).toBe(true);
      expect(keyScopeOf(mintedKey)).toBe(scope);
      expect(mintedKey).not.toBe(
        mintScopedKey(scope, SAMPLE_EXTENSION_BY_SCOPE[scope]),
      );
    });
  });

  it('answers null for values that are not strings', () => {
    expect(keyScopeOf(undefined)).toBeNull();
    expect(keyScopeOf(null)).toBeNull();
    expect(keyScopeOf(42)).toBeNull();
    expect(keyScopeOf({ key: sampleKeyOf('persona') })).toBeNull();
    expect(isKeyInScope(undefined, 'persona')).toBe(false);
    expect(isKeyInScope(['persona'], 'persona')).toBe(false);
  });

  it('answers null for a legacy key that names its uploader', () => {
    expect(keyScopeOf(legacyKeyOf('avatars', '.jpg'))).toBeNull();
    expect(keyScopeOf(legacyKeyOf('work', '.png'))).toBeNull();
  });

  it('accepts only image extensions on the six image scopes', () => {
    for (const scope of [
      'persona',
      'member-avatars',
      'studio-scene',
      'studio-landing',
      'homepage-landing',
      'public-copies',
    ] satisfies KeyScope[]) {
      for (const extension of ['.jpg', '.png', '.webp', '.gif']) {
        expect(
          isKeyInScope(
            `${SAMPLE_PREFIX_BY_SCOPE[scope]}/${FIRST_RANDOM_SEGMENT}/${SECOND_RANDOM_SEGMENT}${extension}`,
            scope,
          ),
        ).toBe(true);
      }
      expect(
        isKeyInScope(
          `${SAMPLE_PREFIX_BY_SCOPE[scope]}/${FIRST_RANDOM_SEGMENT}/${SECOND_RANDOM_SEGMENT}.pdf`,
          scope,
        ),
      ).toBe(false);
    }
  });

  it('accepts each VJ scope only with its own extensions', () => {
    const vjKey = (prefix: string, extension: string) =>
      `${prefix}/${FIRST_RANDOM_SEGMENT}/${SECOND_RANDOM_SEGMENT}${extension}`;
    expect(isKeyInScope(vjKey('vj-clips', '.mp4'), 'vj-clips')).toBe(true);
    expect(isKeyInScope(vjKey('vj-clips', '.webm'), 'vj-clips')).toBe(true);
    expect(isKeyInScope(vjKey('vj-clips', '.gif'), 'vj-clips')).toBe(true);
    expect(isKeyInScope(vjKey('vj-clips', '.jpg'), 'vj-clips')).toBe(false);
    expect(isKeyInScope(vjKey('vj-thumbnails', '.webp'), 'vj-thumbnails')).toBe(
      true,
    );
    expect(isKeyInScope(vjKey('vj-thumbnails', '.jpg'), 'vj-thumbnails')).toBe(
      false,
    );
    expect(isKeyInScope(vjKey('vj-previews', '.webm'), 'vj-previews')).toBe(
      true,
    );
    expect(isKeyInScope(vjKey('vj-previews', '.mp4'), 'vj-previews')).toBe(
      true,
    );
    expect(isKeyInScope(vjKey('vj-previews', '.gif'), 'vj-previews')).toBe(
      false,
    );
  });
});

describe('KEY_SCOPES kindSpec', () => {
  it.each<[KeyScope, UploadKindSpec]>([
    ['persona', PERSONA_SCOPED_KIND_SPEC],
    ['member-avatars', MEMBER_AVATAR_SCOPED_KIND_SPEC],
    ['studio-scene', STUDIO_SCENE_SCOPED_KIND_SPEC],
    ['studio-landing', STUDIO_LANDING_SCOPED_KIND_SPEC],
    ['homepage-landing', HOMEPAGE_LANDING_SCOPED_KIND_SPEC],
    ['public-copies', PUBLIC_COPY_SCOPED_KIND_SPEC],
    ['vj-clips', UPLOAD_KIND_SPECS.vj_clip],
    ['vj-thumbnails', UPLOAD_KIND_SPECS.vj_thumbnail],
    ['vj-previews', UPLOAD_KIND_SPECS.vj_preview],
  ])('%s is the same object storage-key.ts exports', (scope, expectedSpec) => {
    expect(KEY_SCOPES[scope].kindSpec).toBe(expectedSpec);
  });

  it.each<[KeyScope, number, boolean, boolean]>([
    ['persona', 10 * 1024 * 1024, false, false],
    ['member-avatars', UPLOAD_KIND_SPECS.avatar.maxBytes, false, false],
    ['studio-scene', 10 * 1024 * 1024, false, false],
    ['studio-landing', 10 * 1024 * 1024, false, true],
    ['homepage-landing', 10 * 1024 * 1024, false, true],
    ['public-copies', 10 * 1024 * 1024, false, true],
  ])(
    '%s keeps its read policy',
    (scope, maxBytes, requiresSession, signedOutReadable) => {
      expect(KEY_SCOPES[scope].kindSpec).toEqual({
        prefix: SAMPLE_PREFIX_BY_SCOPE[scope],
        maxBytes,
        requiresSession,
        signedOutReadable,
      });
    },
  );
});

describe('KEY_SCOPES rules', () => {
  it.each<
    [KeyScope, KeyScopeBodyRule, KeyScopeServiceRule, boolean, boolean, boolean]
  >([
    // scope, bodyRule, serviceRule, isServiceRefusalCoded, isServerMadeCopy, isRefusedAsOwnerCopySource
    [
      'persona',
      { kind: 'granted-handlers', grant: 'persona' },
      'already-stored',
      false,
      false,
      true,
    ],
    [
      'member-avatars',
      { kind: 'registry-owner' },
      'already-stored-or-registry-owner',
      true,
      false,
      true,
    ],
    [
      'studio-scene',
      { kind: 'granted-handlers', grant: 'studio-scene' },
      'already-stored',
      false,
      false,
      true,
    ],
    [
      'studio-landing',
      { kind: 'granted-handlers', grant: 'studio-landing' },
      'already-stored',
      false,
      true,
      true,
    ],
    [
      'homepage-landing',
      { kind: 'refused-everywhere' },
      'already-stored',
      false,
      true,
      true,
    ],
    [
      'public-copies',
      { kind: 'refused-everywhere' },
      'already-stored',
      false,
      true,
      true,
    ],
    [
      'vj-clips',
      { kind: 'granted-handlers', grant: 'vj' },
      'unchecked',
      false,
      false,
      true,
    ],
    [
      'vj-thumbnails',
      { kind: 'granted-handlers', grant: 'vj' },
      'unchecked',
      false,
      false,
      true,
    ],
    [
      'vj-previews',
      { kind: 'granted-handlers', grant: 'vj' },
      'unchecked',
      false,
      false,
      true,
    ],
  ])(
    '%s',
    (
      scope,
      bodyRule,
      serviceRule,
      isServiceRefusalCoded,
      isServerMadeCopy,
      isRefusedAsOwnerCopySource,
    ) => {
      const spec = KEY_SCOPES[scope];
      expect(spec.bodyRule).toEqual(bodyRule);
      expect(spec.serviceRule).toBe(serviceRule);
      expect(spec.isServiceRefusalCoded).toBe(isServiceRefusalCoded);
      expect(spec.isServerMadeCopy).toBe(isServerMadeCopy);
      expect(spec.isRefusedAsOwnerCopySource).toBe(isRefusedAsOwnerCopySource);
    },
  );
});

describe('KEY_SCOPES copyTarget', () => {
  it('copies into none of the VJ scopes', () => {
    expect(KEY_SCOPES['vj-clips'].copyTarget).toBeNull();
    expect(KEY_SCOPES['vj-thumbnails'].copyTarget).toBeNull();
    expect(KEY_SCOPES['vj-previews'].copyTarget).toBeNull();
  });

  type CopyTargetScope =
    | 'persona'
    | 'member-avatars'
    | 'studio-scene'
    | 'studio-landing'
    | 'homepage-landing'
    | 'public-copies';

  interface CopySourceRow {
    label: string;
    sourceKey: string;
    options: ScopeCopyOptions;
    expected: Record<CopyTargetScope, boolean>;
  }

  // Each row: whether today's `StorageService.copyObjectTo*Scope` accepts the
  // source (true) or throws `Invalid storage key` (false). Worked out by hand
  // from storage.service.ts at the start commit. The P3 round (F7) refuses a
  // session-gated source and a VJ key as a persona source, and a
  // session-gated source as a Studio scene or Studio landing source.
  const copySourceRows: CopySourceRow[] = [
    {
      label: 'legacy gathering-photo (requiresSession true)',
      sourceKey: legacyKeyOf('gathering-photos', '.jpg'),
      options: {},
      expected: {
        persona: false,
        'member-avatars': false,
        'studio-scene': false,
        'studio-landing': false,
        'homepage-landing': false,
        'public-copies': false,
      },
    },
    {
      label: 'legacy avatar',
      sourceKey: legacyKeyOf('avatars', '.jpg'),
      options: {},
      expected: {
        persona: true,
        'member-avatars': true,
        'studio-scene': true,
        'studio-landing': true,
        'homepage-landing': true,
        'public-copies': true,
      },
    },
    {
      label: 'legacy work-image',
      sourceKey: legacyKeyOf('work', '.png'),
      options: {},
      expected: {
        persona: true,
        'member-avatars': false,
        'studio-scene': true,
        'studio-landing': true,
        'homepage-landing': true,
        'public-copies': true,
      },
    },
    {
      label: 'legacy message-image (requiresSession true)',
      sourceKey: legacyKeyOf('message-images', '.jpg'),
      options: {},
      expected: {
        persona: false,
        'member-avatars': false,
        'studio-scene': false,
        'studio-landing': false,
        'homepage-landing': false,
        'public-copies': false,
      },
    },
    {
      label: 'member-avatars',
      sourceKey: sampleKeyOf('member-avatars'),
      options: {},
      expected: {
        persona: true,
        'member-avatars': false,
        'studio-scene': true,
        'studio-landing': false,
        'homepage-landing': true,
        'public-copies': true,
      },
    },
    {
      label: 'persona',
      sourceKey: sampleKeyOf('persona'),
      options: {},
      expected: {
        persona: false,
        'member-avatars': false,
        'studio-scene': false,
        'studio-landing': false,
        'homepage-landing': true,
        'public-copies': true,
      },
    },
    {
      label: 'persona with allowsSameScopeSource',
      sourceKey: sampleKeyOf('persona'),
      options: { allowsSameScopeSource: true },
      expected: {
        persona: true,
        'member-avatars': false,
        'studio-scene': false,
        'studio-landing': false,
        'homepage-landing': true,
        'public-copies': true,
      },
    },
    {
      label: 'studio-scene',
      sourceKey: sampleKeyOf('studio-scene'),
      options: {},
      expected: {
        persona: true,
        'member-avatars': false,
        'studio-scene': false,
        'studio-landing': false,
        'homepage-landing': false,
        'public-copies': true,
      },
    },
    {
      label: 'studio-landing',
      sourceKey: sampleKeyOf('studio-landing'),
      options: {},
      expected: {
        persona: true,
        'member-avatars': false,
        'studio-scene': false,
        'studio-landing': false,
        'homepage-landing': false,
        'public-copies': false,
      },
    },
    {
      label: 'homepage-landing',
      sourceKey: sampleKeyOf('homepage-landing'),
      options: {},
      expected: {
        persona: true,
        'member-avatars': false,
        'studio-scene': false,
        'studio-landing': false,
        'homepage-landing': false,
        'public-copies': false,
      },
    },
    {
      label: 'public-copies',
      sourceKey: sampleKeyOf('public-copies'),
      options: {},
      expected: {
        persona: false,
        'member-avatars': false,
        'studio-scene': false,
        'studio-landing': false,
        'homepage-landing': false,
        'public-copies': false,
      },
    },
    {
      label: 'vj-thumbnails .webp',
      sourceKey: sampleKeyOf('vj-thumbnails'),
      options: {},
      expected: {
        persona: false,
        'member-avatars': false,
        'studio-scene': false,
        'studio-landing': false,
        'homepage-landing': false,
        'public-copies': false,
      },
    },
    {
      label: 'non-image legacy (listing-menu .pdf)',
      sourceKey: legacyKeyOf('listing-menus', '.pdf'),
      options: {},
      expected: {
        persona: false,
        'member-avatars': false,
        'studio-scene': false,
        'studio-landing': false,
        'homepage-landing': false,
        'public-copies': false,
      },
    },
  ];

  const copyTargetScopes: CopyTargetScope[] = [
    'persona',
    'member-avatars',
    'studio-scene',
    'studio-landing',
    'homepage-landing',
    'public-copies',
  ];

  const copyMatrixCases = copySourceRows.flatMap((row) =>
    copyTargetScopes.map(
      (targetScope) =>
        [targetScope, row.label, row, row.expected[targetScope]] as const,
    ),
  );

  it.each(copyMatrixCases)(
    'into %s from %s',
    (targetScope, _label, row, isExpectedAccepted) => {
      const copyTarget = KEY_SCOPES[targetScope].copyTarget;
      expect(
        copyTarget.isAcceptedSource(
          copySourceFactsOf(row.sourceKey),
          row.options,
        ),
      ).toBe(isExpectedAccepted);
    },
  );

  it('reads allowsSameScopeSource only for a same-scope persona source', () => {
    const workImageFacts = copySourceFactsOf(legacyKeyOf('work', '.png'));
    expect(
      KEY_SCOPES.persona.copyTarget.isAcceptedSource(workImageFacts, {
        allowsSameScopeSource: false,
      }),
    ).toBe(true);
    // Read through the interface: a predicate that ignores the options
    // still answers the generic two argument call.
    const publicCopyTarget: KeyScopeSpec['copyTarget'] =
      KEY_SCOPES['public-copies'].copyTarget;
    expect(
      publicCopyTarget?.isAcceptedSource(
        copySourceFactsOf(sampleKeyOf('public-copies')),
        { allowsSameScopeSource: true },
      ),
    ).toBe(false);
  });
});

describe('KEY_SCOPES sweep', () => {
  it.each<[KeyScope, { column: string; table: string }[], boolean]>([
    ['persona', [], false],
    ['member-avatars', [], true],
    [
      'studio-scene',
      [{ column: 'cover_key', table: '"studio_scenes"' }],
      false,
    ],
    [
      'studio-landing',
      [{ column: 'image_key', table: '"studio_landing_photos"' }],
      false,
    ],
    [
      'homepage-landing',
      [
        { column: 'photo_key', table: '"landing_feature"' },
        { column: 'image_key', table: '"landing_feature"' },
      ],
      false,
    ],
    [
      'public-copies',
      [{ column: 'public_key', table: '"public_copies"' }],
      false,
    ],
    ['vj-clips', [], false],
    ['vj-thumbnails', [], false],
    ['vj-previews', [], false],
  ])('%s', (scope, expectedQueries, isRegistryForgottenOnDelete) => {
    const { sweep } = KEY_SCOPES[scope];
    expect(sweep.isRegistryForgottenOnDelete).toBe(isRegistryForgottenOnDelete);
    expect(sweep.referenceSql.map((query) => query.column)).toEqual(
      expectedQueries.map((query) => query.column),
    );
    sweep.referenceSql.forEach((query, index) => {
      expect(query.sql).toContain(expectedQueries[index]?.table ?? '');
      expect(query.sql).toContain('= ANY($1)');
      expect(query.sql).toContain(`"${query.column}"`);
    });
  });

  it('keeps the member homepage photo only while the profile exists', () => {
    const [memberPhotoQuery] =
      KEY_SCOPES['homepage-landing'].sweep.referenceSql;
    expect(memberPhotoQuery?.sql).toContain('JOIN "profiles"');
    expect(memberPhotoQuery?.sql).toContain(`lf."section" = 'member'`);
  });
});
