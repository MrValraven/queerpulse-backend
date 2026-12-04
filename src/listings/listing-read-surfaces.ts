import { ArrayContains, FindOptionsWhere, Not } from 'typeorm';
import type { ContentModerationService } from '../content-moderation/content-moderation.service';
import { LISTING_MODERATION_SUBJECT } from '../content-moderation/moderation-subject';
import {
  Listing,
  ListingOperatingState,
  ListingStatus,
} from './entities/listing.entity';
import {
  ADULT_LISTING_CATEGORY_SLUG,
  isAdultListing,
} from './listing-categories';

/*
 * Listing read surfaces: every place that lists, shows, links or names a
 * business listing to someone, and which of five facts hides it there. One
 * row per surface in `LISTING_READ_SURFACES` states each fact and where it is
 * applied: in SQL, in TypeORM find options, or on loaded rows. Changing who
 * sees a listing on a surface means changing its row here.
 *
 * The five facts:
 *  - `live`: the moderation lifecycle reached `live`,
 *  - `shown`: its owner has not paused it (`is_hidden_by_owner`),
 *  - `takedown`: no moderator hid or removed it (`LISTING_MODERATION_SUBJECT`,
 *    keyed by slug, either listing subject type),
 *  - `trading`: the business is not permanently closed,
 *  - `adult`: the 18+ category, left out, kept alone, or left out for a
 *    viewer who is not an active member.
 *
 * Four ways in, one per placement:
 *  - `listingReadSql`: the SQL-placed facts as one parenthesised boolean,
 *    literals inlined and nothing bound, so it fits a query builder's
 *    `where`/`andWhere` and raw SQL with positional parameters alike,
 *  - `listingReadFindWhere`: the find-placed facts as a `where` spread,
 *  - `listingReadFailingFacts`: the row-placed facts that fail on one row,
 *    given whether it is taken down,
 *  - `keepListingReadRows` / `isListingReadable`: the row-placed facts on
 *    loaded rows, with one batched takedown read.
 *
 * A fact a surface does not apply says why: `skip` is deliberate (the row's
 * comment names the reason) and `gap` is pinned as found, an accidental-looking
 * omission listed for a later decision. Neither renders anything.
 */

/** One fact a surface may hide a listing on. */
export type ListingReadFact =
  'live' | 'shown' | 'takedown' | 'trading' | 'adult';

/** Every fact, in the order the SQL renderer writes its clauses. */
export const LISTING_READ_FACTS: readonly ListingReadFact[] = [
  'live',
  'shown',
  'takedown',
  'trading',
  'adult',
];

/** Where a fact is applied: in SQL, in find options, or on loaded rows. */
export type ListingReadPlacement = 'sql' | 'find' | 'row';

/** A fact left unapplied: `skip` on purpose, `gap` pinned as found. */
export type ListingReadOff = 'skip' | 'gap';

/** A plain fact's rule: where it applies, or why it does not. */
export type ListingFactRule = ListingReadPlacement | ListingReadOff;

/** Takedowns need a `content_moderation` read, which find options cannot express. */
export type ListingTakedownRule = 'sql' | 'row' | ListingReadOff;

/**
 * Which listings the 18+ fact keeps: `nonAdult` leaves the category out,
 * `adultOnly` keeps it alone, `nonAdultUnlessActiveMember` leaves it out
 * unless the viewer is an active member (the caller says which).
 */
export type ListingAdultKeep =
  'nonAdult' | 'adultOnly' | 'nonAdultUnlessActiveMember';

export type ListingAdultRule =
  | ListingReadOff
  | { readonly at: ListingReadPlacement; readonly keep: ListingAdultKeep };

/** One surface's row in `LISTING_READ_SURFACES`. */
export interface ListingReadSurfaceSpec {
  readonly live: ListingFactRule;
  readonly shown: ListingFactRule;
  readonly takedown: ListingTakedownRule;
  readonly trading: ListingFactRule;
  readonly adult: ListingAdultRule;
}

