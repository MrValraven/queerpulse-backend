import type { EntityMetadata, EntityTarget, ObjectLiteral } from 'typeorm';
import { MEDIA_REFERENCE_SOURCES } from '../media-references/media-reference-sources';
import {
  buildCountStatement,
  buildForumPhotoAvatarCountStatement,
  buildForumPhotoHeldKeysStatement,
  buildSwapStatement,
  findUncoveredReferenceFields,
  formatRekeySummary,
  parseRekeyArguments,
  redactStorageKey,
  REKEY_EXCLUDED_FIELDS,
  REKEY_FORUM_PHOTO_COLUMNS,
  REKEY_SWAP_COLUMNS,
  resolveRekeySwapPlan,
  runRekeyApply,
  runRekeyDeleteOld,
  runRekeyDryRun,
  swapReferencesInTransaction,
  type RekeyPorts,
  type RekeySwapPlan,
  type ResolvedSwapColumn,
  type SwapOutcome,
} from './member-avatar-rekey';

const OWNER_ID = '11111111-2222-4333-8444-555555555555';
const LEGACY_KEY = `avatars/${OWNER_ID}/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.jpg`;
const SECOND_LEGACY_KEY = `avatars/${OWNER_ID}/bbbbbbbb-cccc-4ddd-8eee-ffffffffffff.png`;
const THIRD_LEGACY_KEY = `avatars/${OWNER_ID}/cccccccc-dddd-4eee-8fff-000000000000.webp`;
const NEW_KEY =
  'member-avatars/99999999-8888-4777-8666-555555555555/44444444-3333-4222-8111-000000000000.jpg';
const OTHER_NEW_KEY =
  'member-avatars/12121212-3434-4565-8787-909090909090/abababab-cdcd-4efe-8a0a-b1b1b1b1b1b1.jpg';

function emptyOutcome(): SwapOutcome {
  return {
    changedRowCountByField: new Map(),
    copiedCropCount: 0,
    bumpedPersonaCount: 0,
  };
}

function createPorts(overrides: Partial<RekeyPorts> = {}): {
  ports: jest.Mocked<RekeyPorts>;
  outputLines: string[];
} {
  const outputLines: string[] = [];
  const ports = {
    log: jest.fn((line: string) => {
      outputLines.push(line);
    }),
    warn: jest.fn((line: string) => {
      outputLines.push(line);
    }),
    listLegacyAvatarObjectKeys: jest.fn().mockResolvedValue([LEGACY_KEY]),
    listPendingLegacyKeys: jest.fn().mockResolvedValue([]),
    countUnlinkedPersonaMemberScopedReferences: jest.fn().mockResolvedValue(0),
    findRegisteredKeys: jest.fn().mockResolvedValue(new Map()),
    objectExists: jest.fn().mockResolvedValue(true),
    copyToMemberAvatarScope: jest.fn().mockResolvedValue(NEW_KEY),
    findExistingUserIds: jest.fn().mockResolvedValue(new Set([OWNER_ID])),
    registerCopy: jest
      .fn()
      .mockImplementation(({ newKey }: { newKey: string }) =>
        Promise.resolve(newKey),
      ),
    forgetRegistration: jest.fn().mockResolvedValue(undefined),
    swapReferences: jest.fn().mockResolvedValue(emptyOutcome()),
    countReferenceRows: jest.fn().mockResolvedValue(new Map()),
    areUnreferenced: jest
      .fn()
      .mockResolvedValue({ isDegraded: false, unreferencedKeys: new Set() }),
    countForumPhotoAvatarReferences: jest.fn().mockResolvedValue(0),
    findForumPhotoHeldKeys: jest.fn().mockResolvedValue(new Set()),
    deleteObject: jest.fn().mockResolvedValue(undefined),
    clearLegacyKey: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  } as jest.Mocked<RekeyPorts>;
  return { ports, outputLines };
}

