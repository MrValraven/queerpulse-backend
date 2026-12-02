import { isUUID } from 'class-validator';
import {
  SubprofileLinkVisibility,
  SubprofileStatus,
} from '../subprofiles/entities/subprofile.entity';
import {
  isBareProfessionName,
  personaTitleName,
} from '../subprofiles/persona-title-name';
import { KIND_SEARCH_TERMS } from '../subprofiles/subprofile-kind-search';
import type { SubprofileKind } from '../subprofiles/subprofile-kinds';

/*
 * Studio artist titles. A persona created without a display name carries its
 * profession as its name ("Poet"), and Studio builds artist references in
 * many loaders (release cards, the player, search, landing rows, playlists,
 * credits, supporters, the press kit, claims, radio, related artists, the
 * staff screens). `StudioArtistTitleInterceptor` applies the persona title
 * rule once, over each Studio response, with these helpers: it collects the artist references still carrying a bare
 * profession name, reads the owner names of the LINKED ones in one batched
 * query, and titles them "Owner Name | Poet" through `personaTitleName`, the
 * rule messaging already uses.
 *
 * Privacy: the owner name is read only for linked personas, the same rule as
 * the persona card's `ownerName` (`subprofile-response.ts`). An unlinked
 * persona keeps its bare name, and no owner id ever reaches a response. A
 * `@Public()` Studio route (the landing) is never retitled at all: its body
 * reaches signed-out visitors and a shared cache, so the interceptor skips it
 * and Linked personas keep their bare names there (SEC-134).
 */

/** How deep the walk follows nested objects and arrays. Studio responses nest
 *  an artist at most a few levels down (page, item, release, artist), so this
 *  leaves ample room while bounding the walk on an unexpected shape. */
export const STUDIO_ARTIST_TITLE_MAX_DEPTH = 16;

/** An artist reference as Studio sends it: `StudioArtistRef`, the landing
 *  persona (no id on public landing rows) and the credit `StudioPersonaRef`
 *  all share these keys. */
export interface StudioArtistRefShape {
  id?: string;
  handle: string;
  name: string;
  kind: SubprofileKind;
  avatarUrl: string | null;
}

/** The persona keys a response holds bare-named references for: ids where the
 *  reference carries one, handles for the landing rows that carry none. */
export interface StudioBareArtistKeys {
  personaIds: string[];
  personaHandles: string[];
}

/** The linked owners' names, keyed the same two ways. */
export interface StudioArtistOwnerNames {
  ownerNameByPersonaId: ReadonlyMap<string, string>;
  ownerNameByPersonaHandle: ReadonlyMap<string, string>;
}

/**
 * `$1` persona ids, `$2` persona handles. One row per LINKED persona matched
 * by id, or by handle among published personas (a published handle is unique,
 * `UQ_subprofiles_handle`). The owner name mirrors `personaOwnerName` in
 * `identities.service.ts`: the profile's first and last name joined.
 */
export const STUDIO_ARTIST_OWNER_NAMES_SQL = `SELECT "persona"."id" AS "persona_id",
       "persona"."handle" AS "persona_handle",
       ("persona"."status" = '${SubprofileStatus.Published}') AS "is_published",
       NULLIF(btrim("owner_profile"."first_name" || ' ' || "owner_profile"."last_name"), '') AS "owner_name"
  FROM "subprofiles" "persona"
 INNER JOIN "profiles" "owner_profile"
    ON "owner_profile"."user_id" = "persona"."user_id"
 WHERE "persona"."link_visibility" = '${SubprofileLinkVisibility.Linked}'
   AND ("persona"."id" = ANY($1::uuid[])
     OR ("persona"."handle" = ANY($2::text[])
         AND "persona"."status" = '${SubprofileStatus.Published}'))`;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isSubprofileKind(value: unknown): value is SubprofileKind {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(KIND_SEARCH_TERMS, value)
  );
}

/** True for an object shaped like a Studio artist reference: string handle
 *  and name, a known persona kind, an `avatarUrl` key, and an id that is
 *  either a string or absent. */
export function isStudioArtistRefShape(
  value: unknown,
): value is StudioArtistRefShape {
  if (!isPlainRecord(value)) return false;
  const hasUsableId = !('id' in value) || typeof value.id === 'string';
  return (
    hasUsableId &&
    typeof value.handle === 'string' &&
    typeof value.name === 'string' &&
    isSubprofileKind(value.kind) &&
    'avatarUrl' in value
  );
}

/** An artist reference whose name is still its profession label. */
function isBareArtistRef(value: unknown): value is StudioArtistRefShape {
  return (
    isStudioArtistRefShape(value) &&
    isBareProfessionName({ displayName: value.name, kind: value.kind })
  );
}