const NON_ADULT_IN_SQL = { at: 'sql', keep: 'nonAdult' } as const;
const NON_ADULT_IN_FIND = { at: 'find', keep: 'nonAdult' } as const;

/**
 * Which listings each surface hides, and where. The single place to change a
 * visibility rule for a surface: the renderers below read nothing else. Each
 * row's comment names the call sites it serves.
 */
export const LISTING_READ_SURFACES = {
  // `DirectoryService.buildDirectoryFilters` for `listDirectory`,
  // `listDirectoryPage` (facets included), `searchListedListings` (global
  // search and the admin partner picker). Every fact in SQL, so `take` and
  // the totals stay honest.
  directoryGrid: {
    live: 'sql',
    shown: 'sql',
    takedown: 'sql',
    trading: 'sql',
    adult: NON_ADULT_IN_SQL,
  },
  // `DirectoryService.listAdultDirectory`: the grid with the 18+ fact inverted.
  adultDirectory: {
    live: 'sql',
    shown: 'sql',
    takedown: 'sql',
    trading: 'sql',
    adult: { at: 'sql', keep: 'adultOnly' },
  },
  // `DirectoryService.listPartnerSpaces`. Every fact in SQL, so `take` keeps
  // its full page.
  partnerSpaces: {
    live: 'sql',
    shown: 'sql',
    takedown: 'sql',
    trading: 'sql',
    adult: NON_ADULT_IN_SQL,
  },
  // `DirectoryService.listDirectoryPartners`, the admin-picked partner cards.
  directoryPartners: {
    live: 'find',
    shown: 'find',
    takedown: 'row',
    trading: 'find',
    adult: NON_ADULT_IN_FIND,
  },
  // `partnerPublicStateOf`: the admin's view of `directoryPartners`, every
  // fact on the row so the admin sees which one fails.
  partnerPublicState: {
    live: 'row',
    shown: 'row',
    takedown: 'row',
    trading: 'row',
    adult: { at: 'row', keep: 'nonAdult' },
  },
  // `DirectoryService.listByMemberSlug`, "businesses run by" on a profile.
  // Every fact in SQL, so `take` keeps its full page.
  runByMemberStrip: {
    live: 'sql',
    shown: 'sql',
    takedown: 'sql',
    trading: 'sql',
    adult: NON_ADULT_IN_SQL,
  },
  // `DirectoryService.listSafeSpaces`, the hub and its stats. Every fact in
  // SQL, so `take` keeps its full page and every stat counts listed spaces.
  safeSpacesHub: {
    live: 'sql',
    shown: 'sql',
    takedown: 'sql',
    trading: 'sql',
    adult: NON_ADULT_IN_SQL,
  },
  // `DirectoryService.loadLiveOr404`: the detail page, its reviews, review
  // writes and helpful votes. A permanently closed business keeps its page
  // (links, reviews and the closure notice survive), and the page is members
  // only, so an 18+ listing reads like any other.
  listingDetail: {
    live: 'find',
    shown: 'find',
    takedown: 'row',
    trading: 'skip',
    adult: 'skip',
  },
  // `DirectoryService.getSafeSpaceBySlug`. A closed space keeps its page as
  // `listingDetail` does, and an 18+ space opens like any other: the route is
  // members only, the same gate as `listingDetail`.
  safeSpaceDetail: {
    live: 'find',
    shown: 'find',
    takedown: 'row',
    trading: 'skip',
    adult: 'skip',
  },
  // `isPubliclyLinkableListing`: the moved banner's successor
  // (`DirectoryService.resolveMovedToListing`), the owner's successor save and
  // the successor picker's per-row check (`ListingsService.successorRefusal`).
  movedSuccessor: {
    live: 'row',
    shown: 'row',
    takedown: 'row',
    trading: 'row',
    adult: { at: 'row', keep: 'nonAdult' },
  },
  // `ListingsService.listMovedToCandidates`: the query only narrows the rows
  // it reads; `movedSuccessor` decides each one.
  movedSuccessorPicker: {
    live: 'find',
    shown: 'find',
    takedown: 'skip',
    trading: 'skip',
    adult: 'skip',
  },
  // `ListingEnquiriesService.loadLiveOr404`, contact-the-business from the
  // detail page: the `listingDetail` facts.
  enquiryContact: {
    live: 'find',
    shown: 'find',
    takedown: 'row',
    trading: 'skip',
    adult: 'skip',
  },
  // `ListingEditSuggestionsService.loadLiveOr404`, suggest-an-edit from the
  // detail page: the `listingDetail` facts, takedown included.
  editSuggestion: {
    live: 'find',
    shown: 'find',
    takedown: 'row',
    trading: 'skip',
    adult: 'skip',
  },
  // `ListingLookupService.findLive`: the venue's name and slug on an event.
  // An event that happened at a venue happened there, whether the venue has
  // since shut, paused or been withheld; only a listing that never went live
  // has no page to name.
  venueOnEvent: {
    live: 'find',
    shown: 'skip',
    takedown: 'skip',
    trading: 'skip',
    adult: 'skip',
  },
  // `ListingLookupService.isPublicPageRendered`: the venue's pin and address
  // on an event, only while its own page renders. The row arrives through
  // `venueOnEvent`, so it is already live.
  venuePinAndAddress: {
    live: 'skip',
    shown: 'row',
    takedown: 'row',
    trading: 'skip',
    adult: 'skip',
  },
  // `ListingLookupService.findAttachable` (and `findLinkable`): a new venue
  // link on an event. Online and mobile listings are left out at the site,
  // and a taken-down venue is refused like a missing one.
  venueAttach: {
    live: 'find',
    shown: 'find',
    takedown: 'row',
    trading: 'find',
    adult: NON_ADULT_IN_FIND,
  },
  // `ListingRunByService.assertCanRunGatherings`: naming a "Run by" business.
  // An 18+ business cannot run an event, the same rule as `venueAttach`.
  runByAttach: {
    live: 'find',
    shown: 'find',
    takedown: 'row',
    trading: 'find',
    adult: NON_ADULT_IN_FIND,
  },
  // `ListingRunByService.resolveForDisplay`: the "Run by" line. A permanently
  // closed business keeps its line, since its page stays up.
  runByDisplay: {
    live: 'find',
    shown: 'find',
    takedown: 'row',
    trading: 'skip',
    adult: 'skip',
  },
  // `ListingsService.listManaged`, the "Run by one of your businesses"
  // picker. The takedown is left to `runByAttach`, which answers it with a 400.
  // An 18+ business is left out, since `runByAttach` refuses it.
  runByPicker: {
    live: 'find',
    shown: 'find',
    takedown: 'skip',
    trading: 'find',
    adult: NON_ADULT_IN_FIND,
  },
  // `publiclyVisibleListingSql`: the "Meet the team" reads
  // (`ListingTeamLinksService` search and links,
  // `ListingTeamMemberLinksService`, `readListingFacts`).
  teamPublic: {
    live: 'sql',
    shown: 'sql',
    takedown: 'sql',
    trading: 'skip',
    adult: 'skip',
  },
  // `loadWorksAt`: a persona's "works at" list. An 18+ listing appears only to
  // an active member viewer.
  worksAt: {
    live: 'sql',
    shown: 'sql',
    takedown: 'sql',
    trading: 'skip',
    adult: { at: 'sql', keep: 'nonAdultUnlessActiveMember' },
  },
  // `IdentitiesService.publicListingIdsWithPhoto`: a business identity's
  // avatar. The site prechecks live and shown on its loaded rows only to skip
  // the query; the SQL decides.
  identityAvatar: {
    live: 'sql',
    shown: 'sql',
    takedown: 'sql',
    trading: 'skip',
    adult: 'skip',
  },
  // `AdminCreatorDraftRowsService.findListingsById`: the listing link on an
  // admin creator draft row. Every listing loads so its name still shows;
  // the slug links only while the detail page opens (the `listingDetail`
  // facts, all decided on the row).
  creatorDraftLink: {
    live: 'row',
    shown: 'row',
    takedown: 'row',
    trading: 'skip',
    adult: 'skip',
  },
  // `InquiriesService.resolveListings`: the `isPublic` flag on an admin
  // correction row, true only while the listing's detail page opens.
  inquiryStatus: {
    live: 'row',
    shown: 'row',
    takedown: 'row',
    trading: 'skip',
    adult: 'skip',
  },
  // `SavedAvailabilityService.resolveListings`: whether a saved business still
  // opens. A permanently closed business stays available, as its page does.
  savedAvailability: {
    live: 'sql',
    shown: 'sql',
    takedown: 'sql',
    trading: 'skip',
    adult: 'skip',
  },
  // `MentionNameResolveService` business mentions: the name a mention renders,
  // only for a listing whose detail page opens (`listingDetail`).
  mention: {
    live: 'find',
    shown: 'find',
    takedown: 'row',
    trading: 'skip',
    adult: 'skip',
  },
  // `SafeSpaceBadgeService.resolvePublicSpaceBySlug`, flagging a safe space:
  // the `safeSpaceDetail` facts.
  safeSpaceFlag: {
    live: 'find',
    shown: 'find',
    takedown: 'row',
    trading: 'skip',
    adult: 'skip',
  },
  // `SafeSpaceVouchesService.resolveVouchableSpace`, vouching for a safe
  // space: the `safeSpaceDetail` facts.
  safeSpaceVouch: {
    live: 'find',
    shown: 'find',
    takedown: 'row',
    trading: 'skip',
    adult: 'skip',
  },
  // `SafeSpaceBadgeService.listReReviewDue` and `countReReviewDue`: the staff
  // re-review queue, every live verified badge whatever its owner or a
  // moderator did since.
  safeSpaceReReview: {
    live: 'sql',
    shown: 'skip',
    takedown: 'skip',
    trading: 'skip',
    adult: 'skip',
  },
  // `ListingsService.findSimilar`, the submission wizard's duplicate check:
  // a listing it names is one the submitter could open. An 18+ listing shows
  // only to an active member, as on `worksAt`.
  duplicateCheck: {
    live: 'sql',
    shown: 'sql',
    takedown: 'sql',
    trading: 'skip',
    adult: { at: 'sql', keep: 'nonAdultUnlessActiveMember' },
  },
  // `ListingsService.updatePhotoFraming`: 403 over 404 for an outsider only
  // on a listing the detail page shows, so a taken-down one answers 404.
  photoFramingOutsider: {
    live: 'row',
    shown: 'row',
    takedown: 'row',
    trading: 'skip',
    adult: 'skip',
  },
  // `toMySuggestedListingDTO`: `publicSlug`, and whether another business's
  // listing shows its state to the member who suggested it. A taken-down
  // listing gets neither.
  mySuggestionLink: {
    live: 'row',
    shown: 'row',
    takedown: 'row',
    trading: 'skip',
    adult: 'skip',
  },
  // `LISTING_WITHDRAWN_SQL` in `public-media-reference-route.ts`, read through
  // `listingWithdrawnSql`: a listing photo stops being public media once the
  // listing is out of review, paused by its owner or taken down.
  publicMedia: {
    live: 'sql',
    shown: 'sql',
    takedown: 'sql',
    trading: 'skip',
    adult: 'skip',
  },
} as const satisfies Record<string, ListingReadSurfaceSpec>;

