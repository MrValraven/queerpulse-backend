import type { SlotPhotoKind } from '../slot-photo-adoption';

/**
 * Who may introduce a value into an image slot:
 * - `member`: `assertNoForeignUploadIntroduced`, the service backstop for a
 *   handler the ownership interceptor exempts for shared editing;
 * - `persona-co-owner`: `assertNoForeignUploadIntroducedForPersona`, which
 *   also lets a co-owner bring a persona key from another persona they hold;
 * - `unchecked`: no service side ownership call, because the interceptor
 *   already ran the strict rule on this request (or the caller runs the
 *   check once over a pooled set of stored values, as listings do).
 */
export type ImageSlotOwnership = 'member' | 'persona-co-owner' | 'unchecked';

/**
 * Whether a public photo reference serves the slot:
 * - `off`: the slot is never served by a public photo reference;
 * - `as-sent`: `assertPublicPhotoKey(incoming, stored)`, for a slot that
 *   saves the key exactly as sent;
 * - `copied-to-slot-kind`: the same check with `isCopiedToSlotKind`, for a
 *   slot that stores a copy of a member avatar key of the slot's own kind.
 */
export type ImageSlotPublicPhotoRule =
  'off' | 'as-sent' | 'copied-to-slot-kind';

/** The rules one image slot applies to a value written into it. */
export interface ImageSlotPolicy {
  ownership: ImageSlotOwnership;
  publicPhoto: ImageSlotPublicPhotoRule;
  /**
   * SEC-160: the kind a member's own library photo of another kind is copied
   * to before it is stored, or null for a slot that stores every value as
   * sent.
   */
  copyInto: SlotPhotoKind | null;
  /**
   * ENG-743: after the write commits, delete a stored value the write
   * replaced, when the slot kind keeps it as its own
   * (`planSlotPhotoAdoption(replaced, copyInto).action === 'keep'`) and the
   * reference check finds nothing else showing it.
   */
  shouldRetireReplaced: boolean;
}

export type ImageSlotPolicyName =
  | 'shared-image'
  | 'persona-image'
  | 'public-photo'
  | 'public-photo-unchecked-owner'
  | 'community-post-photo'
  | 'listing-photo'
  | 'listing-cover'
  | 'listing-review-photo'
  | 'profile-avatar';

/**
 * Every image slot policy the services use, by name.
 *
 * - `shared-image`: the check-only ownership backstop for the shared editing
 *   handlers (admin bots, changemakers, cinema titles, collections and
 *   caption tracks, companies, housing, landlords, magazine pieces, issues,
 *   authors and decks, groups, quizshow games, quizzes and templates, the
 *   Studio scene and landing photo writes before their copy), and the pooled
 *   ownership pass a listing update runs over every incoming photo against
 *   every stored one before its per slot accepts.
 * - `persona-image`: persona editor writes (studio releases, subprofiles and
 *   their items), where a co-owner may bring a key from another persona.
 * - `public-photo`: a community cover and avatar update, a subcommunity
 *   create, and an event cover update.
 * - `public-photo-unchecked-owner`: a community create, forum post photos
 *   (a thread's opening post, a reply and a post edit, through
 *   `assertPublicPostPhotoKeys`), and an event create or batch, where the
 *   interceptor already ran the strict ownership rule.
 * - `community-post-photo`: a community post create and image update.
 * - `listing-photo`: a listing gallery, legacy photo or shop item photo on a
 *   listing create or update (team and admin); ownership ran in the pooled
 *   pass. It retires nothing itself: the listing computes its replaced set
 *   as a diff of every image field inside the save and deletes it after
 *   commit (`deleteOrphanedObjects`), which its removals also use.
 * - `listing-cover`: a listing cover on a listing create or update, under
 *   the same ownership and retire terms as `listing-photo`.
 * - `listing-review-photo`: a listing review add and update.
 * - `profile-avatar`: a member's own profile avatar on a profile update. The
 *   interceptor already ran the strict ownership rule, the value is stored
 *   as sent, and the avatar it replaces is retired after commit. Retiring an
 *   owner-free member avatar key also forgets its registry row and crop
 *   (`sweep.isRegistryForgottenOnDelete` in `key-scopes.ts`).
 */
export const IMAGE_SLOT_POLICIES = {
  'shared-image': {
    ownership: 'member',
    publicPhoto: 'off',
    copyInto: null,
    shouldRetireReplaced: false,
  },
  'persona-image': {
    ownership: 'persona-co-owner',
    publicPhoto: 'off',
    copyInto: null,
    shouldRetireReplaced: false,
  },
  'public-photo': {
    ownership: 'member',
    publicPhoto: 'as-sent',
    copyInto: null,
    shouldRetireReplaced: false,
  },
  'public-photo-unchecked-owner': {
    ownership: 'unchecked',
    publicPhoto: 'as-sent',
    copyInto: null,
    shouldRetireReplaced: false,
  },
  'community-post-photo': {
    ownership: 'member',
    publicPhoto: 'copied-to-slot-kind',
    copyInto: 'work-image',
    shouldRetireReplaced: true,
  },
  'listing-photo': {
    ownership: 'unchecked',
    publicPhoto: 'copied-to-slot-kind',
    copyInto: 'listing-photo',
    shouldRetireReplaced: false,
  },
  'listing-cover': {
    ownership: 'unchecked',
    publicPhoto: 'copied-to-slot-kind',
    copyInto: 'listing-cover',
    shouldRetireReplaced: false,
  },
  'listing-review-photo': {
    ownership: 'unchecked',
    publicPhoto: 'copied-to-slot-kind',
    copyInto: 'listing-photo',
    shouldRetireReplaced: true,
  },
  'profile-avatar': {
    ownership: 'unchecked',
    publicPhoto: 'off',
    copyInto: null,
    shouldRetireReplaced: true,
  },
} as const satisfies Record<ImageSlotPolicyName, ImageSlotPolicy>;