describe('parseRekeyArguments', () => {
  it('defaults to a dry run', () => {
    expect(parseRekeyArguments([])).toEqual({
      mode: 'dry-run',
      errorMessage: null,
    });
  });

  it('reads --apply and --delete-old, with or without a bare --', () => {
    expect(parseRekeyArguments(['--apply']).mode).toBe('apply');
    expect(parseRekeyArguments(['--', '--delete-old']).mode).toBe('delete-old');
  });

  it('refuses --apply and --delete-old in one run', () => {
    const parsed = parseRekeyArguments(['--apply', '--delete-old']);
    expect(parsed.mode).toBeNull();
    expect(parsed.errorMessage).toMatch(/run separately/);
  });

  it('refuses an unknown flag so a typo never falls back to a dry run', () => {
    expect(parseRekeyArguments(['--aply']).mode).toBeNull();
  });
});

describe('reference coverage tripwire', () => {
  const sourceFields = MEDIA_REFERENCE_SOURCES.map((source) => source.field);

  it('puts every MEDIA_REFERENCE_SOURCES field in the swap table or the exclusion list', () => {
    expect(findUncoveredReferenceFields(sourceFields)).toEqual([]);
  });

  it('never lists a field both as swapped and as excluded', () => {
    const excludedFields = new Set(
      REKEY_EXCLUDED_FIELDS.map((excluded) => excluded.field),
    );
    expect(
      REKEY_SWAP_COLUMNS.filter((column) => excludedFields.has(column.field)),
    ).toEqual([]);
  });

  it('names a real source for every swap column marked as a source', () => {
    const knownFields = new Set(sourceFields);
    expect(
      REKEY_SWAP_COLUMNS.filter(
        (column) =>
          column.coverage === 'source' && !knownFields.has(column.field),
      ).map((column) => column.field),
    ).toEqual([]);
  });

  it('gives every exclusion a reason', () => {
    for (const excluded of REKEY_EXCLUDED_FIELDS) {
      expect(excluded.reason.length).toBeGreaterThan(0);
    }
  });

  it('never swaps a forum photo column to the avatar key (SEC-170)', () => {
    const forumFields = ['ForumPost.image', 'ForumPostPhoto.storageKey'];
    expect(REKEY_FORUM_PHOTO_COLUMNS.map((column) => column.field)).toEqual(
      forumFields,
    );
    expect(
      REKEY_SWAP_COLUMNS.filter((column) => forumFields.includes(column.field)),
    ).toEqual([]);
    expect(
      REKEY_EXCLUDED_FIELDS.filter((excluded) =>
        forumFields.includes(excluded.field),
      ).map((excluded) => excluded.field),
    ).toEqual(forumFields);
  });
});

describe('resolveRekeySwapPlan', () => {
  const jsonbProperties = new Set([
    'structured',
    'photoGallery',
    'coverPhoto',
    'menu',
    'shopItems',
    'work',
    'blocks',
    'slides',
    'snapshot',
    'quizSnapshot',
    'photos',
    'crop',
  ]);
  const toSnakeCase = (value: string) =>
    value.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

  function fakeMetadataSource(typeOverrides: Record<string, string> = {}): {
    getMetadata(target: EntityTarget<ObjectLiteral>): EntityMetadata;
  } {
    return {
      getMetadata(target) {
        const entityName = (target as { name: string }).name;
        const findColumnWithPropertyName = (propertyName: string) => {
          const overrideKey = `${entityName}.${propertyName}`;
          return {
            databaseName: toSnakeCase(propertyName),
            type:
              typeOverrides[overrideKey] ??
              (jsonbProperties.has(propertyName) ? 'jsonb' : 'varchar'),
            isArray:
              entityName === 'HousingListing' && propertyName === 'gallery',
          };
        };
        return {
          name: entityName,
          tableName: toSnakeCase(entityName).replace(/^_/, ''),
          findColumnWithPropertyName,
          columns: [
            'storageKey',
            'ownerId',
            'crop',
            'createdAt',
            'updatedAt',
          ].map((propertyName) => ({
            databaseName: toSnakeCase(propertyName),
          })),
        } as unknown as EntityMetadata;
      },
    };
  }

  it('resolves every swap column from metadata with its shape', () => {
    const plan = resolveRekeySwapPlan(fakeMetadataSource());
    expect(plan.columns).toHaveLength(REKEY_SWAP_COLUMNS.length);
    const byField = new Map(
      plan.columns.map((column) => [column.field, column]),
    );
    expect(byField.get('Profile.avatarUrl')).toMatchObject({
      tableName: 'profile',
      columnName: 'avatar_url',
      shape: 'text',
      personaIdColumnName: null,
    });
    expect(byField.get('HousingListing.gallery')?.shape).toBe('text-array');
    expect(byField.get('SubprofileItem.structured')).toMatchObject({
      shape: 'jsonb',
      personaIdColumnName: 'subprofile_id',
    });
    expect(byField.has('ForumPost.image')).toBe(false);
    expect(plan.forumPhotoColumns.map((column) => column.field)).toEqual([
      'ForumPost.image',
      'ForumPostPhoto.storageKey',
    ]);
    expect(plan.forumPhotoColumns[1]).toMatchObject({
      tableName: 'forum_post_photo',
      columnName: 'storage_key',
      shape: 'text',
    });
    expect(plan.mediaCrops.keyColumnName).toBe('storage_key');
    expect(plan.mediaCrops.otherColumnNames).not.toContain('storage_key');
    expect(plan.personas.editVersionColumnName).toBe('edit_version');
  });

  it('fails closed when a column type can no longer hold a key', () => {
    expect(() =>
      resolveRekeySwapPlan(fakeMetadataSource({ 'Profile.avatarUrl': 'int' })),
    ).toThrow(/Profile.avatarUrl/);
  });
});