/** Every surface name in `LISTING_READ_SURFACES`. */
export type ListingReadSurface = keyof typeof LISTING_READ_SURFACES;

type ListingReadSurfaceRecord = typeof LISTING_READ_SURFACES;

type PlacementOfAdult<Rule> = Rule extends { readonly at: infer At }
  ? At
  : never;

/** The placements a surface's row uses, across all five facts. */
type PlacementsOf<Surface extends ListingReadSurface> =
  | ListingReadSurfaceRecord[Surface]['live']
  | ListingReadSurfaceRecord[Surface]['shown']
  | ListingReadSurfaceRecord[Surface]['takedown']
  | ListingReadSurfaceRecord[Surface]['trading']
  | PlacementOfAdult<ListingReadSurfaceRecord[Surface]['adult']>;

type SurfaceWithPlacement<Placement extends ListingReadPlacement> = {
  [Surface in ListingReadSurface]: Placement extends PlacementsOf<Surface>
    ? Surface
    : never;
}[ListingReadSurface];

/** The surfaces that place at least one fact in SQL. */
export type ListingSqlSurface = SurfaceWithPlacement<'sql'>;
/** The surfaces that place at least one fact in find options. */
export type ListingFindSurface = SurfaceWithPlacement<'find'>;
/** The surfaces that place at least one fact on loaded rows. */
export type ListingRowSurface = SurfaceWithPlacement<'row'>;

