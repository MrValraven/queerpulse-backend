import {
  fixedRefusal,
  refusalFactory,
  wordedRefusal,
} from '../refusals/refusal-catalog';

/**
 * Every refusal `src/forum` throws through the refusal catalog
 * (`src/refusals/refusal-catalog.ts`): its code, HTTP outcome and English
 * message. The message is the exact text the route sent before it carried a
 * code, so a reader of the wire body sees no change beyond `code`.
 *
 * Add a refusal here, throw it with `forumRefusal(code)`, then rerun
 * `pnpm run refusals:emit-codes` so the frontend's complete maps name a line
 * for it.
 */
export const FORUM_REFUSALS = {
  FORUM_TIMESTAMP_INVALID: wordedRefusal(
    'badRequest',
    (values: { field: string }) =>
      `${values.field} must be an ISO-8601 timestamp`,
  ),
  FORUM_TIMESTAMP_IN_PAST: wordedRefusal(
    'badRequest',
    (values: { field: string }) => `${values.field} must be in the future`,
  ),
  FORUM_DELETED_POST_NOT_ANSWER: fixedRefusal(
    'badRequest',
    'A deleted post cannot be the answer',
  ),
  FORUM_POLL_OPTION_COUNT: wordedRefusal(
    'badRequest',
    (values: { minOptions: number; maxOptions: number }) =>
      `A poll needs between ${values.minOptions} and ${values.maxOptions} options`,
  ),
  FORUM_CATEGORY_MOVE_WINDOW_CLOSED: fixedRefusal(
    'forbidden',
    'A thread can only be moved to another category in its first 24 hours. Ask a moderator to move it.',
  ),
  FORUM_REPLY_TO_DELETED_POST: fixedRefusal(
    'badRequest',
    'Cannot reply to a deleted post',
  ),
  FORUM_COMMUNITY_NOT_FOUND: fixedRefusal('notFound', 'Community not found'),
  FORUM_THREAD_SLUG_UNAVAILABLE: fixedRefusal(
    'conflict',
    'Could not allocate a unique thread slug',
  ),
  FORUM_POLL_OPTION_LABEL_REQUIRED: fixedRefusal(
    'badRequest',
    'Every poll option needs a label',
  ),
  FORUM_FUNDRAISER_NOT_FOUND: fixedRefusal('notFound', 'Fundraiser not found'),
  FORUM_CO_AUTHOR_UNKNOWN: fixedRefusal(
    'badRequest',
    'No member with that handle to credit as co-author',
  ),
  FORUM_NOTHING_TO_UPDATE: fixedRefusal('badRequest', 'Nothing to update'),
  FORUM_PIN_LIMIT_REACHED: wordedRefusal(
    'conflict',
    (values: { maxPinned: number }) =>
      `Only ${values.maxPinned} threads can be pinned at once`,
  ),
  FORUM_LOCK_MODERATOR_ONLY: fixedRefusal(
    'forbidden',
    'Only a moderator can lock threads',
  ),
  FORUM_PIN_MODERATOR_ONLY: fixedRefusal(
    'forbidden',
    'Only a moderator can pin threads',
  ),
  FORUM_RESTORE_MODERATOR_ONLY: fixedRefusal(
    'forbidden',
    'Only a moderator can restore a post a moderator removed',
  ),
  FORUM_REVIEW_MODERATOR_ONLY: fixedRefusal(
    'forbidden',
    'Only a moderator can review threads',
  ),
  FORUM_REPLY_MEMBERS_ONLY: fixedRefusal(
    'forbidden',
    'Only members of this community can reply in its threads',
  ),
  FORUM_POST_EDIT_AUTHOR_ONLY: fixedRefusal(
    'forbidden',
    'Only the author can edit this post',
  ),
  FORUM_THREAD_EDIT_AUTHOR_ONLY: fixedRefusal(
    'forbidden',
    'Only the author can edit this thread',
  ),
  FORUM_FUNDRAISER_END_AUTHOR_ONLY: fixedRefusal(
    'forbidden',
    'Only the author can end this fundraiser',
  ),
  FORUM_CATEGORY_CHANGE_AUTHOR_OR_MODERATOR: fixedRefusal(
    'forbidden',
    "Only the author or a moderator can change this thread's category",
  ),
  FORUM_THREAD_DELETE_AUTHOR_OR_MODERATOR: fixedRefusal(
    'forbidden',
    'Only the author or a moderator can delete this thread',
  ),
  FORUM_POST_AUTHOR_OR_MODERATOR: fixedRefusal(
    'forbidden',
    'Only the author or a moderator can do that',
  ),
  FORUM_FUNDING_EDIT_AUTHOR_OR_MODERATOR: fixedRefusal(
    'forbidden',
    "Only the author or a moderator can edit this thread's funding details",
  ),
  FORUM_TAGS_EDIT_AUTHOR_OR_MODERATOR: fixedRefusal(
    'forbidden',
    "Only the author or a moderator can edit this thread's tags",
  ),
  FORUM_ANSWER_AUTHOR_OR_MODERATOR: fixedRefusal(
    'forbidden',
    'Only the thread author or a moderator can accept an answer',
  ),
  FORUM_PARENT_POST_OTHER_THREAD: fixedRefusal(
    'badRequest',
    'Parent post does not belong to this thread',
  ),
  FORUM_PARENT_POST_NOT_FOUND: fixedRefusal(
    'notFound',
    'Parent post not found',
  ),
  FORUM_POLL_CHOICE_REQUIRED: fixedRefusal(
    'badRequest',
    'Pick at least one option',
  ),
  FORUM_POLL_OPTIONS_DUPLICATE: fixedRefusal(
    'badRequest',
    'Poll options must be different',
  ),
  FORUM_POST_NOT_FOUND: fixedRefusal('notFound', 'Post not found'),
  FORUM_POST_NOT_IN_THREAD: fixedRefusal(
    'notFound',
    'Post not found in this thread',
  ),
  FORUM_POST_PHOTO_FIELDS_CONFLICT: fixedRefusal(
    'badRequest',
    'Send either image or photos, not both \u2014 photos replaces it',
  ),
  FORUM_POLL_OPTION_NOT_FOUND: fixedRefusal(
    'notFound',
    'That option is not on this poll',
  ),
  FORUM_OPENING_POST_NOT_ANSWER: fixedRefusal(
    'badRequest',
    'The opening post cannot be its own accepted answer',
  ),
  FORUM_POLL_CLOSED: fixedRefusal('forbidden', 'This poll has closed'),
  FORUM_POLL_SINGLE_CHOICE: fixedRefusal(
    'badRequest',
    'This poll takes exactly one answer',
  ),
  FORUM_THREAD_CLOSED_BY_AUTHOR: fixedRefusal(
    'forbidden',
    'This thread has closed to new replies',
  ),
  FORUM_THREAD_HAS_NO_POLL: fixedRefusal('notFound', 'This thread has no poll'),
  FORUM_THREAD_LOCKED: fixedRefusal('forbidden', 'This thread is locked'),
  FORUM_THREAD_NOT_IN_REVIEW: fixedRefusal(
    'conflict',
    'This thread is not waiting on a review',
  ),
  FORUM_THREAD_NOT_FOUND: fixedRefusal('notFound', 'Thread not found'),
  FORUM_CO_AUTHOR_SELF: fixedRefusal(
    'badRequest',
    'You are already credited on this thread, so you cannot be its co-author',
  ),
  FORUM_OWN_POST_UPVOTE: fixedRefusal(
    'forbidden',
    'You cannot upvote your own post',
  ),
  FORUM_CLOSING_BEFORE_PUBLISH: fixedRefusal(
    'badRequest',
    'closesAt must be after the thread is published',
  ),
  FORUM_TIMESTAMP_TOO_FAR_AFTER_PUBLISH: wordedRefusal(
    'badRequest',
    (values: { field: string }) =>
      `${values.field} must be at most a year after the thread is published`,
  ),
  FORUM_TIMESTAMP_TOO_FAR: wordedRefusal(
    'badRequest',
    (values: { field: string }) =>
      `${values.field} must be at most a year from now`,
  ),
};

export type ForumRefusalCode = keyof typeof FORUM_REFUSALS;

/** The exception for one of this domain's refusals, ready to throw. */
export const forumRefusal = refusalFactory(FORUM_REFUSALS);
