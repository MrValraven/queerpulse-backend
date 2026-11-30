/**
 * Emitted by the staff access route after the grant transaction commits, once
 * per new grant (a repeat grant emits nothing). The Cinema access listener
 * turns it into the member's `cinema_access_granted` notification.
 */
export const CINEMA_ACCESS_GRANTED = 'cinema.access.granted';
export interface CinemaAccessGrantedEvent {
  userId: string;
}

/**
 * Emitted by the staff submission route after an accept or decline commits.
 * The Cinema submission listener reads the submission and sends the
 * submitter their `cinema_submission_decided` notification. The payload
 * carries the id only; the listener loads the rest.
 */
export const CINEMA_SUBMISSION_DECIDED = 'cinema.submission.decided';
export interface CinemaSubmissionDecidedEvent {
  submissionId: string;
}

/**
 * Emitted after the transaction that makes linked credits visible commits
 * (publish, restore, or a persona linked on a visible film), carrying the
 * credits that transaction stamped. The Cinema credit listener sends each
 * persona's owners their `cinema_credited` notification.
 */
export const CINEMA_CREDITS_VISIBLE = 'cinema.credits.visible';
export interface CinemaCreditsVisibleEvent {
  creditIds: string[];
}