/** The viewer fact a surface's 18+ rule reads. */
export interface ListingReadViewer {
  readonly isActiveMember: boolean;
}

/** `[viewer]` for a surface whose 18+ rule depends on the viewer, `[]` for the rest. */
export type ListingReadViewerArgument<Surface extends ListingReadSurface> =
  ListingReadSurfaceRecord[Surface]['adult'] extends {
    readonly keep: 'nonAdultUnlessActiveMember';
  }
    ? [viewer: ListingReadViewer]
    : [];

type RowColumnsOf<Spec extends ListingReadSurfaceSpec> =
  | (Spec['live'] extends 'row' ? 'status' : never)
  | (Spec['shown'] extends 'row' ? 'isHiddenByOwner' : never)
  | (Spec['takedown'] extends 'row' ? 'slug' : never)
  | (Spec['trading'] extends 'row' ? 'operatingState' : never)
  | (Spec['adult'] extends { readonly at: 'row' } ? 'cats' : never);

/** The listing columns a surface's row-placed facts read; a caller's `select` must include them. */
export type ListingReadRow<Surface extends ListingRowSurface> = Pick<
  Listing,
  RowColumnsOf<ListingReadSurfaceRecord[Surface]>
>;

const LISTING_ALIAS_PATTERN = /^[a-z_][a-z0-9_]*$/;

