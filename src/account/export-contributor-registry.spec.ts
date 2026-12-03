import { Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import {
  DataExportContribution,
  ExportContributor,
  exportContributorOptionsOf,
} from './data-export-contributor';
import {
  DiscoveredExportContributor,
  ExportContributorRegistry,
  ExportContributorWiringError,
  orderExportContributors,
} from './export-contributor-registry';

function contributorWriting(archiveKey: string): DataExportContribution {
  return {
    category: 'profile',
    archiveKey,
    buildContribution: () => Promise.resolve([]),
  };
}

function discovered(
  archiveKey: string,
  overrides: Partial<DiscoveredExportContributor> = {},
): DiscoveredExportContributor {
  return {
    className: `${archiveKey}Contributor`,
    moduleName: `${archiveKey}Module`,
    isSingleton: true,
    instance: contributorWriting(archiveKey),
    ...overrides,
  };
}

function wiringErrorOf(run: () => unknown): ExportContributorWiringError {
  try {
    run();
  } catch (error) {
    if (error instanceof ExportContributorWiringError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected an ExportContributorWiringError');
}

describe('orderExportContributors', () => {
  it('returns the contributors in archive order, whatever order discovery found them in', () => {
    const ordered = orderExportContributors(
      [discovered('blocks'), discovered('subprofiles'), discovered('mutes')],
      ['subprofiles', 'mutes', 'blocks'],
    );

    expect(ordered.map((contributor) => contributor.archiveKey)).toEqual([
      'subprofiles',
      'mutes',
      'blocks',
    ]);
  });

  it('names both owners when two contributors write the same key', () => {
    const error = wiringErrorOf(() =>
      orderExportContributors(
        [
          discovered('blocks'),
          discovered('blocks', {
            className: 'OtherBlocksContributor',
            moduleName: 'IdentitiesModule',
          }),
        ],
        ['blocks'],
      ),
    );

    expect(error.reason).toBe('export_contributor_duplicate_archive_key');
    expect(error.message).toContain('blocksContributor (blocksModule)');
    expect(error.message).toContain(
      'OtherBlocksContributor (IdentitiesModule)',
    );
  });

  it('refuses a key the archive order does not list', () => {
    const error = wiringErrorOf(() =>
      orderExportContributors([discovered('badges')], ['blocks']),
    );

    expect(error.reason).toBe('export_contributor_unlisted_archive_key');
    expect(error.message).toContain("'badges'");
  });

  it('refuses a listed key that no module provides', () => {
    const error = wiringErrorOf(() =>
      orderExportContributors([discovered('blocks')], ['blocks', 'mutes']),
    );

    expect(error.reason).toBe('export_contributor_missing_for_archive_key');
    expect(error.message).toContain("'mutes'");
  });

  it('refuses a request scoped contributor', () => {
    const error = wiringErrorOf(() =>
      orderExportContributors(
        [discovered('blocks', { isSingleton: false, instance: undefined })],
        ['blocks'],
      ),
    );

    expect(error.reason).toBe('export_contributor_not_singleton');
  });
});

@ExportContributor({ covers: ['blocks'] })
class FakeBlocksExportContributor implements DataExportContribution {
  readonly category = 'connections';
  readonly archiveKey = 'blocks';

  buildContribution(): Promise<unknown> {
    return Promise.resolve([]);
  }
}

@Module({ providers: [FakeBlocksExportContributor] })
class FakeSocialModule {}

@Module({ providers: [FakeBlocksExportContributor] })
class FakeIdentitiesModule {}

describe('ExportContributorRegistry', () => {
  it('reads the covered tables a contributor was marked with', () => {
    expect(exportContributorOptionsOf(FakeBlocksExportContributor)).toEqual({
      covers: ['blocks'],
    });
  });

  it('finds marked providers in every module and stops boot on a wiring mistake', async () => {
    const testingModule = await Test.createTestingModule({
      imports: [DiscoveryModule, FakeSocialModule, FakeIdentitiesModule],
      providers: [ExportContributorRegistry],
    }).compile();

    await expect(testingModule.init()).rejects.toMatchObject({
      reason: 'export_contributor_duplicate_archive_key',
    });
  });
});
