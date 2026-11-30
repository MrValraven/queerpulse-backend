import type { CommunityKind } from '../communities/entities/community.entity';

// Shared contract for "where is this uploaded image referenced?" — the single
// source of truth consumed by both the my-media (self-scoped) and admin-media
// (cross-user) surfaces via `MediaReferenceResolver`. The backend deliberately
// never returns human-readable prose: `label`/`slug` are raw entity fields and
// the frontend owns all localisation + routing.
export type MediaReferenceType =
  | 'profile-photo' // Profile.avatarUrl
  | 'showcase' // WorkItem.imageUrl
  | 'story-cover' // MagazineIssue.coverUrl
  | 'event-photo' // EventPhoto.storageKey
  | 'event-cover' // Event.coverImageUrl
  | 'group-avatar' // Conversation.avatarUrl
  | 'listing' // Listing.photoGallery[].image, Listing.coverPhoto.image and Listing.shopItems[].photo.image
  | 'listing-menu' // Listing.menu.file.url
  | 'listing-review' // ListingReview.photo
  | 'persona-avatar' // Subprofile.avatarUrl
  | 'persona-cover' // Subprofile.coverUrl
  | 'persona-item' // SubprofileItem.imageUrl
  | 'community-post' // CommunityPost.image
  | 'forum-post' // ForumPost.image
  | 'forum-post-photo' // ForumPostPhoto.storageKey
  | 'community-cover' // Community.coverImageUrl
  | 'community-avatar' // Community.avatarImageUrl
  | 'card-crest' // CommunityCard.crestMediaKey
  | 'card-background' // CommunityCard.backgroundMediaKey
  | 'cinema-cover' // CinemaTitle.coverImageUrl (the reference carries the title slug)
  | 'cinema-collection-cover' // CinemaCollection.coverImageUrl (the reference carries the collection slug)
  | 'cinema-submission-poster' // CinemaSubmission.posterKey
  | 'cinema-caption' // CinemaCaptionTrack.vttKey (entityId is the title id, label is the track label)
  | 'landlord' // Landlord.photo
  | 'company-work' // Company.work[].imageUrl
  | 'housing' // HousingListing.gallery[]
  | 'magazine-author' // MagazineAuthor.avatarUrl
  | 'changemaker' // Changemaker.imageUrl
  | 'collection' // Collection.cover
  | 'magazine-article' // MagazineArticle.blocks[].src / .socialImage
  | 'magazine-deck' // MagazineDeck.cover / .slides[] image refs
  | 'message-photo' // Message.attachment (a photo sent in a conversation)
  | 'press-contact' // PressContact.avatarUrl
  | 'sticker' // Sticker.storageKey
  | 'studio-cover' // StudioRelease.coverKey
  | 'persona-post' // SubprofilePost.imageKey
  | 'quizshow-question' // QuizshowQuestion.mediaRef and an open session's quiz snapshot, for an event quiz
  | 'quizshow-game-question' // the same image in a member's game (a quiz with no event); entityId is the game id
  | 'quizshow-template-question' // the same image in a staff quiz template; entityId is the template id
  | 'vj-clip' // VjClip.storageKey
  | 'vj-thumbnail' // VjClip.thumbnailStorageKey
  | 'vj-preview'; // VjClip.previewStorageKey

export interface MediaReference {
  type: MediaReferenceType;
  /** UUID of the referencing row (the parent persona for a persona-item, the
   *  conversation for a message-photo). */
  entityId: string;
  /** Human title of the item, e.g. "Décima Casa". May be '' if the row has none. */
  label: string;
  /** Slug where the entity has one, for building the frontend link. */
  slug?: string;
  /** Community-cover, community-avatar and community-issued card rows: what
   *  kind of community row the image belongs to, so the frontend links
   *  `/book-club/<slug>` or `/community/<slug>`. Absent on every other type
   *  and on a collective-issued card. */
  communityKind?: CommunityKind;
}