function specOf(surface: ListingReadSurface): ListingReadSurfaceSpec {
  return LISTING_READ_SURFACES[surface];
}

/** The placement a fact's rule names, or null when the fact is off. */
function placementOf(
  spec: ListingReadSurfaceSpec,
  fact: ListingReadFact,
): ListingReadPlacement | null {
  const rule = spec[fact];
  if (typeof rule === 'object') return rule.at;
  return rule === 'skip' || rule === 'gap' ? null : rule;
}

function adultKeepOf(spec: ListingReadSurfaceSpec): ListingAdultKeep {
  if (typeof spec.adult !== 'object') {
    throw new Error('Listing read surface: the 18+ fact is off on this row');
  }
  return spec.adult.keep;
}

function viewerFrom(
  surface: ListingReadSurface,
  viewerArguments: readonly ListingReadViewer[],
): ListingReadViewer | null {
  const spec = specOf(surface);
  const needsViewer =
    typeof spec.adult === 'object' &&
    spec.adult.keep === 'nonAdultUnlessActiveMember';
  const [viewer] = viewerArguments;
  if (needsViewer && viewer === undefined) {
    throw new Error(
      `Listing read surface "${surface}": the 18+ rule needs the viewer, pass { isActiveMember }`,
    );
  }
  return viewer ?? null;
}

function columnSql(listingAlias: string, column: string): string {
  return `"${listingAlias}"."${column}"`;
}

function adultSql(
  listingAlias: string,
  keep: ListingAdultKeep,
  viewer: ListingReadViewer | null,
): string | null {
  const isAdultSql = `'${ADULT_LISTING_CATEGORY_SLUG}' = ANY(${columnSql(listingAlias, 'cats')})`;
  if (keep === 'adultOnly') return isAdultSql;
  if (keep === 'nonAdultUnlessActiveMember' && viewer?.isActiveMember) {
    return null;
  }
  return `NOT (${isAdultSql})`;
}