/** Every bare-named artist reference in a response, as lookup keys. A
 *  reference with an id that is not a uuid cannot be a persona and is left
 *  out; one with no id is looked up by its handle. */
export function collectBareArtistKeys(body: unknown): StudioBareArtistKeys {
  const personaIds = new Set<string>();
  const personaHandles = new Set<string>();

  const visit = (value: unknown, depth: number): void => {
    if (depth > STUDIO_ARTIST_TITLE_MAX_DEPTH) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (!isPlainRecord(value)) return;
    if (isBareArtistRef(value)) {
      if (value.id === undefined) {
        if (value.handle !== '') personaHandles.add(value.handle);
      } else if (isUUID(value.id)) {
        personaIds.add(value.id);
      }
    }
    for (const child of Object.values(value)) visit(child, depth + 1);
  };

  visit(body, 0);
  return {
    personaIds: [...personaIds],
    personaHandles: [...personaHandles],
  };
}

/** True when the collect step found nothing to look up. */
export function hasNoBareArtistKeys(keys: StudioBareArtistKeys): boolean {
  return keys.personaIds.length === 0 && keys.personaHandles.length === 0;
}

function textOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** Maps `STUDIO_ARTIST_OWNER_NAMES_SQL` rows to the two lookups. A handle
 *  maps only from a published row, the rows its uniqueness covers. */
export function ownerNamesFromRows(
  rows: readonly unknown[],
): StudioArtistOwnerNames {
  const ownerNameByPersonaId = new Map<string, string>();
  const ownerNameByPersonaHandle = new Map<string, string>();
  for (const row of rows) {
    if (!isPlainRecord(row)) continue;
    const ownerName = textOrNull(row.owner_name)?.trim() ?? '';
    if (ownerName === '') continue;
    const personaId = textOrNull(row.persona_id);
    if (personaId !== null) ownerNameByPersonaId.set(personaId, ownerName);
    const personaHandle = textOrNull(row.persona_handle);
    if (personaHandle !== null && row.is_published === true) {
      ownerNameByPersonaHandle.set(personaHandle, ownerName);
    }
  }
  return { ownerNameByPersonaId, ownerNameByPersonaHandle };
}

/** The new title for a bare-named reference with a known linked owner, or
 *  null when the reference keeps its name. */
function titleFor(
  value: unknown,
  ownerNames: StudioArtistOwnerNames,
): string | null {
  if (!isBareArtistRef(value)) return null;
  const ownerName =
    value.id === undefined
      ? ownerNames.ownerNameByPersonaHandle.get(value.handle)
      : ownerNames.ownerNameByPersonaId.get(value.id);
  if (ownerName === undefined) return null;
  const title = personaTitleName({
    displayName: value.name,
    kind: value.kind,
    ownerName,
  });
  return title === value.name ? null : title;
}

/**
 * The response with every bare-named, linked artist reference retitled. The
 * input is never mutated: a changed reference is a fresh object, and so is
 * each object or array on the path to it, while untouched branches are shared
 * as they are. That keeps any memoized payload (the landing memo in
 * `StudioLandingReadService`) exactly as its loader built it.
 *
 * A sibling `<key>Name` string that repeats a retitled reference's old name
 * follows it, so a claim's `track.artistName` reads the same title as
 * `track.artist.name`.
 */
export function retitleArtistRefs(
  body: unknown,
  ownerNames: StudioArtistOwnerNames,
): unknown {
  const visit = (value: unknown, depth: number): unknown => {
    if (depth > STUDIO_ARTIST_TITLE_MAX_DEPTH) return value;
    if (Array.isArray(value)) {
      let changedItems: unknown[] | null = null;
      value.forEach((item: unknown, index: number) => {
        const nextItem = visit(item, depth + 1);
        if (nextItem === item) return;
        changedItems ??= [...(value as unknown[])];
        changedItems[index] = nextItem;
      });
      return changedItems ?? value;
    }
    if (!isPlainRecord(value)) return value;

    const ownTitle = titleFor(value, ownerNames);
    let changedRecord: Record<string, unknown> | null =
      ownTitle === null ? null : { ...value, name: ownTitle };
    for (const [key, child] of Object.entries(value)) {
      const nextChild = visit(child, depth + 1);
      if (nextChild === child) continue;
      changedRecord ??= { ...value };
      changedRecord[key] = nextChild;
      const siblingNameKey = `${key}Name`;
      const siblingName = value[siblingNameKey];
      if (
        isStudioArtistRefShape(child) &&
        isStudioArtistRefShape(nextChild) &&
        typeof siblingName === 'string' &&
        siblingName.trim() === child.name.trim()
      ) {
        changedRecord[siblingNameKey] = nextChild.name;
      }
    }
    return changedRecord ?? value;
  };

  return visit(body, 0);
}
