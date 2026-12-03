import { applyDecorators, Injectable, Type } from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';
import type { ObjectLiteral } from 'typeorm';

/**
 * The registry contract for the Art. 20 personal-data export (`POST
 * /account/export`, assembled by `AccountExportService`).
 *
 * Each domain that holds personal data contributes ONE top-level section of the
 * archive by implementing this interface and registering under the
 * `DATA_EXPORT_CONTRIBUTORS` token. The export service iterates every registered
 * contributor rather than hard-coding a fixed list of categories, so a NEW
 * domain cannot be silently forgotten from the export: wiring a contributor is
 * the single, discoverable step that adds it.
 *
 * `archiveKey` is the frontend-facing contract (`useExportFlow.ts`'s
 * `buildDemoArchive`), which may differ from the request `category` id — e.g.
 * `forumPosts` -> `posts`, `activityLog` -> `activity`. A contribution is only
 * built (and its key only added) when the caller requested its `category`;
 * a category the caller did not ask for is omitted entirely, matching the demo
 * archive's `undefined`-drops-on-`JSON.stringify` behavior.
 */
export interface DataExportContribution {
  /** The request category id that switches this contribution on. */
  readonly category: string;
  /** The top-level archive key this contribution writes to. */
  readonly archiveKey: string;
  /** Build this member's data for the archive. Called only when requested. */
  buildContribution(userId: string): Promise<unknown>;
}

/**
 * DI token collecting every registered {@link DataExportContribution}. Provided
 * as an array via a factory in `AccountModule`; injected by
 * `AccountExportService`.
 */
export const DATA_EXPORT_CONTRIBUTORS = Symbol('DATA_EXPORT_CONTRIBUTORS');

/**
 * A table a contributor exports: the entity class for a repository read, or
 * the table name for a raw SQL read.
 */
export type ExportedTable = Type<ObjectLiteral> | string;

export interface ExportContributorOptions {
  /**
   * The member-keyed tables whose rows this contributor puts in the archive.
   * A table a query only joins for a label (a persona's display name, a
   * release title) is left out: the tripwire in
   * `data-export-coverage.spec.ts` reads this list as "the member's rows in
   * this table are exported".
   */
  readonly covers: readonly ExportedTable[];
}

/**
 * The discovery mark behind {@link ExportContributor}. `AccountModule`'s
 * `ExportContributorRegistry` finds every provider carrying it through Nest's
 * `DiscoveryService`, so a domain module never imports `AccountModule`.
 */
export const ExportContributorMarker =
  DiscoveryService.createDecorator<ExportContributorOptions>();

/**
 * Marks a class as an Art. 20 export contributor and makes it injectable.
 *
 * A domain adds one section to the archive with three steps:
 * 1. a class in `src/<domain>/<domain>-export-contributors.ts` that implements
 *    {@link DataExportContribution} and carries this decorator;
 * 2. that class in its own domain module's `providers`, with every entity it
 *    reads in that module's `TypeOrmModule.forFeature`;
 * 3. its `archiveKey` in `ARCHIVE_KEY_ORDER` (`archive-key-order.ts`), which
 *    fixes where the section sits in the JSON archive.
 *
 * Boot fails with a named error when step 2 or step 3 is missing.
 */
export function ExportContributor(
  options: ExportContributorOptions,
): ReturnType<typeof applyDecorators> {
  return applyDecorators(Injectable(), ExportContributorMarker(options));
}

/** The options a class was marked with, or `undefined` for an unmarked one. */
export function exportContributorOptionsOf(
  contributorClass: Type<unknown>,
): ExportContributorOptions | undefined {
  const options: unknown = Reflect.getMetadata(
    ExportContributorMarker.KEY,
    contributorClass,
  );
  return options as ExportContributorOptions | undefined;
}

/** A nullable timestamp as the archive writes it. */
export function isoOrNull(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null;
}
