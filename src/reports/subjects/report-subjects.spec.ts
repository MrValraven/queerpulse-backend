import { ModerationService } from '../../moderation/moderation.service';
import { ReportSubjectType } from '../entities/report.entity';
import {
  REASON_CODES,
  isReasonOfferedFor,
  reasonsFor,
} from '../reason-catalogue';
import { STUDIO_COPYRIGHT_CLAIM_SUBJECT_TYPES } from '../reports.service';
import { UNLINKED_SUBJECT_TYPES } from '../unlinked-subject';
import type { ReportFanOut } from './report-subject-descriptor';
import {
  COMMUNITY_POST_SQL,
  COMPANY_REVIEW_SQL,
  FORUM_POST_SQL,
  HOUSING_REVIEW_SQL,
  LISTING_REVIEW_SQL,
  LISTING_SQL,
  PROFILE_BY_SLUG_SQL,
  PROFILE_BY_USER_ID_SQL,
  QUIZSHOW_GAME_SNAPSHOT_SQL,
  QUIZSHOW_GAME_SQL,
} from './report-subject-lookup-statements';
import {
  REPORT_SUBJECTS,
  isContentTakedownSupported,
  subjectTypesWhere,
} from './report-subjects';

/**
 * Pins what `REPORT_SUBJECTS` answers as literal data, so the refactor that
 * moved each subject's behaviour into one descriptor is checked against the
 * values the scattered lists held before it. A change to any of these lists
 * is a change of behaviour and should be made here on purpose.
 */

const allSubjectTypes = Object.values(ReportSubjectType);

/** Sorted copy, so two lists compare as sets. */
const sortedCopy = (subjectTypes: Iterable<ReportSubjectType>) =>
  [...subjectTypes].sort();

/** Every subject whose fan-out field names a source, with that source. */
function nonNoneFanOutTags(
  field: keyof ReportFanOut,
): Partial<Record<ReportSubjectType, string>> {
  const tagsBySubjectType: Partial<Record<ReportSubjectType, string>> = {};
  for (const subjectType of allSubjectTypes) {
    const tag = REPORT_SUBJECTS[subjectType].fanOut[field];
    if (tag !== 'none') tagsBySubjectType[subjectType] = tag;
  }
  return tagsBySubjectType;
}

/** The 21 subject types that supported a content takedown before the
 *  descriptor map existed. */
const TAKEDOWN_SUBJECT_TYPES_BEFORE_REFACTOR: readonly ReportSubjectType[] = [
  ReportSubjectType.Member,
  ReportSubjectType.Post,
  ReportSubjectType.Reply,
  ReportSubjectType.Message,
  ReportSubjectType.Community,
  ReportSubjectType.Housing,
  ReportSubjectType.Flatmate,
  ReportSubjectType.Landlord,
  ReportSubjectType.LandlordRecommendation,
  ReportSubjectType.Listing,
  ReportSubjectType.Business,
  ReportSubjectType.Review,
  ReportSubjectType.Company,
  ReportSubjectType.Job,
  ReportSubjectType.Event,
  ReportSubjectType.EventPhoto,
  ReportSubjectType.Subprofile,
  ReportSubjectType.MagazineComment,
  ReportSubjectType.Volunteering,
  ReportSubjectType.GroupListing,
  ReportSubjectType.CommunityGift,
];