describe('swap SQL', () => {
  const textColumn: ResolvedSwapColumn = {
    field: 'Profile.avatarUrl',
    tableName: 'profiles',
    columnName: 'avatar_url',
    shape: 'text',
    personaIdColumnName: null,
  };
  const jsonColumn: ResolvedSwapColumn = {
    field: 'SubprofileItem.structured',
    tableName: 'subprofile_items',
    columnName: 'structured',
    shape: 'jsonb',
    personaIdColumnName: 'subprofile_id',
  };

  it('matches the bare, /files/ and absolute forms of a text column', () => {
    const statement = buildSwapStatement(textColumn);
    expect(statement).toContain('"target"."avatar_url" = "mapping"."old_key"');
    expect(statement).toContain('right("target"."avatar_url"');
    expect(statement).toContain('$3::text || "mapping"."old_key"');
    expect(statement).toContain('NULL::text AS "persona_id"');
  });

  it('rewrites a jsonb column through ::text and returns its persona', () => {
    const statement = buildSwapStatement(jsonColumn);
    expect(statement).toContain('"target"."structured"::text');
    expect(statement).toContain('::jsonb');
    expect(statement).toContain(
      '"target"."subprofile_id"::text AS "persona_id"',
    );
  });

  it('counts with $2 as the /files/ placeholder', () => {
    const statement = buildCountStatement(textColumn);
    expect(statement).toContain('$2::text');
    expect(statement).not.toContain('$3');
  });

  const forumPhotoColumns: ResolvedSwapColumn[] = [
    {
      field: 'ForumPost.image',
      tableName: 'forum_post',
      columnName: 'image',
      shape: 'text',
      personaIdColumnName: null,
    },
    {
      field: 'ForumPostPhoto.storageKey',
      tableName: 'forum_post_photo',
      columnName: 'storage_key',
      shape: 'text',
      personaIdColumnName: null,
    },
  ];

  it('finds the old keys a forum photo holds in any form, reading both tables (SEC-170)', () => {
    const statement = buildForumPhotoHeldKeysStatement(forumPhotoColumns);
    expect(statement).toContain('FROM "forum_post" AS "target"');
    expect(statement).toContain('FROM "forum_post_photo" AS "target"');
    expect(statement).toContain('"target"."image" = "mapping"."old_key"');
    expect(statement).toContain('$2::text || "mapping"."old_key"');
    expect(statement).not.toContain('UPDATE');
  });

  it('counts forum photo values ending in an avatar key across both tables (SEC-170)', () => {
    const statement = buildForumPhotoAvatarCountStatement(forumPhotoColumns);
    expect(statement).toContain('"target"."image" ~ $1::text');
    expect(statement).toContain('"target"."storage_key" ~ $1::text');
    expect(statement).toContain('UNION ALL');
  });
});

