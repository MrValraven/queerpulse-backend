/**
 * Machine codes for listing-draft refusals. Every VALUE is a frozen contract
 * with the frontend, which maps each code to its own copy line.
 */
export const LISTING_DRAFT_ERROR_CODE = {
  // A new draft when the member already keeps `LISTING_DRAFTS_MAX_PER_MEMBER`.
  LIMIT_REACHED: 'LISTING_DRAFT_LIMIT_REACHED',
  // An autosave payload over `LISTING_DRAFT_MAX_PAYLOAD_BYTES`.
  PAYLOAD_TOO_LARGE: 'LISTING_DRAFT_PAYLOAD_TOO_LARGE',
  NOT_FOUND: 'LISTING_DRAFT_NOT_FOUND',
} as const;

/**
 * Most unfinished listing drafts one member keeps (ENG-719). A member lists a
 * handful of places at most; twenty leaves room for every real case and
 * bounds what one account can store. Saving over an existing draft is never
 * refused, only starting a new one.
 */
export const LISTING_DRAFTS_MAX_PER_MEMBER = 20;

/**
 * Largest autosave payload (ENG-719). The wizard state is form text plus
 * storage KEYS for photos (never image bytes), a few KB in practice; 64 KB
 * leaves room for a long menu, shop list and opening-hours exceptions, and
 * with the per-member cap bounds one account at about 1.3 MB of drafts. It
 * was 256 KB, four times what any real draft needs.
 */
export const LISTING_DRAFT_MAX_PAYLOAD_BYTES = 64 * 1024;
