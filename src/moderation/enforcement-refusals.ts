import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';

/**
 * The typed refusals an account-level moderator action can answer with, in one
 * place so the throw sites, the copy and the frontend contract cannot drift.
 *
 * ## Why these are typed at all
 *
 * The moderation queue drawer showed "Couldn't reach the safety service.
 * Restored." for every failed action. That was false twice over on a refusal:
 * the safety service WAS reached, and it refused for a specific reason the
 * moderator never saw. A moderator who cannot tell "the network dropped" from
 * "this subject has two possible authors and I must not guess" retries the
 * action, then works around it.
 *
 * So a refusal carries a machine-readable `code` and an additive `target`
 * discriminator, following the house convention exactly:
 * `INVITE_QUOTA_EXCEEDED` (`membership/invites.service.ts`) and
 * `REPORT_FLOOD_CAP` + its additive `cap` field
 * (`reports/report-flood-limits.ts`) are the precedents.
 * `AllExceptionsFilter.normalizeErrorBody` spreads the thrown body first and
 * only fills in a missing `statusCode`/`error`/`message`, so both extra fields
 * reach the wire untouched.
 *
 * `code` is the contract. `message` is the human fallback and is safe to show
 * verbatim to a moderator. Nothing should ever pattern-match the prose.
 */

/**
 * A 400: the report names no single account a sanction could land on.
 *
 * Deliberately NOT a "not found". The report is real, the moderator's
 * permission is real, and the content-level actions (`hide`, `remove`,
 * `dismiss`, `escalate`) are all still available on the very same report. The
 * only thing being refused is guessing which member to sanction.
 */
export const ENFORCEMENT_TARGET_UNRESOLVED_CODE =
  'ENFORCEMENT_TARGET_UNRESOLVED';

/**
 * A 403: the report resolves to an account that is out of scope for this
 * surface entirely. The moderator did nothing wrong and there is nothing for
 * them to retry, which is exactly why it should not read as a service failure.
 */
export const ENFORCEMENT_TARGET_PROTECTED_CODE = 'ENFORCEMENT_TARGET_PROTECTED';

/**
 * A 400 on `POST /appeals`: the published filing window for the decision this
 * member is contesting has already closed (PRD-286).
 *
 * The refusal itself is not new; what was missing is anything a member-facing
 * screen could render honestly. The old throw was a bare
 * `BadRequestException` carrying one long prose string, so the appeal form had
 * exactly two options: print the server's sentence verbatim, or say "something
 * went wrong". Neither tells the member the thing they actually need, which is
 * WHICH DEADLINE PASSED and WHEN.
 *
 * So it carries, additively:
 *  - `windowDays`: the published filing window, straight from
 *    `APPEAL_FILING_WINDOW_DAYS`, so the screen can never quote a different
 *    number from the one the server enforced.
 *  - `decisionTakenAt`: the instant the clock started (the `mod_audit_logs`
 *    row's `created_at`; `appeal-window.ts` explains why it is that instant).
 *  - `closedAt`: the instant the window shut.
 *
 * All three are ISO-8601 UTC. `code` is the contract; branch on it and never
 * on the message text.
 */
export const APPEAL_WINDOW_CLOSED_CODE = 'APPEAL_WINDOW_CLOSED';

/**
 * Why no single account can be sanctioned, on the additive `target` field of
 * an {@link ENFORCEMENT_TARGET_UNRESOLVED_CODE} body.
 *
 *  - `no_account`: the subject has nobody behind it. An unclaimed directory
 *    listing (`owner_id IS NULL`), an author who erased their account (every
 *    content FK is `ON DELETE SET NULL`), a `venue` report that describes a
 *    place in prose, a subject row that no longer exists.
 *  - `ambiguous_authors`: the subject covers content written by more than one
 *    member and the report does not record which of them was reported. Today
 *    that is the `review` subject (a member's review AND the reviewed party's
 *    public reply under it, on a directory listing, an employer or a home).
 *
 * The two are worth separating because the moderator's next move differs. On
 * `no_account` there is no member to reach at all. On `ambiguous_authors`
 * there are two, and the moderator can identify the right one by reading the
 * exchange on the page it was posted to.
 */
export type EnforcementTargetProblem = 'no_account' | 'ambiguous_authors';

