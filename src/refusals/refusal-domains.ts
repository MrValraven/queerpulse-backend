import { COMMUNITY_REFUSALS } from '../communities/community-refusals';
import { COMMUNITY_MEMBERS_ONLY_CODE } from '../communities/community-gate';
import { GIVING_ERROR_CODES } from '../communities/community-giving-rules';
import {
  BOOK_CLUB_CANNOT_BE_FEATURED_CODE,
  BOOK_CLUB_NOW_READING_REQUIRED_CODE,
  BOOK_CLUB_NO_SPACES_CODE,
  COMMUNITY_KIND_INVALID_CODE,
} from '../communities/community-kind';
import { COMMUNITY_OWNERSHIP_OFFER_CODES } from '../communities/community-ownership-offer-response';
import {
  COMMUNITY_MEMBER_ACCOUNT_INACTIVE_CODE,
  COMMUNITY_MEMBER_NOT_ON_ROSTER_CODE,
} from '../communities/community-roster-errors';
import { SETUP_CHECKLIST_UNAVAILABLE_FOR_SPACES_CODE } from '../communities/community-setup-checklist';
import {
  PARENT_MEMBERSHIP_REQUIRED_CODE,
  SPACES_ALREADY_ALLOWED_CODE,
  SPACE_REQUEST_ALREADY_OPEN_CODE,
  SPACE_REQUEST_NOT_OPEN_CODE,
  SUBCOMMUNITIES_NOT_ALLOWED_CODE,
  SUBCOMMUNITY_FEATURE_UNAVAILABLE_CODE,
  SUBCOMMUNITY_TIER_TOO_OPEN_CODE,
} from '../communities/subcommunity-rules';
import { FUNDING_ERROR_CODES } from '../forum/forum-funding';
import { FORUM_REFUSALS } from '../forum/forum-refusals';
import { GOVERNANCE_REFUSALS } from '../governance/governance-refusals';
import { type RefusalDomain, refusalCodesOf } from './refusal-catalog';

/**
 * Every domain that declares its refusals in the catalog, in the order the
 * emit CLI writes them. A domain that adopts the catalog adds its table
 * here, and nothing in `refusal-catalog.ts` changes.
 *
 * `codedElsewhere` lists the codes the domain already sent before the
 * catalog existed. Those throws keep their own helpers (several add body
 * fields such as a ban's end date or a reapply date), and the list puts
 * their codes in the emitted union so the frontend's complete maps cover
 * them too.
 */
export const REFUSAL_DOMAINS: readonly RefusalDomain[] = [
  {
    typeName: 'Community',
    listName: 'COMMUNITY',
    table: COMMUNITY_REFUSALS,
    codedElsewhere: [
      COMMUNITY_MEMBERS_ONLY_CODE,
      'COMMUNITY_FROZEN',
      'BANNED_FROM_COMMUNITY',
      'REAPPLY_TOO_SOON',
      'COMMUNITY_JOIN_REQUEST_PENDING',
      'JOIN_REQUEST_ALREADY_ANSWERED',
      PARENT_MEMBERSHIP_REQUIRED_CODE,
      'RULES_ACCEPTANCE_REQUIRED',
      SUBCOMMUNITIES_NOT_ALLOWED_CODE,
      SUBCOMMUNITY_TIER_TOO_OPEN_CODE,
      SUBCOMMUNITY_FEATURE_UNAVAILABLE_CODE,
      SPACES_ALREADY_ALLOWED_CODE,
      SPACE_REQUEST_ALREADY_OPEN_CODE,
      SPACE_REQUEST_NOT_OPEN_CODE,
      SETUP_CHECKLIST_UNAVAILABLE_FOR_SPACES_CODE,
      'RATIFIED_BAR_NEEDS_OWNER_LEVEL',
      'OWNER_PLACED_BAN_NEEDS_OWNER_LEVEL',
      'STAFF_PLACED_BAN_NEEDS_OWNER_LEVEL',
      BOOK_CLUB_NOW_READING_REQUIRED_CODE,
      BOOK_CLUB_NO_SPACES_CODE,
      COMMUNITY_KIND_INVALID_CODE,
      BOOK_CLUB_CANNOT_BE_FEATURED_CODE,
      COMMUNITY_MEMBER_NOT_ON_ROSTER_CODE,
      COMMUNITY_MEMBER_ACCOUNT_INACTIVE_CODE,
      ...Object.values(COMMUNITY_OWNERSHIP_OFFER_CODES),
      ...GIVING_ERROR_CODES,
    ],
  },
  {
    typeName: 'Forum',
    listName: 'FORUM',
    table: FORUM_REFUSALS,
    codedElsewhere: [...FUNDING_ERROR_CODES],
  },
  {
    typeName: 'Governance',
    listName: 'GOVERNANCE',
    table: GOVERNANCE_REFUSALS,
    codedElsewhere: [],
  },
];

/**
 * The codes that appear more than once across every registered domain. A
 * code is one cause on the wire, so this must stay empty; the emit CLI
 * refuses to write while it is not.
 */
export function duplicateRefusalCodes(
  domains: readonly RefusalDomain[] = REFUSAL_DOMAINS,
): string[] {
  const seenCodes = new Set<string>();
  const duplicates = new Set<string>();
  for (const domain of domains) {
    for (const code of refusalCodesOf(domain)) {
      if (seenCodes.has(code)) duplicates.add(code);
      seenCodes.add(code);
    }
  }
  return [...duplicates];
}