describe('swapReferencesInTransaction', () => {
  const plan: RekeySwapPlan = {
    columns: [
      {
        field: 'Subprofile.avatarUrl',
        tableName: 'subprofiles',
        columnName: 'avatar_url',
        shape: 'text',
        personaIdColumnName: 'id',
      },
      {
        field: 'Profile.avatarUrl',
        tableName: 'profiles',
        columnName: 'avatar_url',
        shape: 'text',
        personaIdColumnName: null,
      },
    ],
    forumPhotoColumns: [],
    mediaCrops: {
      tableName: 'media_crops',
      keyColumnName: 'storage_key',
      otherColumnNames: ['owner_id', 'crop', 'created_at', 'updated_at'],
    },
    personas: {
      tableName: 'subprofiles',
      idColumnName: 'id',
      editVersionColumnName: 'edit_version',
    },
  };
  const pairs = [{ legacyKey: LEGACY_KEY, newKey: NEW_KEY }];

  it('repeats a pass until it changes nothing, moves crops and bumps changed personas', async () => {
    const swapResponses: { persona_id: string | null }[][] = [
      [{ persona_id: 'persona-1' }],
      [],
      [{ persona_id: null }],
      [],
    ];
    const query = jest.fn((sql: string, _parameters?: unknown[]) => {
      if (sql.includes('WITH "changed"')) {
        return Promise.resolve(swapResponses.shift() ?? []);
      }
      if (sql.includes('WITH "copied"')) {
        return Promise.resolve([{ copied_count: 1 }]);
      }
      return Promise.resolve([]);
    });
    const outcome = await swapReferencesInTransaction({ query }, plan, pairs);
    expect(outcome.changedRowCountByField).toEqual(
      new Map([
        ['Subprofile.avatarUrl', 1],
        ['Profile.avatarUrl', 1],
      ]),
    );
    expect(outcome.copiedCropCount).toBe(1);
    expect(outcome.bumpedPersonaCount).toBe(1);
    const deleteCall = query.mock.calls.find(([sql]) =>
      sql.startsWith('DELETE FROM "media_crops"'),
    );
    expect(deleteCall?.[1]).toEqual([[LEGACY_KEY]]);
    const bumpCall = query.mock.calls.find(([sql]) =>
      sql.includes('"edit_version" = "edit_version" + 1'),
    );
    expect(bumpCall?.[1]).toEqual([['persona-1']]);
  });

  it('throws (so the transaction rolls back) when a pass never settles', async () => {
    const query = jest.fn((sql: string) =>
      Promise.resolve(
        sql.includes('WITH "changed"') ? [{ persona_id: null }] : [],
      ),
    );
    await expect(
      swapReferencesInTransaction({ query }, plan, pairs),
    ).rejects.toThrow(/did not settle/);
  });
});

