import { toImageUrl } from '../common/image-url';
import {
  CINEMA_LIMITS,
  type CinemaCreditRole,
  type CinemaCuratorRole,
  type CinemaFormat,
  type CinemaIdentityTag,
  type CinemaMadeBy,
  type CinemaMood,
  type CinemaOpenCallType,
  type CinemaTitleKind,
} from './cinema.constants';
import type { CinemaCaptionTrack } from './entities/cinema-caption-track.entity';
import type { CinemaCollection as CinemaCollectionEntity } from './entities/cinema-collection.entity';
import type { CinemaContentNote as CinemaContentNoteEntity } from './entities/cinema-content-note.entity';
import type { CinemaOpenCall as CinemaOpenCallEntity } from './entities/cinema-open-call.entity';
import { type CinemaTitle, TitleKind } from './entities/cinema-title.entity';

// Wire shapes of contract sections 3.2 and 3.3. Every member read maps its
// rows through these types, so the frontend mirror in
// `src/features/cinema/api/cinema.types.ts` has one source to copy.

export interface CinemaPersonaRef {
  id: string;
  handle: string;
  name: string;
  kind: string;
  avatarUrl: string | null;
}

export interface CinemaPersonaProfile extends CinemaPersonaRef {
  bio: string | null;
  city: string | null;
  coverUrl: string | null;
}

export interface CinemaMyProgress {
  positionSeconds: number;
  finished: boolean;
}

export interface CinemaTitleCard {
  id: string;
  slug: string;
  kind: CinemaTitleKind;
  title: string;
  format: CinemaFormat | null;
  year: number | null;
  countries: string[];
  durationSeconds: number | null;
  coverImageUrl: string | null;
  directors: { name: string; persona: CinemaPersonaRef | null }[];
  captionLanguages: string[];
  moods: CinemaMood[];
  publishedAt: string;
  myProgress: CinemaMyProgress | null;
}

export interface CinemaCredit {
  id: string;
  role: CinemaCreditRole;
  displayName: string;
  persona: CinemaPersonaRef | null;
  position: number;
  isMine: boolean;
  myIdentityTags: CinemaIdentityTag[] | null;
}

export interface CinemaContentNote {
  id: string;
  topic: string;
  detail: string | null;
  startSeconds: number | null;
  endSeconds: number | null;
  position: number;
}

export interface CinemaCaptionTrackRef {
  id: string;
  language: string;
  label: string;
  isClosedCaptions: boolean;
}

export interface CinemaTitleDetail extends CinemaTitleCard {
  description: string | null;
  directorStatement: string | null;
  spokenLanguages: string[];
  captionTracks: CinemaCaptionTrackRef[];
  hasPhotosensitivityWarning: boolean;
  credits: CinemaCredit[];
  contentNotes: CinemaContentNote[];
  collections: CinemaCollectionCard[];
  related: CinemaTitleCard[];
}

export interface CinemaFacet<V> {
  value: V;
  count: number;
}

export interface CinemaBrowseFacets {
  formats: CinemaFacet<CinemaFormat>[];
  madeBy: CinemaFacet<CinemaMadeBy>[];
  countries: CinemaFacet<string>[];
  captionLanguages: CinemaFacet<string>[];
  moods: CinemaFacet<CinemaMood>[];
}

export interface CinemaCuratorRef {
  persona: CinemaPersonaRef;
  role: CinemaCuratorRole;
}

export interface CinemaCollectionCard {
  id: string;
  slug: string;
  title: string;
  tagline: string | null;
  coverImageUrl: string | null;
  isShortsShelf: boolean;
  titleCount: number;
  curators: CinemaCuratorRef[];
  publishedAt: string;
}

export interface CinemaCollection extends CinemaCollectionCard {
  essay: string | null;
  entries: {
    title: CinemaTitleCard;
    position: number;
    whyNote: string | null;
    whyCurator: CinemaPersonaRef | null;
  }[];
}

export interface CinemaPick {
  title: CinemaTitleCard;
  position: number;
  note: string | null;
  curator: CinemaPersonaRef | null;
}

export interface CinemaOpenCall {
  id: string;
  slug: string;
  title: string;
  callType: CinemaOpenCallType;
  brief: string;
  details: { label: string; value: string }[];
  deadlineAt: string;
  isOpen: boolean;
  publishedAt: string;
}

export interface CinemaContinueItem {
  title: CinemaTitleCard;
  positionSeconds: number;
  updatedAt: string;
}

export interface CinemaHome {
  week: { startsOn: string } | null;
  cover: CinemaPick | null;
  picks: CinemaPick[];
  newArrivals: CinemaTitleCard[];
  collections: CinemaCollectionCard[];
  shorts: CinemaTitleCard[];
  openCalls: CinemaOpenCall[];
  continueWatching: CinemaContinueItem[];
}

export interface CinemaMadeHere {
  shelves: { collection: CinemaCollectionCard; titles: CinemaTitleCard[] }[];
  makers: CinemaPersonaRef[];
  continueWatching: CinemaContinueItem[];
}

export interface CinemaFilmmaker {
  persona: CinemaPersonaProfile;
  filmography: { title: CinemaTitleCard; roles: CinemaCreditRole[] }[];
}

/** One film in a filmmaker's filmography, with the roles they held on it. */
export type CinemaFilmographyEntry = CinemaFilmmaker['filmography'][number];

/** The films a member's persona carries, for the viewer's own Cinema access. */
export interface CinemaPersonaFilms {
  films: CinemaFilmographyEntry[];
  filmmakerPagePath: string | null;
}

/** The answer when a persona has no films the viewer may see. */
export const EMPTY_CINEMA_PERSONA_FILMS: Readonly<CinemaPersonaFilms> =
  Object.freeze({ films: [], filmmakerPagePath: null });