function factSql(
  fact: ListingReadFact,
  spec: ListingReadSurfaceSpec,
  listingAlias: string,
  viewer: ListingReadViewer | null,
): string | null {
  switch (fact) {
    case 'live':
      return `${columnSql(listingAlias, 'status')} = '${ListingStatus.Live}'`;
    case 'shown':
      return `${columnSql(listingAlias, 'is_hidden_by_owner')} = false`;
    case 'takedown':
      return LISTING_MODERATION_SUBJECT.notTakenDownSql(listingAlias);
    case 'trading':
      return `${columnSql(listingAlias, 'operating_state')} <> '${ListingOperatingState.PermanentlyClosed}'`;
    case 'adult':
      return adultSql(listingAlias, adultKeepOf(spec), viewer);
  }
}

/**
 * The SQL-placed facts of a surface under `listingAlias`, one clause per
 * fact in `LISTING_READ_FACTS` order, for a caller that joins them itself
 * (the "Meet the team" helpers keep their exact text this way). Throws a
 * plain Error naming the surface when the alias is not a plain identifier or
 * a viewer-dependent 18+ rule gets no viewer.
 */
export function listingReadSqlClauses<Surface extends ListingSqlSurface>(
  surface: Surface,
  listingAlias: string,
  ...viewerArguments: ListingReadViewerArgument<Surface>
): string[] {
  if (!LISTING_ALIAS_PATTERN.test(listingAlias)) {
    throw new Error(
      `Listing read surface "${surface}": alias "${listingAlias}" must match ^[a-z_][a-z0-9_]*$`,
    );
  }
  const spec = specOf(surface);
  const viewer = viewerFrom(surface, viewerArguments);
  return LISTING_READ_FACTS.flatMap((fact) => {
    if (placementOf(spec, fact) !== 'sql') return [];
    const clause = factSql(fact, spec, listingAlias, viewer);
    return clause === null ? [] : [clause];
  });
}

/**
 * The SQL-placed facts of a surface as one parenthesised boolean, `TRUE`
 * when none applies for this viewer. Literals are inlined and nothing is
 * bound, so the same text serves `where`, `andWhere` and raw SQL with
 * positional parameters. The takedown's inner alias is
 * `<listingAlias>_moderation`.
 */
export function listingReadSql<Surface extends ListingSqlSurface>(
  surface: Surface,
  listingAlias: string,
  ...viewerArguments: ListingReadViewerArgument<Surface>
): string {
  const clauses = listingReadSqlClauses(
    surface,
    listingAlias,
    ...viewerArguments,
  );
  return clauses.length > 0 ? `(${clauses.join(' AND ')})` : 'TRUE';
}

/**
 * The exact complement of `listingReadSql`, parenthesised so it splices into
 * any boolean: true when the listing is withheld on this surface. Exact
 * because every column read is NOT NULL and `NOT EXISTS` is never null.
 */
export function listingWithdrawnSql<Surface extends ListingSqlSurface>(
  surface: Surface,
  listingAlias: string,
  ...viewerArguments: ListingReadViewerArgument<Surface>
): string {
  return `(NOT ${listingReadSql(surface, listingAlias, ...viewerArguments)})`;
}

/**
 * The find-placed facts of a surface as a `where` spread: `status`,
 * `isHiddenByOwner`, `operatingState` and `cats`, each only when the row
 * places it in find options. Spread it next to the caller's own keys.
 */
export function listingReadFindWhere(
  surface: ListingFindSurface,
): FindOptionsWhere<Listing> {
  const spec = specOf(surface);
  const where: FindOptionsWhere<Listing> = {};
  if (placementOf(spec, 'live') === 'find') {
    where.status = ListingStatus.Live;
  }
  if (placementOf(spec, 'shown') === 'find') {
    where.isHiddenByOwner = false;
  }
  if (placementOf(spec, 'trading') === 'find') {
    where.operatingState = Not(ListingOperatingState.PermanentlyClosed);
  }
  if (placementOf(spec, 'adult') === 'find') {
    const adultCategory = ArrayContains([ADULT_LISTING_CATEGORY_SLUG]);
    where.cats =
      adultKeepOf(spec) === 'adultOnly' ? adultCategory : Not(adultCategory);
  }
  return where;
}

