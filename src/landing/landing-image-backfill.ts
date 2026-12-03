import type { MemberPhotoFraming } from '../profiles/member-photo-framing';
import {
  LandingBlurbCopy,
  LandingCopy,
  LandingMemberCopy,
  LandingSection,
} from './entities/landing-feature.entity';
import {
  copiedKeyOf,
  HomepageImageCopyResult,
  planLandingSlotImage,
  slotImageFieldsAfterCopy,
  withoutSlotImageFields,
} from './landing-image-source';
import {
  isStaffPhoto,
  planMemberAvatarPhoto,
  withAvatarPhoto,
} from './landing-member-overrides';

/**
 * The core shared by `LandingImageSyncService` (every 10 minutes) and the
 * one-off backfill CLI (`landing-image-backfill-cli.ts`): it brings every
 * homepage slot's own image copy in line with its target.
 *
 * - An active member slot with no staff photo follows the member's avatar:
 *   a slot with no copy, or a copy of an avatar the member has since
 *   changed, gets a fresh homepage-landing copy; a slot whose member removed
 *   their avatar loses its copy. A staff upload is never touched.
 * - An active community, gathering or story slot gets a fresh copy when the
 *   target's cover is new or changed, and loses its copy when the cover is
 *   gone.
 * - An inactive slot gets no new copy (activation makes one); a stale avatar
 *   or cover copy it still holds is cleared, so no old bytes stay behind.
 *
 * Each write is guarded on the copy the row held when read, so a staff save
 * in between wins: the fresh copy is deleted and the next pass looks again.
 * A replaced copy is deleted after its write. Pure apart from the ports.
 */

/** One slot as the core reads it. */
export interface LandingImageSlotRow {
  id: string;
  section: LandingSection;
  active: boolean;
  copy: LandingCopy;
  /** The target's live stored image value: the member's `avatar_url`, the
   *  community or gathering `cover_image_url`, the story `hero_image_key`. */
  sourceValue: string | null;
  /** The member's own profile framing (member slots only). */
  profileFraming: MemberPhotoFraming | null;
}

/** What one slot needs. */
export type LandingImageSlotAction = 'keep' | 'copy' | 'clear';

/** The sections whose slot carries a cover copy (`imageKey`). */
const SLOT_IMAGE_SECTIONS: ReadonlySet<LandingSection> = new Set([
  LandingSection.Community,
  LandingSection.Gathering,
  LandingSection.Story,
]);

/** Whether an inactive slot still holds image fields worth clearing. */
function holdsFollowedImage(row: LandingImageSlotRow): boolean {
  if (row.section === LandingSection.Member) {
    const memberCopy = row.copy as LandingMemberCopy;
    if (isStaffPhoto(memberCopy)) return false;
    return (
      memberCopy.photoKey !== undefined ||
      memberCopy.photoSource !== undefined ||
      memberCopy.photoSourceKey !== undefined
    );
  }
  const imageCopy = row.copy as LandingBlurbCopy;
  return (
    imageCopy.imageKey !== undefined || imageCopy.imageSourceKey !== undefined
  );
}

/** The action one slot needs (see the module comment). */
export function planLandingImageSlot(
  row: LandingImageSlotRow,
): LandingImageSlotAction {
  let plan: 'keep' | 'refresh' | 'clear';
  if (row.section === LandingSection.Member) {
    plan = planMemberAvatarPhoto(
      row.copy as LandingMemberCopy,
      row.sourceValue,
    );
  } else if (SLOT_IMAGE_SECTIONS.has(row.section)) {
    plan = planLandingSlotImage(row.copy as LandingBlurbCopy, row.sourceValue);
  } else {
    return 'keep';
  }
  if (plan === 'keep') return 'keep';
  if (plan === 'clear') return 'clear';
  if (row.active) return 'copy';
  return holdsFollowedImage(row) ? 'clear' : 'keep';
}

