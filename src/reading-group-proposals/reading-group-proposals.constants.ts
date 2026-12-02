/**
 * Machine codes for reading-group proposal refusals. Every VALUE is a frozen
 * contract with the frontend, which maps each code to its own copy line.
 */
export const READING_GROUP_PROPOSAL_ERROR_CODE = {
  // approve, decline or archive on a proposal another decision already
  // claimed (a second moderator, a double click, a declined row approved).
  ALREADY_DECIDED: 'READING_GROUP_PROPOSAL_ALREADY_DECIDED',
} as const;
