// Shared numeric/time constants for the account module. Centralized here
// (rather than duplicated across `account.service.ts` and
// `account-response.ts`) to avoid a circular import between the two.

export const DAY_MS = 24 * 60 * 60 * 1000;
export const REAUTH_TTL_MS = 5 * 60 * 1000;
export const DELETION_GRACE_DAYS = 30;

// How many days before the scheduled erasure the member is warned that it is
// coming, by `AccountDeletionProcessorService.warnUpcomingDeletions`. Three
// days is short enough that the warning is about something imminent and long
// enough to still act on: cancelling is one click on the delete-account page
// the notification links to, and it stays possible right up to the erasure.
export const DELETION_FINAL_WARNING_LEAD_DAYS = 3;
export const DSAR_DUE_DAYS = 30;

// Signed download links on a ready export job are single-use and expire 7
// days after the archive was built (mirrors `account.api.ts`'s doc comment).
export const EXPORT_LINK_EXPIRY_DAYS = 7;

// How long a READY export job is reused instead of rebuilt. `requestExport`
// builds the whole archive synchronously and stores it as jsonb, so an
// identical repeat request inside this window (a double-click, a retry, a
// second tab) returns the job that already exists rather than persisting a
// second full copy of the member's data. Paired with the per-route throttle on
// `POST /account/export`.
export const EXPORT_REUSE_WINDOW_MS = 60 * 60 * 1000;

// RETIRED: `DEFAULT_EMAIL_PREFERENCES` / `LOCKED_EMAIL_CATEGORIES`.
//
// They described a matrix of email-notification categories that no sender ever
// read, for a channel QueerPulse does not have and never will. Do not add an
// email category here. The preferences that genuinely gate delivery are the
// in-app and push categories in
// `src/notifications/notification-preferences.ts`.

/**
 * ENG-735: the machine `code` on every refusal `AccountService` sends a
 * member, through `codedErrorBody`. The frontend maps each code to its own
 * line (`features/settings/settingsActionErrors.ts`), so these VALUES are a
 * contract with it. Each one names the cause.
 */
export const ACCOUNT_ERROR_CODE = {
  // 401: no step-up token, or one that is unknown, expired, or already spent
  // by a concurrent action.
  REAUTH_REQUIRED: 'REAUTH_REQUIRED',
  // 409: the caller is the last active admin, so deactivating or deleting
  // would leave nobody able to administer the platform (SEC-35).
  SOLE_ADMIN: 'SOLE_ADMIN',
  // 409: a deletion request is already open (grace or processing).
  DELETION_ALREADY_SCHEDULED: 'DELETION_ALREADY_SCHEDULED',
  // 409: the erasure sweep has claimed the request, so it cannot be cancelled.
  DELETION_ALREADY_PROCESSING: 'DELETION_ALREADY_PROCESSING',
  // 404: a cancel found no pending deletion request.
  NO_PENDING_DELETION: 'NO_PENDING_DELETION',
  // 404: the member's own user row is missing (deleted mid-request).
  ACCOUNT_NOT_FOUND: 'ACCOUNT_NOT_FOUND',
  // 400: an export named a category the archive builder does not know.
  EXPORT_CATEGORY_UNKNOWN: 'EXPORT_CATEGORY_UNKNOWN',
  // 404: no export job with that id belongs to the caller.
  EXPORT_JOB_NOT_FOUND: 'EXPORT_JOB_NOT_FOUND',
  // 404: the export job exists but its archive is not built yet.
  EXPORT_NOT_READY: 'EXPORT_NOT_READY',
  // 404: the download link is past its window (or its content was withdrawn,
  // which is answered the same way on purpose).
  EXPORT_LINK_EXPIRED: 'EXPORT_LINK_EXPIRED',
  // 404: no live session with that id belongs to the caller.
  SESSION_NOT_FOUND: 'SESSION_NOT_FOUND',
  // 401: the caller's access token names no session, so "sign out other
  // devices" cannot tell which device to keep.
  SESSION_UNIDENTIFIED: 'SESSION_UNIDENTIFIED',
} as const;