/** The homepage-landing key the slot holds now, if any. */
export function landingCopyKeyOf(
  section: LandingSection,
  copy: LandingCopy,
): string | null {
  if (section === LandingSection.Member) {
    return (copy as LandingMemberCopy).photoKey ?? null;
  }
  return (copy as LandingBlurbCopy).imageKey ?? null;
}

/**
 * The copy a slot stores after its action: `copyResult` is the attempt for a
 * `copy` action, null for a `clear`. A member slot follows the avatar
 * (`withAvatarPhoto`, no consent stamp: the sync is no staff action); a
 * cover slot holds the fresh copy with its source.
 */
export function nextLandingSlotCopy(
  row: LandingImageSlotRow,
  copyResult: HomepageImageCopyResult | null,
): LandingCopy {
  if (row.section === LandingSection.Member) {
    return withAvatarPhoto(row.copy as LandingMemberCopy, {
      copyResult,
      sourceValue: copyResult ? row.sourceValue : null,
      profileFraming: row.profileFraming,
    });
  }
  const textCopy = withoutSlotImageFields(row.copy as LandingBlurbCopy);
  if (!copyResult) return textCopy;
  return {
    ...textCopy,
    ...slotImageFieldsAfterCopy(copyResult, row.sourceValue),
  };
}

/** The I/O the core runs through. */
export interface LandingImageBackfillPorts {
  log: (line: string) => void;
  /** One page of slots whose target still exists, ordered by id after
   *  `afterId`. */
  listSlotRows: (
    afterId: string | null,
    limit: number,
  ) => Promise<LandingImageSlotRow[]>;
  /** A homepage-landing copy of a member avatar or a target cover. */
  copyImage: (
    section: LandingSection,
    sourceValue: string,
  ) => Promise<HomepageImageCopyResult>;
  /** Writes `nextCopy` while the row still holds `expectedCopy`; answers
   *  whether it wrote. */
  writeSlotCopy: (
    featureId: string,
    expectedCopy: LandingCopy,
    nextCopy: LandingCopy,
  ) => Promise<boolean>;
  /** Deletes a fresh copy no row names (a missed guarded write). */
  discardUnusedCopy: (key: string | null) => Promise<void>;
  /** Deletes the copy a write replaced or cleared. */
  deleteReplacedCopy: (key: string | null) => Promise<void>;
}

export interface LandingImageBackfillOptions {
  /** Without it nothing is copied or written: the plan is counted only. */
  apply: boolean;
  pageSize?: number;
}

export interface LandingImageBackfillSummary {
  examined: number;
  upToDate: number;
  /** Slots that need a copy (dry run) or got one, with or without bytes. */
  toCopy: number;
  /** Slots whose stale copy needs clearing (dry run) or was cleared. */
  toClear: number;
  /** Fresh homepage-landing copies written. */
  copied: number;
  /** Sources recorded with no copy (an external URL, a missing object). */
  recordedWithoutCopy: number;
  cleared: number;
  /** Rows a staff save changed between read and write. */
  raced: number;
  failed: number;
}

const DEFAULT_PAGE_SIZE = 200;

function emptySummary(): LandingImageBackfillSummary {
  return {
    examined: 0,
    upToDate: 0,
    toCopy: 0,
    toClear: 0,
    copied: 0,
    recordedWithoutCopy: 0,
    cleared: 0,
    raced: 0,
    failed: 0,
  };
}

/** The error class alone: a driver message can quote a key. */
export function describeLandingBackfillError(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown error';
}

/** Applies one slot's action and counts it. A fresh copy that no row ends
 *  up naming (a failed or missed write) is deleted here. */
