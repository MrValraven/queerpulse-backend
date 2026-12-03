import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
  isoOrNull,
} from '../account/data-export-contributor';
import { CompanyReview } from '../companies/entities/company-review.entity';
import { HousingReview } from '../housing-reviews/entities/housing-review.entity';
import { ListingDraft } from '../listing-drafts/entities/listing-draft.entity';
import { ListingClaim } from './entities/listing-claim.entity';
import { ListingCoManager } from './entities/listing-co-manager.entity';
import { ListingEditSuggestion } from './entities/listing-edit-suggestion.entity';
import { ListingEnquiry } from './entities/listing-enquiry.entity';
import { ListingOwnerOffer } from './entities/listing-owner-offer.entity';
import { ListingReviewHelpfulVote } from './entities/listing-review-helpful-vote.entity';
import { ListingReview } from './entities/listing-review.entity';
import { Listing } from './entities/listing.entity';

@ExportContributor({ covers: [Listing] })
export class ListingsExportContributor implements DataExportContribution {
  readonly category = 'listings';
  readonly archiveKey = 'listings';

  constructor(
    @InjectRepository(Listing)
    private readonly listings: Repository<Listing>,
  ) {}

  /**
   * The listings the member owns and the places they suggested. A suggestion
   * is held by the platform (or later by whoever claims it), so it carries the
   * member on `suggestedByUserId` alone; each row's `relationship` says which
   * of the two ties it to the member. A row that matches both is reported as
   * `owner`, the stronger tie.
   */
  async buildContribution(userId: string): Promise<unknown> {
    const rows = await this.listings.find({
      where: [{ ownerId: userId }, { suggestedByUserId: userId }],
      order: { createdAt: 'ASC' },
    });
    return rows.map((listing) => ({
      id: listing.id,
      ref: listing.ref,
      slug: listing.slug,
      name: listing.name,
      status: listing.status,
      relationship: listing.ownerId === userId ? 'owner' : 'suggested',
      createdAt: listing.createdAt.toISOString(),
    }));
  }
}

/**
 * `listings` -> `listingActivity`: what the member did around directory
 * listings beyond owning them. Ownership claims, edit suggestions, offers to
 * take a listing over (with the note staff addressed to them, which
 * `listForMember` already shows), co-manager seats they hold and co-manager
 * invites they sent (the invitee by id), enquiries, helpful votes on reviews,
 * and their unfinished listing drafts. The draft's resume token is a credential and stays out.
 *
 * `listing_questions` is left out on purpose: its `askedBy` is the moderator
 * who asked, so reading by that column would put submitters' answers from a
 * staff channel into a moderator's archive.
 */
@ExportContributor({
  covers: [
    ListingClaim,
    ListingEditSuggestion,
    ListingOwnerOffer,
    ListingCoManager,
    ListingEnquiry,
    ListingReviewHelpfulVote,
    ListingDraft,
  ],
})
export class ListingActivityExportContributor implements DataExportContribution {
  readonly category = 'listings';
  readonly archiveKey = 'listingActivity';