describe('runRekeyApply: per-key state machine', () => {
  it('copies, registers to the owner and swaps a fresh key', async () => {
    const { ports } = createPorts();
    const summary = await runRekeyApply(ports);
    expect(ports.copyToMemberAvatarScope).toHaveBeenCalledWith(LEGACY_KEY);
    expect(ports.registerCopy).toHaveBeenCalledWith({
      newKey: NEW_KEY,
      userId: OWNER_ID,
      legacyKey: LEGACY_KEY,
    });
    expect(ports.swapReferences).toHaveBeenCalledWith([
      { legacyKey: LEGACY_KEY, newKey: NEW_KEY },
    ]);
    expect(summary.copiedCount).toBe(1);
    expect(summary.swappedKeyCount).toBe(1);
    expect(summary.failureCount).toBe(0);
  });

  it('registers with no owner once the account is erased', async () => {
    const { ports } = createPorts({
      findExistingUserIds: jest.fn().mockResolvedValue(new Set()),
    });
    await runRekeyApply(ports);
    expect(ports.registerCopy).toHaveBeenCalledWith(
      expect.objectContaining({ userId: null }),
    );
  });

  it('crash after the copy, before the row: the re-run copies again and swaps the new copy', async () => {
    // The earlier copy has no row, so nothing finds it; the orphan sweep
    // reclaims it.
    const { ports } = createPorts({
      copyToMemberAvatarScope: jest.fn().mockResolvedValue(OTHER_NEW_KEY),
    });
    const summary = await runRekeyApply(ports);
    expect(ports.copyToMemberAvatarScope).toHaveBeenCalledTimes(1);
    expect(ports.swapReferences).toHaveBeenCalledWith([
      { legacyKey: LEGACY_KEY, newKey: OTHER_NEW_KEY },
    ]);
    expect(summary.failureCount).toBe(0);
  });

  it('crash after the row, before the swap: the re-run reuses the row without copying', async () => {
    const { ports } = createPorts({
      findRegisteredKeys: jest
        .fn()
        .mockResolvedValue(new Map([[LEGACY_KEY, NEW_KEY]])),
    });
    const summary = await runRekeyApply(ports);
    expect(ports.copyToMemberAvatarScope).not.toHaveBeenCalled();
    expect(ports.registerCopy).not.toHaveBeenCalled();
    expect(ports.swapReferences).toHaveBeenCalledWith([
      { legacyKey: LEGACY_KEY, newKey: NEW_KEY },
    ]);
    expect(summary.resumedCount).toBe(1);
  });

  it('a registered copy the orphan sweep took is forgotten and copied afresh', async () => {
    const { ports } = createPorts({
      findRegisteredKeys: jest
        .fn()
        .mockResolvedValue(new Map([[LEGACY_KEY, NEW_KEY]])),
      objectExists: jest.fn().mockResolvedValue(false),
      copyToMemberAvatarScope: jest.fn().mockResolvedValue(OTHER_NEW_KEY),
    });
    const summary = await runRekeyApply(ports);
    expect(ports.forgetRegistration).toHaveBeenCalledWith(NEW_KEY, LEGACY_KEY);
    expect(ports.swapReferences).toHaveBeenCalledWith([
      { legacyKey: LEGACY_KEY, newKey: OTHER_NEW_KEY },
    ]);
    expect(summary.recopiedCount).toBe(1);
  });

  it('crash during the swap: the batch fails, the row stays, and the re-run swaps the same key', async () => {
    const { ports } = createPorts({
      swapReferences: jest.fn().mockRejectedValue(new Error('deadlock')),
    });
    const firstSummary = await runRekeyApply(ports);
    expect(firstSummary.failureCount).toBe(1);
    expect(ports.forgetRegistration).not.toHaveBeenCalled();

    const { ports: rerunPorts } = createPorts({
      findRegisteredKeys: jest
        .fn()
        .mockResolvedValue(new Map([[LEGACY_KEY, NEW_KEY]])),
    });
    const secondSummary = await runRekeyApply(rerunPorts);
    expect(rerunPorts.copyToMemberAvatarScope).not.toHaveBeenCalled();
    expect(rerunPorts.swapReferences).toHaveBeenCalledWith([
      { legacyKey: LEGACY_KEY, newKey: NEW_KEY },
    ]);
    expect(secondSummary.failureCount).toBe(0);
  });

  it('after a committed swap a re-run changes nothing and still succeeds', async () => {
    const { ports } = createPorts({
      listLegacyAvatarObjectKeys: jest.fn().mockResolvedValue([LEGACY_KEY]),
      listPendingLegacyKeys: jest.fn().mockResolvedValue([LEGACY_KEY]),
      findRegisteredKeys: jest
        .fn()
        .mockResolvedValue(new Map([[LEGACY_KEY, NEW_KEY]])),
    });
    const summary = await runRekeyApply(ports);
    expect(summary.changedRowCountByField.size).toBe(0);
    expect(summary.failureCount).toBe(0);
  });

  it('uses the copy a concurrent run registered first', async () => {
    const { ports } = createPorts({
      registerCopy: jest.fn().mockResolvedValue(OTHER_NEW_KEY),
    });
    const summary = await runRekeyApply(ports);
    expect(ports.swapReferences).toHaveBeenCalledWith([
      { legacyKey: LEGACY_KEY, newKey: OTHER_NEW_KEY },
    ]);
    expect(summary.concurrentCopyCount).toBe(1);
  });

  it('reports an old object that vanished before the copy without failing', async () => {
    const { ports } = createPorts({
      copyToMemberAvatarScope: jest.fn().mockResolvedValue(null),
    });
    const summary = await runRekeyApply(ports);
    expect(ports.swapReferences).not.toHaveBeenCalled();
    expect(summary.missingSourceCount).toBe(1);
    expect(summary.failureCount).toBe(0);
  });

  it('leaves a key whose copy failed out of the swap and counts the failure', async () => {
    const { ports } = createPorts({
      listLegacyAvatarObjectKeys: jest
        .fn()
        .mockResolvedValue([LEGACY_KEY, SECOND_LEGACY_KEY]),
      copyToMemberAvatarScope: jest
        .fn()
        .mockRejectedValueOnce(new Error('bucket hiccup'))
        .mockResolvedValueOnce(NEW_KEY),
    });
    const summary = await runRekeyApply(ports);
    expect(summary.failureCount).toBe(1);
    expect(ports.swapReferences).toHaveBeenCalledWith([
      { legacyKey: SECOND_LEGACY_KEY, newKey: NEW_KEY },
    ]);
  });

  it('refuses while an unlinked persona holds member-scoped references', async () => {
    const { ports, outputLines } = createPorts({
      countUnlinkedPersonaMemberScopedReferences: jest
        .fn()
        .mockResolvedValue(3),
    });
    const summary = await runRekeyApply(ports);
    expect(ports.copyToMemberAvatarScope).not.toHaveBeenCalled();
    expect(ports.swapReferences).not.toHaveBeenCalled();
    expect(summary.failureCount).toBe(1);
    expect(outputLines.join('\n')).toContain('persona-image-backfill-cli');
  });

  it('skips and reports keys that are not legacy avatar keys', async () => {
    const { ports } = createPorts({
      listLegacyAvatarObjectKeys: jest
        .fn()
        .mockResolvedValue([
          LEGACY_KEY,
          `avatars/${OWNER_ID}/not-a-uuid.jpg`,
          `avatars/${OWNER_ID}/dddddddd-eeee-4fff-8aaa-bbbbbbbbbbbb.pdf`,
        ]),
    });
    const summary = await runRekeyApply(ports);
    expect(summary.skippedUnparseableCount).toBe(2);
    expect(ports.copyToMemberAvatarScope).toHaveBeenCalledTimes(1);
  });

  it('swaps a registered legacy key whose old object is already gone', async () => {
    const { ports } = createPorts({
      listLegacyAvatarObjectKeys: jest.fn().mockResolvedValue([]),
      listPendingLegacyKeys: jest.fn().mockResolvedValue([LEGACY_KEY]),
      findRegisteredKeys: jest
        .fn()
        .mockResolvedValue(new Map([[LEGACY_KEY, NEW_KEY]])),
    });
    await runRekeyApply(ports);
    expect(ports.swapReferences).toHaveBeenCalledWith([
      { legacyKey: LEGACY_KEY, newKey: NEW_KEY },
    ]);
  });

  it('swaps in one transaction per batch', async () => {
    const { ports } = createPorts({
      listLegacyAvatarObjectKeys: jest
        .fn()
        .mockResolvedValue([LEGACY_KEY, SECOND_LEGACY_KEY, THIRD_LEGACY_KEY]),
    });
    await runRekeyApply(ports, 2);
    expect(ports.swapReferences).toHaveBeenCalledTimes(2);
  });

  it('never prints a user id, failures included', async () => {
    const { ports, outputLines } = createPorts({
      listLegacyAvatarObjectKeys: jest
        .fn()
        .mockResolvedValue([LEGACY_KEY, `avatars/${OWNER_ID}/broken`]),
      copyToMemberAvatarScope: jest.fn().mockRejectedValue(
        Object.assign(new Error(`NoSuchBucket for ${LEGACY_KEY}`), {
          name: 'NoSuchBucket',
        }),
      ),
    });
    await runRekeyApply(ports);
    expect(outputLines.length).toBeGreaterThan(0);
    expect(outputLines.join('\n')).not.toContain(OWNER_ID);
  });
});