/** The columns a row-placed fact may read, each optional: a surface's row type picks its own. */
type ListingRowColumns = Partial<
  Pick<
    Listing,
    'slug' | 'status' | 'isHiddenByOwner' | 'operatingState' | 'cats'
  >
>;

function rowFactFails(
  fact: ListingReadFact,
  spec: ListingReadSurfaceSpec,
  row: ListingRowColumns,
  isTakenDown: boolean,
): boolean {
  switch (fact) {
    case 'live':
      return row.status !== ListingStatus.Live;
    case 'shown':
      return Boolean(row.isHiddenByOwner);
    case 'takedown':
      return isTakenDown;
    case 'trading':
      return row.operatingState === ListingOperatingState.PermanentlyClosed;
    case 'adult': {
      const isAdult = isAdultListing(row.cats);
      return adultKeepOf(spec) === 'adultOnly' ? !isAdult : isAdult;
    }
  }
}

/**
 * The row-placed facts that fail on `row`, in `LISTING_READ_FACTS` order;
 * empty when the row passes. `isTakenDown` is the caller's takedown answer
 * for the row (ignored unless the surface places the takedown on rows). A
 * caller that ranks the failures, such as the admin partner state, picks its
 * own order from the result.
 */
export function listingReadFailingFacts<Surface extends ListingRowSurface>(
  surface: Surface,
  row: ListingReadRow<Surface>,
  isTakenDown: boolean,
): ListingReadFact[] {
  const spec = specOf(surface);
  // A surface's row type is a pick of these columns; the facts it does not
  // place on rows never read the ones it leaves out.
  const columns = row as unknown as ListingRowColumns;
  return LISTING_READ_FACTS.filter(
    (fact) =>
      placementOf(spec, fact) === 'row' &&
      rowFactFails(fact, spec, columns, isTakenDown),
  );
}

/**
 * The rows among `rows` that pass every row-placed fact of the surface, in
 * input order. One takedown read for the whole batch when the surface places
 * the takedown on rows (every row's slug, as `dropTakenDown` reads them);
 * none for `[]` or when it does not.
 */
export async function keepListingReadRows<
  Surface extends ListingRowSurface,
  Row extends ListingReadRow<Surface>,
>(
  moderation: ContentModerationService,
  surface: Surface,
  rows: readonly Row[],
): Promise<Row[]> {
  if (rows.length === 0) return [];
  const spec = specOf(surface);
  // A surface that places the takedown on rows reads `slug` (`ListingReadRow`).
  const takenDownRows: ReadonlySet<Row> =
    placementOf(spec, 'takedown') === 'row'
      ? await LISTING_MODERATION_SUBJECT.takenDownAmong(
          moderation,
          rows as readonly (Row & { slug: string })[],
        )
      : new Set<Row>();
  return rows.filter(
    (row) =>
      listingReadFailingFacts(surface, row, takenDownRows.has(row)).length ===
      0,
  );
}

/**
 * Whether one loaded row passes every row-placed fact of the surface. The
 * column facts run first, so the takedown read happens only for a row that
 * passes them, and only when the surface places the takedown on rows.
 */
export async function isListingReadable<Surface extends ListingRowSurface>(
  moderation: ContentModerationService,
  surface: Surface,
  row: ListingReadRow<Surface>,
): Promise<boolean> {
  if (listingReadFailingFacts(surface, row, false).length > 0) return false;
  const spec = specOf(surface);
  if (placementOf(spec, 'takedown') !== 'row') return true;
  return !(await LISTING_MODERATION_SUBJECT.isTakenDown(
    moderation,
    row as ListingReadRow<Surface> & { slug: string },
  ));
}
