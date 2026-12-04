import {
  fixedRefusal,
  refusalFactory,
  wordedRefusal,
} from '../refusals/refusal-catalog';

/**
 * Every refusal `src/governance` throws through the refusal catalog
 * (`src/refusals/refusal-catalog.ts`): its code, HTTP outcome and English
 * message. The message is the exact text the route sent before it carried a
 * code, so a reader of the wire body sees no change beyond `code`.
 *
 * Add a refusal here, throw it with `governanceRefusal(code)`, then rerun
 * `pnpm run refusals:emit-codes` so the frontend's complete maps name a line
 * for it.
 */
export const GOVERNANCE_REFUSALS = {
  GOVERNANCE_TEXT_REQUIRED_BOTH_LANGUAGES: wordedRefusal(
    'badRequest',
    (values: { fieldName: string }) =>
      `${values.fieldName} needs real text in both English and Portuguese.`,
  ),
  GOVERNANCE_TEXT_REQUIRED: wordedRefusal(
    'badRequest',
    (values: { fieldName: string }) => `${values.fieldName} needs real text.`,
  ),
  GOVERNANCE_FINANCE_QUARTER_EXISTS: wordedRefusal(
    'conflict',
    (values: { quarter: string }) =>
      `A finance report for ${values.quarter} already exists`,
  ),
  GOVERNANCE_LEDGER_ROW_INCOMPLETE: wordedRefusal(
    'badRequest',
    (values: { kind: string }) =>
      `A new ${values.kind} ledger row needs a label and an amount or line items`,
  ),
  GOVERNANCE_FINANCE_HEADLINES_MISSING: wordedRefusal(
    'conflict',
    (values: { quarter: string }) =>
      `Enter every headline figure for ${values.quarter} before opening the next quarter`,
  ),
  GOVERNANCE_FINANCE_REPORT_NOT_FOUND: fixedRefusal(
    'notFound',
    'Governance finance report not found',
  ),
  GOVERNANCE_OVERVIEW_NOT_FOUND: fixedRefusal(
    'notFound',
    'Governance overview not found',
  ),
  GOVERNANCE_LEDGER_ROW_NOT_FOUND: wordedRefusal(
    'badRequest',
    (values: { kind: string; index: number }) =>
      `No ${values.kind} ledger row at index ${values.index}`,
  ),
  GOVERNANCE_FINANCE_NOTHING_TO_EDIT: fixedRefusal(
    'notFound',
    'No governance finance report to edit',
  ),
  GOVERNANCE_MOTION_NOT_AWAITING_SCREENING: fixedRefusal(
    'badRequest',
    'Only a motion awaiting screening can be approved',
  ),
  GOVERNANCE_MOTION_NOT_REJECTABLE: fixedRefusal(
    'badRequest',
    'Only a motion still gathering co-signatures or awaiting screening can be rejected',
  ),
  GOVERNANCE_FINANCE_QUARTER_OUT_OF_ORDER: wordedRefusal(
    'badRequest',
    (values: { quarter: string }) =>
      `Open a quarter after ${values.quarter}, the newest report`,
  ),
  GOVERNANCE_PROPOSAL_NOT_FOUND: fixedRefusal('notFound', 'Proposal not found'),
  GOVERNANCE_SEAT_HELD_TWICE: wordedRefusal(
    'badRequest',
    (values: { seatNumber: number }) =>
      `Seat ${values.seatNumber} names someone who already holds a seat. One person, one seat.`,
  ),
  GOVERNANCE_SEAT_HOLDER_NOT_STAFF: wordedRefusal(
    'badRequest',
    (values: { seatNumber: number }) =>
      `Seat ${values.seatNumber} names someone who is not on the platform staff roster. Advisory-council seats are held by staff.`,
  ),
  GOVERNANCE_LEDGER_AMOUNT_IS_SUM: fixedRefusal(
    'badRequest',
    'The amount on this ledger row is the sum of its breakdown items. Reload to see the latest breakdown.',
  ),
  GOVERNANCE_COSIGN_WINDOW_CLOSED: fixedRefusal(
    'badRequest',
    'The co-signature window for this motion has closed',
  ),
  GOVERNANCE_FOUNDING_SIGNATURE_FIXED: fixedRefusal(
    'forbidden',
    'The member who filed a motion cannot withdraw their own founding signature',
  ),
  GOVERNANCE_NOT_GATHERING: fixedRefusal(
    'badRequest',
    'This proposal is not gathering co-signatures',
  ),
  GOVERNANCE_PARTNER_RESTRICTION_UNKNOWN: wordedRefusal(
    'badRequest',
    (values: { scopeKey: string }) =>
      `Unknown partner restriction key: ${values.scopeKey}`,
  ),
  GOVERNANCE_VOTING_NOT_OPEN: fixedRefusal(
    'badRequest',
    'Voting has not opened for this proposal yet',
  ),
  GOVERNANCE_VOTING_CLOSED: fixedRefusal(
    'badRequest',
    'Voting is closed for this proposal',
  ),
  GOVERNANCE_MOTION_CAP_REACHED: wordedRefusal(
    'tooManyRequests',
    (values: { count: number }) =>
      `You already have ${values.count} motions gathering co-signatures. Wait for one of them to be screened, rejected, or to lapse before filing another.`,
  ),
  GOVERNANCE_VOTE_ON_SELF: fixedRefusal(
    'forbidden',
    'You cannot vote on a proposal about yourself',
  ),
  GOVERNANCE_CLOSING_BEFORE_OPENING: fixedRefusal(
    'badRequest',
    'closesAt must be after opensAt',
  ),
  GOVERNANCE_REMOVAL_TARGET_REQUIRED: fixedRefusal(
    'badRequest',
    'targetMemberId is required for a council_removal proposal',
  ),
};

export type GovernanceRefusalCode = keyof typeof GOVERNANCE_REFUSALS;

/** The exception for one of this domain's refusals, ready to throw. */
export const governanceRefusal = refusalFactory(GOVERNANCE_REFUSALS);
