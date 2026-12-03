import type { CurrentUserData } from '../auth/decorators/current-user.decorator';
import { cropFor } from '../media-crops/crop-response';
import type { CropRect } from '../media-crops/crop-rect';
import {
  personaItemImageTargetRef,
  type PersonaItemImageSlot,
} from '../public-copies/eligibility/persona.eligibility';
import { PublicCopySurface } from '../public-copies/entities/public-copy.entity';
import type {
  PublicCopiesService,
  PublicCopyTarget,
} from '../public-copies/public-copies.service';
import { toBareKey } from '../storage/bare-key';
import { UserStatus } from '../users/entities/user.entity';
import type { Subprofile } from './entities/subprofile.entity';
import type {
  ItemStructured,
  SubprofileItem,
} from './entities/subprofile-item.entity';
import { visibleItemsForKind } from './subprofile-kinds';

/**
 * Members-only images: whether a persona read answers with public copies.
 *
 * Every `/files/*` object is served to signed-in active members only, so a
 * viewer who is not one (signed out, or signed in on a suspended or
 * deactivated account) gets each persona image as a public copy
 * (`public-copies/<uuid>/<uuid><ext>`). Owners and co-owners keep the stored
 * keys: the files route serves an owner their own uploads. An active member
 * keeps them too.
 *
 * Call it only after the persona's public gate passed for this viewer
 * (`assertPublicViewVisible`): for a viewer who is not an active member that
 * gate admits an Open, published, unlinked persona alone, which is exactly
 * the page `PERSONA_PUBLIC_COPY_SQL` serves copies for.
 */
export function isPublicCopyAudience(
  viewer: CurrentUserData | undefined,
  isOwner: boolean,
): boolean {
  return !isOwner && viewer?.status !== UserStatus.Active;
}

/** The persona, its items and the crop lookup with every image swapped for
 *  its public copy value, ready for `toPublicDTO`. */
export interface PersonaPublicImageSource {
  persona: Subprofile;
  items: SubprofileItem[];
  crops: Map<string, CropRect>;
}

/**
 * Swaps the persona avatar (`persona-avatar`), cover (`persona-cover`) and
 * every image of every item the persona's kind shows (`persona-item`, one
 * target per slot: `personaItemImageTargetRef`) for its public copy value
 * (`PublicCopiesService.publicValuesFor`, one read for the whole page).
 * `toPublicDTO` then wraps each with `toImageUrl` as it does a stored key. A
 * slot whose copy fails or whose value is unusable reads as no image: null
 * for a column, "" for a nested ref (the `mapItemImageRefs` convention).
 * Each copy keeps the crop its source had. The entities passed in are left
 * as loaded.
 */
export async function withPublicCopyImages(
  publicCopies: PublicCopiesService,
  persona: Subprofile,
  items: SubprofileItem[],
  crops: Map<string, CropRect>,
): Promise<PersonaPublicImageSource> {
  const batch = new PublicImageBatch();
  const itemSlotOf = (
    item: SubprofileItem,
    slot: PersonaItemImageSlot,
    storedValue: string | null | undefined,
  ): number | null =>
    batch.add(
      {
        surface: PublicCopySurface.PersonaItem,
        subprofileId: persona.id,
        targetRef: personaItemImageTargetRef(item.id, slot),
      },
      storedValue,
    );

  const avatarSlot = batch.add(
    { surface: PublicCopySurface.PersonaAvatar, subprofileId: persona.id },
    persona.avatarUrl,
  );
  const coverSlot = batch.add(
    { surface: PublicCopySurface.PersonaCover, subprofileId: persona.id },
    persona.coverUrl,
  );
  const itemSlots = visibleItemsForKind(persona.kind, items).map((item) => ({
    item,
    imageSlot: itemSlotOf(item, { kind: 'image' }, item.imageUrl),
    structuredSlots: structuredSlotsOf(item, itemSlotOf),
  }));

  const publicValues = await publicCopies.publicValuesFor(
    batch.targets,
    batch.storedValues,
  );
  const publicCrops = new Map(crops);
  batch.storedValues.forEach((storedValue, slot) => {
    const publicValue = publicValues[slot];
    const crop = cropFor(storedValue, crops);
    if (publicValue && crop) {
      publicCrops.set(toBareKey(publicValue), crop);
    }
  });
  const valueAt = (slot: number | null): string | null =>
    slot === null ? null : (publicValues[slot] ?? null);

  return {
    persona: {
      ...persona,
      avatarUrl: valueAt(avatarSlot),
      coverUrl: valueAt(coverSlot),
    },
    items: itemSlots.map(({ item, imageSlot, structuredSlots }) => ({
      ...item,
      imageUrl: valueAt(imageSlot),
      structured: publicStructuredOf(item, structuredSlots, valueAt),
    })),
    crops: publicCrops,
  };
}

// The images of one persona read, gathered so their public copies are read
// in one batch. `add` answers the slot a value's copy comes back at, or null
// for an empty value (no image).
class PublicImageBatch {
  readonly targets: PublicCopyTarget[] = [];
  readonly storedValues: string[] = [];

  add(
    target: PublicCopyTarget,
    storedValue: string | null | undefined,
  ): number | null {
    if (!storedValue) {
      return null;
    }
    this.targets.push(target);
    this.storedValues.push(storedValue);
    return this.targets.length - 1;
  }
}

// The batch slots of an item's nested image refs (the cover-up "before"
// photo and each session photo, as `listItemImageRefs` lists them).
interface StructuredImageSlots {
  beforeImageSlot: number | null;
  sessionImageSlots: (number | null)[];
}

function structuredSlotsOf(
  item: SubprofileItem,
  itemSlotOf: (
    item: SubprofileItem,
    slot: PersonaItemImageSlot,
    storedValue: string | null | undefined,
  ) => number | null,
): StructuredImageSlots {
  const coverUp = item.structured?.coverUp;
  const sessions = item.structured?.sessions;
  return {
    beforeImageSlot: itemSlotOf(
      item,
      { kind: 'cover-up-before' },
      coverUp?.beforeImageUrl,
    ),
    sessionImageSlots: Array.isArray(sessions)
      ? sessions.map((session, index) =>
          itemSlotOf(item, { kind: 'session', index }, session?.imageUrl),
        )
      : [],
  };
}

// The item's `structured` with its nested image refs swapped for public copy
// values, on a copy. A ref with no copy reads as "".
function publicStructuredOf(
  item: SubprofileItem,
  structuredSlots: StructuredImageSlots,
  valueAt: (slot: number | null) => string | null,
): ItemStructured | null {
  const storedStructured = item.structured;
  if (!storedStructured) {
    return storedStructured ?? null;
  }
  const structured: ItemStructured = { ...storedStructured };
  const coverUp = storedStructured.coverUp;
  const sessions = storedStructured.sessions;
  if (coverUp?.beforeImageUrl) {
    structured.coverUp = {
      ...coverUp,
      beforeImageUrl: valueAt(structuredSlots.beforeImageSlot) ?? '',
    };
  }
  if (Array.isArray(sessions)) {
    structured.sessions = sessions.map((session, index) =>
      session?.imageUrl
        ? {
            ...session,
            imageUrl:
              valueAt(structuredSlots.sessionImageSlots[index] ?? null) ?? '',
          }
        : session,
    );
  }
  return structured;
}