describe('runRekeyDeleteOld', () => {
  it('deletes nothing and fails when the reference check is degraded', async () => {
    const { ports } = createPorts({
      listPendingLegacyKeys: jest.fn().mockResolvedValue([LEGACY_KEY]),
      areUnreferenced: jest
        .fn()
        .mockResolvedValue({ isDegraded: true, unreferencedKeys: new Set() }),
    });
    const summary = await runRekeyDeleteOld(ports);
    expect(ports.deleteObject).not.toHaveBeenCalled();
    expect(ports.clearLegacyKey).not.toHaveBeenCalled();
    expect(summary.failureCount).toBe(1);
  });

  it('deletes an unreferenced old key, then clears legacy_key', async () => {
    const { ports } = createPorts({
      listPendingLegacyKeys: jest.fn().mockResolvedValue([LEGACY_KEY]),
      areUnreferenced: jest.fn().mockResolvedValue({
        isDegraded: false,
        unreferencedKeys: new Set([LEGACY_KEY]),
      }),
    });
    const summary = await runRekeyDeleteOld(ports);
    expect(ports.deleteObject).toHaveBeenCalledWith(LEGACY_KEY);
    expect(ports.clearLegacyKey).toHaveBeenCalledWith(LEGACY_KEY);
    expect(summary.deletedCount).toBe(1);
  });

  it('keeps and reports an old key that is still referenced', async () => {
    const { ports, outputLines } = createPorts({
      listPendingLegacyKeys: jest.fn().mockResolvedValue([LEGACY_KEY]),
    });
    const summary = await runRekeyDeleteOld(ports);
    expect(ports.deleteObject).not.toHaveBeenCalled();
    expect(summary.keptReferencedCount).toBe(1);
    expect(summary.failureCount).toBe(0);
    expect(outputLines.join('\n')).not.toContain(OWNER_ID);
  });

  it('crash between delete and clear: the re-run deletes again and clears', async () => {
    const unreferenced = {
      isDegraded: false,
      unreferencedKeys: new Set([LEGACY_KEY]),
    };
    const { ports } = createPorts({
      listPendingLegacyKeys: jest.fn().mockResolvedValue([LEGACY_KEY]),
      areUnreferenced: jest.fn().mockResolvedValue(unreferenced),
      clearLegacyKey: jest.fn().mockRejectedValue(new Error('connection lost')),
    });
    expect((await runRekeyDeleteOld(ports)).failureCount).toBe(1);

    const { ports: rerunPorts } = createPorts({
      listPendingLegacyKeys: jest.fn().mockResolvedValue([LEGACY_KEY]),
      areUnreferenced: jest.fn().mockResolvedValue(unreferenced),
    });
    const summary = await runRekeyDeleteOld(rerunPorts);
    expect(rerunPorts.deleteObject).toHaveBeenCalledWith(LEGACY_KEY);
    expect(rerunPorts.clearLegacyKey).toHaveBeenCalledWith(LEGACY_KEY);
    expect(summary.failureCount).toBe(0);
  });

  it('keeps an old key a forum photo still holds, even when the reference check calls it unreferenced (SEC-170)', async () => {
    const { ports, outputLines } = createPorts({
      listPendingLegacyKeys: jest
        .fn()
        .mockResolvedValue([LEGACY_KEY, SECOND_LEGACY_KEY]),
      areUnreferenced: jest.fn().mockResolvedValue({
        isDegraded: false,
        unreferencedKeys: new Set([LEGACY_KEY, SECOND_LEGACY_KEY]),
      }),
      findForumPhotoHeldKeys: jest
        .fn()
        .mockResolvedValue(new Set([LEGACY_KEY])),
    });
    const summary = await runRekeyDeleteOld(ports);
    expect(ports.deleteObject).toHaveBeenCalledTimes(1);
    expect(ports.deleteObject).toHaveBeenCalledWith(SECOND_LEGACY_KEY);
    expect(ports.clearLegacyKey).not.toHaveBeenCalledWith(LEGACY_KEY);
    expect(summary.keptForumPhotoCount).toBe(1);
    expect(summary.keptReferencedCount).toBe(1);
    expect(summary.failureCount).toBe(0);
    const output = outputLines.join('\n');
    expect(output).toContain('slot-photo-realign-cli.js --apply --forum');
    expect(output).not.toContain(OWNER_ID);
  });

  it('deletes nothing when the forum photo lookup fails (SEC-170)', async () => {
    const { ports } = createPorts({
      listPendingLegacyKeys: jest.fn().mockResolvedValue([LEGACY_KEY]),
      areUnreferenced: jest.fn().mockResolvedValue({
        isDegraded: false,
        unreferencedKeys: new Set([LEGACY_KEY]),
      }),
      findForumPhotoHeldKeys: jest
        .fn()
        .mockRejectedValue(new Error('connection lost')),
    });
    await expect(runRekeyDeleteOld(ports)).rejects.toThrow('connection lost');
    expect(ports.deleteObject).not.toHaveBeenCalled();
    expect(ports.clearLegacyKey).not.toHaveBeenCalled();
  });

  it('leaves an old object with no re-keyed copy alone', async () => {
    const { ports } = createPorts({
      listLegacyAvatarObjectKeys: jest.fn().mockResolvedValue([LEGACY_KEY]),
      listPendingLegacyKeys: jest.fn().mockResolvedValue([]),
    });
    const summary = await runRekeyDeleteOld(ports);
    expect(ports.areUnreferenced).not.toHaveBeenCalled();
    expect(ports.deleteObject).not.toHaveBeenCalled();
    expect(summary.notRekeyedCount).toBe(1);
  });
});

