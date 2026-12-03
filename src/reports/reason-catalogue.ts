import { ReportSubjectType } from './entities/report.entity';
import { REPORT_SUBJECTS } from './subjects/report-subjects';

/**
 * The single, shared reason taxonomy for the whole reporting → moderation
 * loop. Mirrors `queerpulse/src/features/safety/reportReasons.ts` exactly
 * (stable code → human label, and which codes are offered per subject type)
 * — this backend module is the server-owned source of truth the frontend's
 * `GET /reports/reasons` call renders instead of its own demo-mode fallback
 * (see `.superpowers/sdd/connect-FINAL-review.md` M4). `reasonCode` is also
 * reused, unmodified, by `src/moderation`'s action DTOs.
 */
export type ReasonCode =
  | 'outing'
  | 'doxxing'
  | 'harassment'
  | 'hate_speech'
  | 'unwanted_contact'
  | 'impersonation'
  | 'discrimination'
  | 'spam'
  | 'off_topic'
  | 'venue_safety'
  | 'venue_staff'
  | 'venue_accessibility'
  | 'housing_unsafe'
  | 'housing_scam'
  | 'funding_scam'
  | 'copyright'
  | 'not_affirming'
  | 'off_platform'
  // Studio safety and moderation: lyrics that attack people for who they
  // are, and a track that is explicit without the flag.
  | 'hateful_lyrics'
  | 'untagged_explicit'
  // Studio purchases: an artist took a member's payment and did not confirm it.
  | 'payment_never_confirmed'
  // System-filed listing-domain codes (NOT member-selectable — deliberately
  // absent from `REASON_CODES` and from every `REPORT_SUBJECTS` reason list, so
  // `GET /reports/reasons` never offers them and `POST /reports`'s
  // `@IsIn(REASON_CODES)` rejects them).
  // They are set only by `ListingsService` when it files through the reports
  // pipeline: `listing_dispute` = a member (possibly the named business)
  // contesting a listing via `POST /listings/:ref/dispute`;
  // `listing_owner_notify` = the owner-outreach task auto-enqueued when a
  // suggested listing (held by the platform, no owner) is created (item #13).
  | 'listing_dispute'
  | 'listing_owner_notify'
  | 'other';

/** Every valid `ReasonCode`, for `@IsIn` validation (no native string enum). */
export const REASON_CODES: readonly ReasonCode[] = [
  'outing',
  'doxxing',
  'harassment',
  'hate_speech',
  'unwanted_contact',
  'impersonation',
  'discrimination',
  'spam',
  'off_topic',
  'venue_safety',
  'venue_staff',
  'venue_accessibility',
  'housing_unsafe',
  'housing_scam',
  'funding_scam',
  'copyright',
  'not_affirming',
  'off_platform',
  'hateful_lyrics',
  'untagged_explicit',
  // Studio purchases: an artist took a member's payment and did not confirm it.
  'payment_never_confirmed',
  'other',
];

/** One option in the reason taxonomy `GET /reports/reasons` returns. */
export interface ReasonOption {
  code: ReasonCode;
  label: string;
}

/** Stable code → human label. Labels are the only thing that gets localized. */
const REASON_LABELS: Record<ReasonCode, string> = {
  outing: 'Outing / sharing private identity without consent',
  doxxing: 'Sharing personal or location data (doxxing)',
  harassment: 'Targeted harassment or threats',
  hate_speech: 'Hate speech or a slur',
  unwanted_contact: 'Unwanted contact after being asked to stop',
  impersonation: 'Misrepresentation or impersonation',
  discrimination: 'Discrimination or misgendering',
  spam: 'Spam or self-promotion',
  off_topic: 'Off-topic or disruptive',
  venue_safety: 'A harassment or safety incident at the space',
  venue_staff: "Staff didn't intervene when needed",
  venue_accessibility: 'An accessibility problem',
  housing_unsafe: 'Unsafe, discriminatory, or misrepresented housing',
  housing_scam: 'Scam or fake listing',
  // Funding & Grants: a fake fundraiser, or a "grant" that charges to apply.
  funding_scam: 'Scam or fake fundraiser or grant',
  copyright: "Uses someone else's music or artwork without permission",
  not_affirming: 'Not LGBTQ+ affirming — broke the community pledge',
  off_platform: 'Asked to pay or move off-platform',
  hateful_lyrics: 'Hateful lyrics',
  untagged_explicit: 'Explicit but not marked',
  // Studio purchases: an artist took a member's payment and did not confirm it.
  payment_never_confirmed: 'Took my payment and did not confirm it',
  // System-filed listing codes (see the `ReasonCode` union comment) — labelled
  // so any code→label lookup is total, but never surfaced as a report option.
  listing_dispute: 'Dispute or claim of a business listing',
  listing_owner_notify: 'Owner outreach: suggested listing',
  other: 'Something else — explained in detail',
};

// Which reason codes each subject type offers, in offered order, now lives on
// that subject's `reasons` in `REPORT_SUBJECTS` (`./subjects/report-subjects.ts`),
// beside its lookups, takedown answer and fan-out.

/** The reason options a given subject type should offer, as `{code, label}`. */
export function reasonsFor(subjectType: ReportSubjectType): ReasonOption[] {
  return REPORT_SUBJECTS[subjectType].reasons.map((code) => ({
    code,
    label: REASON_LABELS[code],
  }));
}

/**
 * Whether `reasonCode` is one `subjectType` offers (ENG-488). `POST /reports`
 * validates the code against the whole taxonomy only, so without this a caller
 * could file `outing` against a venue or `venue_safety` against a message:
 * codes the reason picker never shows for that subject, which then derive a
 * severity and land in queue counts for a harm the subject cannot carry.
 */
export function isReasonOfferedFor(
  subjectType: ReportSubjectType,
  reasonCode: ReasonCode,
): boolean {
  return REPORT_SUBJECTS[subjectType].reasons.includes(reasonCode);
}

/**
 * The system-filed listing codes (see the `ReasonCode` union comment). Offered
 * on no subject, and filed only server-side by `ListingsService`, so the
 * offered-reason check in `ReportsService.create` lets them through. The DTO's
 * `@IsIn(REASON_CODES)` already keeps them out of `POST /reports`.
 */
export const SYSTEM_REASON_CODES: readonly ReasonCode[] = [
  'listing_dispute',
  'listing_owner_notify',
];