  constructor(
    @InjectRepository(ListingClaim)
    private readonly claims: Repository<ListingClaim>,
    @InjectRepository(ListingEditSuggestion)
    private readonly editSuggestions: Repository<ListingEditSuggestion>,
    @InjectRepository(ListingOwnerOffer)
    private readonly ownerOffers: Repository<ListingOwnerOffer>,
    @InjectRepository(ListingCoManager)
    private readonly coManagers: Repository<ListingCoManager>,
    @InjectRepository(ListingEnquiry)
    private readonly enquiries: Repository<ListingEnquiry>,
    @InjectRepository(ListingReviewHelpfulVote)
    private readonly helpfulVotes: Repository<ListingReviewHelpfulVote>,
    @InjectRepository(ListingDraft)
    private readonly listingDrafts: Repository<ListingDraft>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const byCreatedAt = { order: { createdAt: 'ASC' as const } };
    const [
      claims,
      editSuggestions,
      ownerOffers,
      coManagers,
      enquiries,
      helpfulVotes,
      drafts,
    ] = await Promise.all([
      this.claims.find({ where: { claimantId: userId }, ...byCreatedAt }),
      this.editSuggestions.find({
        where: { suggestedByUserId: userId },
        ...byCreatedAt,
      }),
      this.ownerOffers.find({ where: { offereeId: userId }, ...byCreatedAt }),
      this.coManagers.find({
        where: [{ userId }, { invitedByUserId: userId }],
        ...byCreatedAt,
      }),
      this.enquiries.find({ where: { senderId: userId }, ...byCreatedAt }),
      this.helpfulVotes.find({ where: { voterId: userId }, ...byCreatedAt }),
      this.listingDrafts.find({ where: { userId }, ...byCreatedAt }),
    ]);
    return [
      ...claims.map((claim) => ({
        type: 'claim' as const,
        id: claim.id,
        listingId: claim.listingId,
        note: claim.note,
        status: claim.status,
        createdAt: claim.createdAt.toISOString(),
        reviewedAt: isoOrNull(claim.reviewedAt),
      })),
      ...editSuggestions.map((suggestion) => ({
        type: 'editSuggestion' as const,
        id: suggestion.id,
        listingId: suggestion.listingId,
        field: suggestion.field,
        message: suggestion.message,
        proposedValue: suggestion.proposedValue,
        status: suggestion.status,
        createdAt: suggestion.createdAt.toISOString(),
        resolvedAt: isoOrNull(suggestion.resolvedAt),
      })),
      ...ownerOffers.map((offer) => ({
        type: 'ownerOffer' as const,
        id: offer.id,
        listingId: offer.listingId,
        note: offer.note,
        status: offer.status,
        offeredAt: offer.offeredAt.toISOString(),
        respondedAt: isoOrNull(offer.respondedAt),
      })),
      ...coManagers.map((seat) =>
        seat.userId === userId
          ? {
              type: 'coManager' as const,
              id: seat.id,
              listingId: seat.listingId,
              status: seat.status,
              invitedAt: seat.invitedAt.toISOString(),
              acceptedAt: isoOrNull(seat.acceptedAt),
              endedAt: isoOrNull(seat.endedAt),
            }
          : {
              type: 'coManagerInviteSent' as const,
              id: seat.id,
              listingId: seat.listingId,
              inviteeId: seat.userId,
              status: seat.status,
              invitedAt: seat.invitedAt.toISOString(),
            },
      ),
      ...enquiries.map((enquiry) => ({
        type: 'enquiry' as const,
        id: enquiry.id,
        listingId: enquiry.listingId,
        conversationId: enquiry.conversationId,
        createdAt: enquiry.createdAt.toISOString(),
      })),
      ...helpfulVotes.map((vote) => ({
        type: 'helpfulVote' as const,
        reviewId: vote.reviewId,
        createdAt: vote.createdAt.toISOString(),
      })),
      ...drafts.map((draft) => ({
        type: 'draft' as const,
        id: draft.id,
        payload: draft.payload,
        createdAt: draft.createdAt.toISOString(),
        updatedAt: draft.updatedAt.toISOString(),
      })),
    ];
  }
}

/**
 * `reviews`: the reviews the member WROTE.
 *
 * Three review tables exist and a user authors all three: business-directory
 * listings (`listing_reviews.reviewer_id`), employers
 * (`company_reviews.author_id`) and housing viewings
 * (`housing_reviews.author_id`). Reviews written ABOUT the member are somebody
 * else's statement and belong in that person's export, so nothing here is
 * keyed on being the subject.
 *
 * `ownerReplyText` on a listing review is included because it is the reply to
 * THIS member's review and is already shown to them on the listing page; the
 * replying owner is identified only by the listing, which is public.
 */
@ExportContributor({ covers: [ListingReview, CompanyReview, HousingReview] })
export class ReviewsExportContributor implements DataExportContribution {
  readonly category = 'reviews';
  readonly archiveKey = 'reviews';

  constructor(
    @InjectRepository(ListingReview)
    private readonly listingReviews: Repository<ListingReview>,
    @InjectRepository(CompanyReview)
    private readonly companyReviews: Repository<CompanyReview>,
    @InjectRepository(HousingReview)
    private readonly housingReviews: Repository<HousingReview>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const [listing, company, housing] = await Promise.all([
      this.listingReviews.find({
        where: { reviewerId: userId },
        order: { createdAt: 'ASC' },
      }),
      this.companyReviews.find({
        where: { authorId: userId },
        order: { createdAt: 'ASC' },
      }),
      this.housingReviews.find({
        where: { authorId: userId },
        order: { createdAt: 'ASC' },
      }),
    ]);
    return [
      ...listing.map((review) => ({
        type: 'listingReview' as const,
        id: review.id,
        listingId: review.listingId,
        byline: review.byline,
        stars: review.stars,
        text: review.text,
        photo: review.photo,
        helpful: review.helpful,
        ownerReplyText: review.ownerReplyText,
        ownerRepliedAt: review.ownerRepliedAt
          ? review.ownerRepliedAt.toISOString()
          : null,
        createdAt: review.createdAt.toISOString(),
        editedAt: review.editedAt ? review.editedAt.toISOString() : null,
      })),
      ...company.map((review) => ({
        type: 'companyReview' as const,
        id: review.id,
        companyId: review.companyId,
        title: review.title,
        byline: review.byline,
        stars: review.stars,
        body: review.body,
        createdAt: review.createdAt.toISOString(),
      })),
      ...housing.map((review) => ({
        type: 'housingReview' as const,
        id: review.id,
        listingId: review.listingId,
        viewingId: review.viewingId,
        authorRole: review.authorRole,
        rating: review.rating,
        text: review.text,
        submittedAt: review.submittedAt.toISOString(),
        createdAt: review.createdAt.toISOString(),
      })),
    ];
  }
}