describe('runRekeyDryRun', () => {
  it('writes nothing and reports what each mode would do', async () => {
    const { ports } = createPorts({
      listLegacyAvatarObjectKeys: jest
        .fn()
        .mockResolvedValue([LEGACY_KEY, SECOND_LEGACY_KEY]),
      listPendingLegacyKeys: jest.fn().mockResolvedValue([SECOND_LEGACY_KEY]),
      findRegisteredKeys: jest
        .fn()
        .mockResolvedValue(new Map([[SECOND_LEGACY_KEY, NEW_KEY]])),
      countReferenceRows: jest
        .fn()
        .mockResolvedValue(new Map([['Profile.avatarUrl', 2]])),
      areUnreferenced: jest.fn().mockResolvedValue({
        isDegraded: false,
        unreferencedKeys: new Set([SECOND_LEGACY_KEY]),
      }),
    });
    const summary = await runRekeyDryRun(ports);
    for (const writingPort of [
      ports.copyToMemberAvatarScope,
      ports.registerCopy,
      ports.forgetRegistration,
      ports.swapReferences,
      ports.deleteObject,
      ports.clearLegacyKey,
    ]) {
      expect(writingPort).not.toHaveBeenCalled();
    }
    expect(summary.copiedCount).toBe(1);
    expect(summary.resumedCount).toBe(1);
    expect(summary.changedRowCountByField.get('Profile.avatarUrl')).toBe(2);
    expect(summary.deletedCount).toBe(1);
  });

  it('counts forum photos holding an avatar key and leaves a forum-held key out of what --delete-old could delete (SEC-170)', async () => {
    const { ports, outputLines } = createPorts({
      listPendingLegacyKeys: jest.fn().mockResolvedValue([LEGACY_KEY]),
      areUnreferenced: jest.fn().mockResolvedValue({
        isDegraded: false,
        unreferencedKeys: new Set([LEGACY_KEY]),
      }),
      countForumPhotoAvatarReferences: jest.fn().mockResolvedValue(3),
      findForumPhotoHeldKeys: jest
        .fn()
        .mockResolvedValue(new Set([LEGACY_KEY])),
    });
    const summary = await runRekeyDryRun(ports);
    expect(summary.forumPhotoAvatarCount).toBe(3);
    expect(summary.deletedCount).toBe(0);
    expect(summary.keptForumPhotoCount).toBe(1);
    expect(outputLines.join('\n')).toContain(
      '3 forum photo(s) still hold an avatar key',
    );
    expect(formatRekeySummary('dry-run', summary).join('\n')).toContain(
      'Forum photos holding an avatar key, left for the forum realign: 3.',
    );
  });
});

describe('runRekeyApply: forum photos (SEC-170)', () => {
  it('warns about forum photos holding an avatar key and still swaps the avatar', async () => {
    const { ports, outputLines } = createPorts({
      countForumPhotoAvatarReferences: jest.fn().mockResolvedValue(2),
    });
    const summary = await runRekeyApply(ports);
    expect(summary.forumPhotoAvatarCount).toBe(2);
    expect(summary.failureCount).toBe(0);
    expect(ports.swapReferences).toHaveBeenCalledWith([
      { legacyKey: LEGACY_KEY, newKey: NEW_KEY },
    ]);
    expect(outputLines.join('\n')).toContain(
      'slot-photo-realign-cli.js --apply --forum',
    );
  });
});

describe('redactStorageKey', () => {
  it('hides the user id segment', () => {
    const redacted = redactStorageKey(LEGACY_KEY);
    expect(redacted).not.toContain(OWNER_ID);
    expect(redacted).toBe('avatars/*/aaaaaaaa...jpg');
  });

  it('prints only the prefix for a two-segment key', () => {
    expect(redactStorageKey(`avatars/${OWNER_ID}`)).toBe('avatars/*');
  });
});