async function applySlotAction(
  ports: LandingImageBackfillPorts,
  row: LandingImageSlotRow,
  action: 'copy' | 'clear',
  summary: LandingImageBackfillSummary,
): Promise<void> {
  let copyResult: HomepageImageCopyResult | null = null;
  if (action === 'copy' && row.sourceValue) {
    copyResult = await ports.copyImage(row.section, row.sourceValue);
    if (copyResult.kind === 'failed') {
      summary.failed += 1;
      return;
    }
  }
  const freshKey = copiedKeyOf(copyResult);
  const nextCopy = nextLandingSlotCopy(row, copyResult);
  let hasWritten: boolean;
  try {
    hasWritten = await ports.writeSlotCopy(row.id, row.copy, nextCopy);
  } catch (error) {
    await ports.discardUnusedCopy(freshKey);
    throw error;
  }
  if (!hasWritten) {
    summary.raced += 1;
    await ports.discardUnusedCopy(freshKey);
    return;
  }
  if (action === 'clear') {
    summary.cleared += 1;
  } else if (freshKey) {
    summary.copied += 1;
  } else {
    summary.recordedWithoutCopy += 1;
  }
  const previousKey = landingCopyKeyOf(row.section, row.copy);
  if (previousKey && previousKey !== landingCopyKeyOf(row.section, nextCopy)) {
    await ports.deleteReplacedCopy(previousKey);
  }
}

/** One pass over every slot, keyset paged by id. */
export async function runLandingImageBackfill(
  ports: LandingImageBackfillPorts,
  options: LandingImageBackfillOptions,
): Promise<LandingImageBackfillSummary> {
  const summary = emptySummary();
  const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
  let afterId: string | null = null;
  for (;;) {
    const rows = await ports.listSlotRows(afterId, pageSize);
    if (rows.length === 0) break;
    for (const row of rows) {
      summary.examined += 1;
      const action = planLandingImageSlot(row);
      if (action === 'keep') {
        summary.upToDate += 1;
        continue;
      }
      if (action === 'copy') summary.toCopy += 1;
      else summary.toClear += 1;
      if (!options.apply) continue;
      try {
        await applySlotAction(ports, row, action, summary);
      } catch (error) {
        summary.failed += 1;
        ports.log(
          `Homepage image sync could not update a ${row.section} slot: ${describeLandingBackfillError(error)}`,
        );
      }
    }
    const lastRow = rows[rows.length - 1];
    if (!lastRow) break;
    afterId = lastRow.id;
    if (rows.length < pageSize) break;
  }
  return summary;
}

export type ParsedLandingBackfillArguments =
  | { options: { apply: boolean }; errorMessage: null }
  | { options: null; errorMessage: string };

/** `--apply` copies and writes; no flag is a dry run. A `--` before the
 *  flags (as npm passes them) is accepted. Anything else is refused. */
export function parseLandingBackfillArguments(
  argumentList: readonly string[],
): ParsedLandingBackfillArguments {
  let apply = false;
  for (const argument of argumentList) {
    if (argument === '--') continue;
    if (argument === '--apply') {
      apply = true;
      continue;
    }
    return {
      options: null,
      errorMessage: `Unknown argument "${argument}". Use --apply to copy and write; no flag is a dry run.`,
    };
  }
  return { options: { apply }, errorMessage: null };
}

/** The summary as printed lines: counts alone, with no key and no id. */
export function formatLandingBackfillSummary(
  apply: boolean,
  summary: LandingImageBackfillSummary,
): string[] {
  const lines = [
    apply
      ? 'Homepage image backfill (applied):'
      : 'Homepage image backfill (dry run, nothing written):',
    `  slots examined: ${summary.examined}`,
    `  already up to date: ${summary.upToDate}`,
    `  needing a copy: ${summary.toCopy}`,
    `  needing a stale copy cleared: ${summary.toClear}`,
  ];
  if (apply) {
    lines.push(
      `  copies written: ${summary.copied}`,
      `  sources recorded with no copy (external URL or missing object): ${summary.recordedWithoutCopy}`,
      `  stale copies cleared: ${summary.cleared}`,
      `  skipped, edited during the run: ${summary.raced}`,
      `  failed: ${summary.failed}`,
    );
  }
  return lines;
}