/**
 * Which protected account the report resolved to, on the additive `target`
 * field of an {@link ENFORCEMENT_TARGET_PROTECTED_CODE} body.
 */
export type ProtectedEnforcementTarget = 'house_account' | 'staff_account';

/**
 * The moderator-facing sentence for each refusal. Every one of them names what
 * happened AND what to do instead, because a refusal with no next step is how
 * a moderator ends up working around the system rather than with it.
 */
const NO_ACCOUNT_MESSAGE =
  'Could not resolve the "%s" this report names to an account. ' +
  'Act on the content instead, or find the member and act from their drawer.';

// Deliberately names no single surface. It answers a `review` (a review and
// the reply under it) on any of its surfaces, and a later pairing of the same
// shape would read correctly too.
const AMBIGUOUS_AUTHORS_MESSAGE =
  'This report covers a statement and the answer posted under it, written by two ' +
  'different members, and it does not record which of them was reported. ' +
  'Acting on the account could sanction the wrong person. Act on the content ' +
  'instead, or open the page it was posted to, see who wrote the part you mean, ' +
  'and act from their drawer.';

const HOUSE_ACCOUNT_MESSAGE = 'The house account cannot be restricted.';

const STAFF_ACCOUNT_MESSAGE =
  'Moderation actions cannot target staff accounts.';

/**
 * The 400 an account-level action answers when the report names no single
 * member to act on.
 *
 * `subjectType` is the report's own subject type, echoed into the
 * `no_account` copy so a moderator reads "the 'listing' this report names"
 * rather than a generic sentence.
 */
export function enforcementTargetUnresolved(
  problem: EnforcementTargetProblem,
  subjectType: string,
): BadRequestException {
  return new BadRequestException({
    statusCode: 400,
    error: 'Bad Request',
    code: ENFORCEMENT_TARGET_UNRESOLVED_CODE,
    // Additive detail, safe to ignore: `code` alone is the contract.
    target: problem,
    message:
      problem === 'ambiguous_authors'
        ? AMBIGUOUS_AUTHORS_MESSAGE
        : NO_ACCOUNT_MESSAGE.replace('%s', subjectType),
  });
}

/**
 * The 403 an account-level action answers when the report resolves to an
 * account this surface may never touch.
 */
export function enforcementTargetProtected(
  target: ProtectedEnforcementTarget,
): ForbiddenException {
  return new ForbiddenException({
    statusCode: 403,
    error: 'Forbidden',
    code: ENFORCEMENT_TARGET_PROTECTED_CODE,
    target,
    message:
      target === 'house_account'
        ? HOUSE_ACCOUNT_MESSAGE
        : STAFF_ACCOUNT_MESSAGE,
  });
}

/**
 * The 400 `POST /appeals` answers when the filing window has closed.
 *
 * The prose is the human fallback for a client that does not know the code. It
 * names the number of days, the date the window shut, and one thing the member
 * can still do, because a refusal with no next step is how someone concludes
 * the door is simply shut.
 */
export function appealWindowClosed(input: {
  windowDays: number;
  decisionTakenAt: Date;
  closedAt: Date;
}): BadRequestException {
  const closedOn = input.closedAt.toISOString().slice(0, 10);
  return new BadRequestException({
    statusCode: 400,
    error: 'Bad Request',
    code: APPEAL_WINDOW_CLOSED_CODE,
    // Additive detail, safe to ignore: `code` alone is the contract.
    windowDays: input.windowDays,
    decisionTakenAt: input.decisionTakenAt.toISOString(),
    closedAt: input.closedAt.toISOString(),
    message:
      `Appeals are open for ${input.windowDays} days after a decision, and the window for this one closed on ` +
      `${closedOn}. If something has changed since, or you could not reach this form in time, ` +
      'write to the moderation team and ask them to look again.',
  });
}

/**
 * A 400 on a `hide_content` / `remove_content` action (ENG-484): the report's
 * subject type has nothing of its own a takedown could hide.
 *
 * A group conversation is moderated message by message, a business mailbox
 * through the listing, business or company behind it, and a venue report
 * describes a place in prose. Writing a `content_moderation` row for one of
 * those would record a takedown that no page ever reads, so the moderator
 * would see "hidden" while the thing stayed exactly where it was.
 *
 * `subjectType` is the report's own subject type, carried additively so a
 * client can say which kind of report this was. `code` is the contract.
 */