describe('REPORT_SUBJECTS', () => {
  describe('coverage', () => {
    it('has an entry for every ReportSubjectType and no other key', () => {
      expect(Object.keys(REPORT_SUBJECTS).sort()).toEqual(
        sortedCopy(allSubjectTypes),
      );
    });
  });

  describe('content takedown', () => {
    it('supports exactly the 21 subjects that supported it before the refactor', () => {
      const supportedSubjectTypes = subjectTypesWhere(
        (descriptor) => descriptor.takedown.isSupported,
      );

      expect(TAKEDOWN_SUBJECT_TYPES_BEFORE_REFACTOR).toHaveLength(21);
      expect(sortedCopy(supportedSubjectTypes)).toEqual(
        sortedCopy(TAKEDOWN_SUBJECT_TYPES_BEFORE_REFACTOR),
      );
    });

    it.each(allSubjectTypes)(
      '%s names its read path or its refusal',
      (subjectType) => {
        const takedown = REPORT_SUBJECTS[subjectType].takedown;
        if (takedown.isSupported) {
          expect(takedown.honouredBy.trim()).not.toBe('');
        } else {
          expect(takedown.why.trim()).not.toBe('');
          expect(takedown.refusal.trim()).not.toBe('');
        }
      },
    );

    it.each(allSubjectTypes)(
      'isContentTakedownSupported agrees with the %s descriptor',
      (subjectType) => {
        expect(isContentTakedownSupported(subjectType)).toBe(
          REPORT_SUBJECTS[subjectType].takedown.isSupported,
        );
      },
    );

    it('feeds ModerationService.CONTENT_TAKEDOWN_SUBJECT_TYPES', () => {
      const takedownSubjectTypes = (
        ModerationService as unknown as {
          CONTENT_TAKEDOWN_SUBJECT_TYPES: ReadonlySet<ReportSubjectType>;
        }
      ).CONTENT_TAKEDOWN_SUBJECT_TYPES;

      expect(sortedCopy(takedownSubjectTypes)).toEqual(
        sortedCopy(TAKEDOWN_SUBJECT_TYPES_BEFORE_REFACTOR),
      );
    });
  });

  describe('fan-out', () => {
    // OT-06: the author of a review, a listing, a Studio release, a persona
    // post, a magazine comment or a forum post is the reported member too, so
    // staff who wrote the content are left out of the page about it.
    it('names the reported member source for exactly fifteen subjects', () => {
      expect(nonNoneFanOutTags('reportedMember')).toEqual({
        [ReportSubjectType.EventPhoto]: 'event_photo_uploader',
        [ReportSubjectType.Post]: 'community_or_forum_post_author',
        [ReportSubjectType.Reply]: 'community_or_forum_reply_author',
        [ReportSubjectType.Conversation]: 'conversation_owner',
        [ReportSubjectType.CommunityGift]: 'community_gift_sender',
        [ReportSubjectType.Member]: 'member_by_slug_or_user_id',
        [ReportSubjectType.Review]: 'review_author',
        [ReportSubjectType.Listing]: 'listing_owner_by_slug',
        [ReportSubjectType.Business]: 'listing_owner_by_slug',
        [ReportSubjectType.Housing]: 'housing_listing_owner_by_slug',
        [ReportSubjectType.GroupListing]: 'group_listing_poster',
        [ReportSubjectType.StudioRelease]: 'studio_release_owners',
        [ReportSubjectType.StudioTrack]: 'studio_release_owners',
        [ReportSubjectType.PersonaPost]: 'persona_post_author',
        [ReportSubjectType.MagazineComment]: 'magazine_comment_author',
      });
    });

    it('names the business staff source for exactly five subjects', () => {
      expect(nonNoneFanOutTags('businessStaff')).toEqual({
        [ReportSubjectType.Identity]: 'identity_staff',
        [ReportSubjectType.Listing]: 'listing_staff_by_slug',
        [ReportSubjectType.Business]: 'listing_staff_by_slug',
        [ReportSubjectType.Company]: 'company_staff_by_slug',
        [ReportSubjectType.Subprofile]: 'subprofile_staff_by_uuid_or_slug',
      });
    });

    it('names the community source for exactly three subjects', () => {
      expect(nonNoneFanOutTags('community')).toEqual({
        [ReportSubjectType.EventPhoto]: 'event_photo_gathering',
        [ReportSubjectType.Post]: 'community_post',
        [ReportSubjectType.Reply]: 'community_reply',
      });
    });
  });

  describe('filing flags', () => {
    it('allows unlinked filing on member and venue only', () => {
      expect(sortedCopy(UNLINKED_SUBJECT_TYPES)).toEqual(
        sortedCopy([ReportSubjectType.Member, ReportSubjectType.Venue]),
      );
    });

    it('routes copyright to the claim form on the two Studio subjects only', () => {
      expect(sortedCopy(STUDIO_COPYRIGHT_CLAIM_SUBJECT_TYPES)).toEqual(
        sortedCopy([
          ReportSubjectType.StudioTrack,
          ReportSubjectType.StudioRelease,
        ]),
      );
    });
  });

  describe('reasons', () => {
    it.each(allSubjectTypes)(
      '%s ends with other, repeats no code and offers only known codes',
      (subjectType) => {
        const reasonCodes = REPORT_SUBJECTS[subjectType].reasons;

        expect(reasonCodes[reasonCodes.length - 1]).toBe('other');
        expect(new Set(reasonCodes).size).toBe(reasonCodes.length);
        for (const reasonCode of reasonCodes) {
          expect(REASON_CODES).toContain(reasonCode);
        }
      },
    );

    it.each(allSubjectTypes)(
      'reasonsFor(%s) returns the descriptor codes in order, each labelled',
      (subjectType) => {
        const reasonOptions = reasonsFor(subjectType);

        expect(reasonOptions.map((option) => option.code)).toEqual([
          ...REPORT_SUBJECTS[subjectType].reasons,
        ]);
        for (const option of reasonOptions) {
          expect(typeof option.label).toBe('string');
          expect(option.label.trim()).not.toBe('');
        }
      },
    );

    it.each(allSubjectTypes)(
      'isReasonOfferedFor(%s) agrees with the descriptor for every code',
      (subjectType) => {
        const offeredCodes = REPORT_SUBJECTS[subjectType].reasons;
        for (const reasonCode of REASON_CODES) {
          expect(isReasonOfferedFor(subjectType, reasonCode)).toBe(
            offeredCodes.includes(reasonCode),
          );
        }
      },
    );
  });

  describe('lookups', () => {
    it('gives venue no lookup', () => {
      expect(REPORT_SUBJECTS[ReportSubjectType.Venue].lookups).toEqual([]);
    });

    it.each(
      allSubjectTypes.filter(
        (subjectType) => subjectType !== ReportSubjectType.Venue,
      ),
    )('gives %s at least one lookup', (subjectType) => {
      expect(REPORT_SUBJECTS[subjectType].lookups.length).toBeGreaterThan(0);
    });

    it('reads a member by user id first and by slug last, so the slug wins', () => {
      expect(REPORT_SUBJECTS[ReportSubjectType.Member].lookups).toEqual([
        {
          statement: PROFILE_BY_USER_ID_SQL,
          keyedBy: 'uuid',
          excerptShape: 'plain',
        },
        {
          statement: PROFILE_BY_SLUG_SQL,
          keyedBy: 'slug',
          excerptShape: 'plain',
        },
      ]);
    });

    it('reads a quizshow game snapshot first and the live game last', () => {
      expect(
        REPORT_SUBJECTS[ReportSubjectType.QuizshowGame].lookups.map(
          (lookup) => lookup.statement,
        ),
      ).toEqual([QUIZSHOW_GAME_SNAPSHOT_SQL, QUIZSHOW_GAME_SQL]);
    });

    it('reads a review from the listing, company and housing tables in that order', () => {
      expect(
        REPORT_SUBJECTS[ReportSubjectType.Review].lookups.map(
          (lookup) => lookup.statement,
        ),
      ).toEqual([LISTING_REVIEW_SQL, COMPANY_REVIEW_SQL, HOUSING_REVIEW_SQL]);
    });

    it('reads a post as a markdown-lite community post, then a plain forum post', () => {
      expect(REPORT_SUBJECTS[ReportSubjectType.Post].lookups).toEqual([
        {
          statement: COMMUNITY_POST_SQL,
          keyedBy: 'uuid',
          excerptShape: 'markdown_lite',
        },
        {
          statement: FORUM_POST_SQL,
          keyedBy: 'uuid',
          excerptShape: 'plain',
        },
      ]);
    });

    it('reads listing and business through the same listing statement', () => {
      expect(
        REPORT_SUBJECTS[ReportSubjectType.Listing].lookups.map(
          (lookup) => lookup.statement,
        ),
      ).toEqual([LISTING_SQL]);
      expect(
        REPORT_SUBJECTS[ReportSubjectType.Business].lookups.map(
          (lookup) => lookup.statement,
        ),
      ).toEqual([LISTING_SQL]);
    });
  });
});
