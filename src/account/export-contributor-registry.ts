import { Injectable, OnModuleInit } from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';
import { ARCHIVE_KEY_ORDER } from './archive-key-order';
import {
  DataExportContribution,
  ExportContributorMarker,
} from './data-export-contributor';

/** Why the export contributors could not be wired at boot. */
export type ExportContributorWiringReason =
  | 'export_contributor_not_singleton'
  | 'export_contributor_duplicate_archive_key'
  | 'export_contributor_unlisted_archive_key'
  | 'export_contributor_missing_for_archive_key';

/**
 * A wiring mistake in the Art. 20 export, raised at boot so it never reaches a
 * member's archive. The message names the class, its module and the key.
 */
export class ExportContributorWiringError extends Error {
  constructor(
    readonly reason: ExportContributorWiringReason,
    message: string,
  ) {
    super(message);
    this.name = 'ExportContributorWiringError';
  }
}

/** One provider found with the {@link ExportContributorMarker}. */
export interface DiscoveredExportContributor {
  readonly className: string;
  readonly moduleName: string;
  /** False for a request or transient scoped provider. */
  readonly isSingleton: boolean;
  readonly instance: DataExportContribution | undefined;
}

/**
 * Checks the discovered contributors against the archive order and returns
 * them in that order. Throws {@link ExportContributorWiringError} when:
 * - a contributor is not a singleton (the archive needs one shared instance);
 * - two contributors write the same archive key, which also catches one class
 *   provided by two modules;
 * - a contributor's key is not in `archiveKeyOrder`;
 * - a key in `archiveKeyOrder` has no contributor (its class is missing from
 *   its module's `providers`).
 */
export function orderExportContributors(
  discovered: readonly DiscoveredExportContributor[],
  archiveKeyOrder: readonly string[],
): DataExportContribution[] {
  const byArchiveKey = new Map<
    string,
    { contributor: DataExportContribution; owner: string }
  >();
  for (const entry of discovered) {
    const owner = `${entry.className} (${entry.moduleName})`;
    if (!entry.isSingleton || !entry.instance) {
      throw new ExportContributorWiringError(
        'export_contributor_not_singleton',
        `Export contributor ${owner} is request or transient scoped; the archive needs one shared instance`,
      );
    }
    const archiveKey = entry.instance.archiveKey;
    const existing = byArchiveKey.get(archiveKey);
    if (existing) {
      throw new ExportContributorWiringError(
        'export_contributor_duplicate_archive_key',
        `Archive key '${archiveKey}' is written by both ${existing.owner} and ${owner}`,
      );
    }
    if (!archiveKeyOrder.includes(archiveKey)) {
      throw new ExportContributorWiringError(
        'export_contributor_unlisted_archive_key',
        `${owner} writes archive key '${archiveKey}', which ARCHIVE_KEY_ORDER does not list`,
      );
    }
    byArchiveKey.set(archiveKey, { contributor: entry.instance, owner });
  }
  return archiveKeyOrder.map((archiveKey) => {
    const registered = byArchiveKey.get(archiveKey);
    if (!registered) {
      throw new ExportContributorWiringError(
        'export_contributor_missing_for_archive_key',
        `ARCHIVE_KEY_ORDER lists '${archiveKey}' but no module provides an export contributor for it`,
      );
    }
    return registered.contributor;
  });
}

/**
 * Collects every provider marked with `@ExportContributor` across the whole
 * app, in archive order. Domain modules provide their own contributors, and
 * this registry finds them through Nest's `DiscoveryService`, so no domain
 * module imports `AccountModule` and `AccountModule` imports no domain module
 * for its export.
 *
 * {@link contributors} hands out one array that `onModuleInit` fills. Nest
 * creates every provider before it runs any `onModuleInit`, so discovery sees
 * them all, and the export reads the array only when a member asks for an
 * archive.
 */
@Injectable()
export class ExportContributorRegistry implements OnModuleInit {
  private readonly ordered: DataExportContribution[] = [];

  constructor(private readonly discovery: DiscoveryService) {}

  /** The discovered contributors in `ARCHIVE_KEY_ORDER`, filled at boot. */
  get contributors(): DataExportContribution[] {
    return this.ordered;
  }

  onModuleInit(): void {
    const discovered = this.discovery
      .getProviders({ metadataKey: ExportContributorMarker.KEY })
      .map((wrapper): DiscoveredExportContributor => ({
        className: wrapper.metatype?.name ?? String(wrapper.name),
        moduleName: wrapper.host?.name ?? 'an unknown module',
        isSingleton: wrapper.isDependencyTreeStatic(),
        instance: wrapper.instance as DataExportContribution | undefined,
      }));
    this.ordered.splice(
      0,
      this.ordered.length,
      ...orderExportContributors(discovered, ARCHIVE_KEY_ORDER),
    );
  }
}