export const CONTENT_ACTION_UNSUPPORTED_CODE = 'CONTENT_ACTION_UNSUPPORTED';

const CONTENT_ACTION_UNSUPPORTED_MESSAGE =
  'This kind of report has nothing to hide or remove. Dismiss it, escalate it, or act on the account.';

/**
 * The 400 a content takedown answers when the report's subject type has no
 * reader that honours `content_moderation`.
 */
export function contentActionUnsupported(
  subjectType: string,
): BadRequestException {
  return new BadRequestException({
    statusCode: 400,
    error: 'Bad Request',
    code: CONTENT_ACTION_UNSUPPORTED_CODE,
    // Additive detail, safe to ignore: `code` alone is the contract.
    subjectType,
    message: CONTENT_ACTION_UNSUPPORTED_MESSAGE,
  });
}

/**
 * A 409 on `POST /appeals` (PRD-459): this member has already appealed this
 * decision, and that appeal has been decided.
 *
 * Each moderation decision (one `mod_audit_logs` row) can be appealed once,
 * and the outcome of that appeal is final, whether it upheld or overturned the
 * decision. The published copy says so, and this is where the server holds to
 * it. A cold appeal (no resolvable action) has no decision to count against,
 * so it only ever meets the one-open-appeal-at-a-time rule.
 *
 * The body carries the code and the fallback sentence only. `code` is the
 * contract; branch on it and never on the message text.
 */
export const APPEAL_ALREADY_DECIDED_CODE = 'APPEAL_ALREADY_DECIDED';

const APPEAL_ALREADY_DECIDED_MESSAGE =
  'This decision has already been appealed. The appeal decision is final.';

/**
 * The 409 `POST /appeals` answers when the same member already has a decided
 * appeal on the same action.
 */
export function appealAlreadyDecided(): ConflictException {
  return new ConflictException({
    statusCode: 409,
    error: 'Conflict',
    code: APPEAL_ALREADY_DECIDED_CODE,
    message: APPEAL_ALREADY_DECIDED_MESSAGE,
  });
}

/**
 * A 403 on `POST /admin/members/:id/verify` (SEC-142): the acting moderator or
 * admin is the member being verified. The public verified badge exists so
 * that someone else vouches for the account, so it can never be self-awarded.
 */
export const MEMBER_VERIFY_SELF_CODE = 'MEMBER_VERIFY_SELF';

export const MEMBER_VERIFY_SELF_MESSAGE =
  'You cannot verify your own profile. Ask another moderator or admin to do it.';

/**
 * A 403 on `PATCH /admin/members/:id/restriction` (SEC-146): the acting staff
 * member is the restricted member. The way out of one's own restriction is
 * an appeal, decided by someone else, or waiting for it to lapse.
 */
export const RESTRICTION_LIFT_SELF_CODE = 'RESTRICTION_LIFT_SELF';

export const RESTRICTION_LIFT_SELF_MESSAGE =
  'You cannot lift your own restriction. Appeal it, and another moderator or admin will decide.';

/**
 * A 409 on a staff promotion (SEC-146): the member still has a restriction in
 * force. Promotion never erases a sanction on the side, so the admin lifts
 * the restriction first through the normal lift action, which keeps its own
 * audit row and appeal trail, and then promotes. "In force" is
 * `isRestrictionInForce` (`restriction-in-force.ts`), the same definition the
 * lift action reads.
 */
export const PROMOTION_TARGET_RESTRICTED_CODE = 'PROMOTION_TARGET_RESTRICTED';

const PROMOTION_TARGET_RESTRICTED_MESSAGE =
  'This member has an active restriction. Lift it from their drawer first, then grant the role.';

/**
 * The 409 a staff promotion answers when the member is still restricted.
 * Exported for the promotion paths in `AdminMembersService` (`updateRole`,
 * `grantStaffRole`), which sit outside this module.
 */
export function promotionTargetRestricted(): ConflictException {
  return new ConflictException({
    statusCode: 409,
    error: 'Conflict',
    code: PROMOTION_TARGET_RESTRICTED_CODE,
    message: PROMOTION_TARGET_RESTRICTED_MESSAGE,
  });
}