export interface CinemaCurator {
  persona: CinemaPersonaProfile;
  collections: CinemaCollectionCard[];
  picks: (CinemaPick & { weekStartsOn: string })[];
}

export interface CinemaPlaybackSession {
  hlsUrl: string;
  posterUrl: string;
  storyboardUrl: string;
  expiresAt: string;
  resumePositionSeconds: number;
  durationSeconds: number | null;
  captionTracks: CinemaCaptionTrackRef[];
  isPreview: boolean;
}

export interface CinemaProgressResult {
  positionSeconds: number;
  viewCounted: boolean;
}

/** The persona columns every Cinema persona query selects, in the shape
 *  `CINEMA_PERSONA_COLUMNS_SQL` returns them. */
export interface CinemaPersonaRow {
  id: string;
  handle: string | null;
  display_name: string;
  kind: string;
  avatar_url: string | null;
}

/** Selects the columns of `CinemaPersonaRow` from a `subprofiles` alias named
 *  `persona`. Every Cinema persona query joins that alias through
 *  `linkableCinemaPersonaSql('persona')`. */
export const CINEMA_PERSONA_COLUMNS_SQL =
  '"persona"."id", "persona"."handle", "persona"."display_name", "persona"."kind"::text AS "kind", "persona"."avatar_url"';

/**
 * A persona reference. A persona that reaches this mapper already passed the
 * listenable rule, so it holds a handle; the empty string only covers a row a
 * caller forgot to filter, and the frontend then has no profile path to link.
 */
export function toCinemaPersonaRef(row: CinemaPersonaRow): CinemaPersonaRef {
  return {
    id: row.id,
    handle: row.handle ?? '',
    name: row.display_name,
    kind: row.kind,
    avatarUrl: toImageUrl(row.avatar_url),
  };
}

/** `subprofiles` has no city column, so `city` is always `null` (plan D14). */
export function toCinemaPersonaProfile(
  row: CinemaPersonaRow & { bio: string | null; cover_url: string | null },
): CinemaPersonaProfile {
  return {
    ...toCinemaPersonaRef(row),
    bio: row.bio,
    city: null,
    coverUrl: toImageUrl(row.cover_url),
  };
}

/** True from 97% of a known duration. An unknown duration never finishes. */
export function isFinishedPosition(
  durationSeconds: number | null,
  positionSeconds: number,
): boolean {
  return (
    durationSeconds !== null &&
    positionSeconds >= durationSeconds * CINEMA_LIMITS.finishedFraction
  );
}

/**
 * A card for a title the caller already confirmed visible. `publishedAt`
 * falls back to `createdAt` so a row that slipped past the visibility rule
 * still maps instead of throwing inside a read path.
 */
export function toCinemaTitleCard(
  title: CinemaTitle,
  extras: {
    directors: CinemaTitleCard['directors'];
    captionLanguages: string[];
    myProgress: { positionSeconds: number } | null;
  },
): CinemaTitleCard {
  return {
    id: title.id,
    slug: title.slug,
    kind: title.kind === TitleKind.Short ? 'short' : 'film',
    title: title.title,
    format: title.format,
    year: title.year,
    countries: title.countries,
    durationSeconds: title.durationSeconds,
    coverImageUrl: toImageUrl(title.coverImageUrl),
    directors: extras.directors,
    captionLanguages: extras.captionLanguages,
    moods: title.moods,
    publishedAt: (title.publishedAt ?? title.createdAt).toISOString(),
    myProgress: extras.myProgress
      ? {
          positionSeconds: extras.myProgress.positionSeconds,
          finished: isFinishedPosition(
            title.durationSeconds,
            extras.myProgress.positionSeconds,
          ),
        }
      : null,
  };
}

export function toCinemaCaptionTrackRef(
  track: Pick<
    CinemaCaptionTrack,
    'id' | 'language' | 'label' | 'isClosedCaptions'
  >,
): CinemaCaptionTrackRef {
  return {
    id: track.id,
    language: track.language,
    label: track.label,
    isClosedCaptions: track.isClosedCaptions,
  };
}

export function toCinemaContentNote(
  note: CinemaContentNoteEntity,
): CinemaContentNote {
  return {
    id: note.id,
    topic: note.topic,
    detail: note.detail,
    startSeconds: note.startSeconds,
    endSeconds: note.endSeconds,
    position: note.position,
  };
}

/** An open call is open only while its deadline is still in the future. */
export function toCinemaOpenCall(
  call: CinemaOpenCallEntity,
  now: Date,
): CinemaOpenCall {
  return {
    id: call.id,
    slug: call.slug,
    title: call.title,
    callType: call.callType,
    brief: call.brief,
    details: call.details,
    deadlineAt: call.deadlineAt.toISOString(),
    isOpen: call.deadlineAt.getTime() > now.getTime(),
    publishedAt: (call.publishedAt ?? call.createdAt).toISOString(),
  };
}

/** A collection card. `titleCount` counts visible entries only and
 *  `curators` holds linkable curator personas only; the card loader supplies
 *  both. */
export function toCinemaCollectionCard(
  collection: CinemaCollectionEntity,
  extras: { titleCount: number; curators: CinemaCuratorRef[] },
): CinemaCollectionCard {
  return {
    id: collection.id,
    slug: collection.slug,
    title: collection.title,
    tagline: collection.tagline,
    coverImageUrl: toImageUrl(collection.coverImageUrl),
    isShortsShelf: collection.isShortsShelf,
    titleCount: extras.titleCount,
    curators: extras.curators,
    publishedAt: (collection.publishedAt ?? collection.createdAt).toISOString(),
  };
}
