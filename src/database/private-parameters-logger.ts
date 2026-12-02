import { AdvancedConsoleLogger, type QueryRunner } from 'typeorm';

/**
 * Tables whose bound values are private member content: creator and listing
 * wizard drafts and the member drafts table (`draft`, from
 * drafts/entities/draft.entity.ts) carry the whole draft payload, and the quiz
 * show tables carry
 * players' answers, votes and team names, and the quiz, round, question and
 * session tables carry game titles and question text, the template table
 * carries template card text and staff notes, and sign-in code
 * challenges carry email addresses. Leads and lead entries carry the names,
 * emails, phones, links and notes staff keep about the people they reach out
 * to. VJ clips and packs carry the titles and names admins give their visuals.
 * VJ scenes and set lists carry the names admins give their looks and the
 * look settings. Cultural ideas, idea comments, tasks and guides carry the
 * titles, notes, comments and guide text staff write. Quiz game winner
 * records and quiz badge wins carry screen names, team names and event name
 * snapshots.
 *
 * Messages, conversations and their participants carry message bodies, edits,
 * captions, attachment names, composer drafts, group names and invite tokens;
 * connections, connection notes, cohost invites and barter proposals carry the
 * notes and requests members write to each other.
 * Profiles, the "now" history, flatmate and friend match profiles, match
 * entries and RSVPs carry names, pronouns, bios, identities, questionnaire
 * answers and access or dietary needs.
 * Reports, appeals, moderation audit logs, content moderation, ban evasion
 * escalations and signals, safe space flags, community and event bans,
 * community join requests and vouches carry report text, contact emails and
 * the notes staff keep about members.
 * Verification requests, events and records, identity relink candidates, DSAR,
 * deletion and data export rows, and legal requests and their amendments carry
 * verification evidence, account notes and whole data exports.
 * Push subscriptions, refresh tokens, reauth and calendar feed tokens,
 * invites, join requests and intake submissions carry push endpoint keys,
 * token values or hashes, invite codes, email addresses and application text.
 * Giving methods, Studio payment methods and Studio purchases carry IBANs,
 * MB WAY numbers and payer names.
 * Housing listings, landlord intro, coop and group join requests, viewings,
 * listing claims, inquiries, job applications, changemaker nominations,
 * commission interest and volunteer signups carry home addresses, contact
 * details and the notes members send.
 * Magazine writer applications, story submissions, piece messages, letters and
 * pitches, Studio copyright claims and release disputes, and Cinema
 * submissions carry unpublished writing, claim details and staff notes.
 *
 * A failed or slow query on any of them logs its SQL text, its error and its
 * timing as usual, with the parameters left out.
 */
export const PRIVATE_PARAMETER_TABLES = [
  'creator_drafts',
  'listing_drafts',
  'draft',
  'quizshow_answers',
  'quizshow_votes',
  'quizshow_players',
  'quizshow_teams',
  'quizshow_quizzes',
  'quizshow_rounds',
  'quizshow_questions',
  'quizshow_sessions',
  'email_sign_in_challenges',
  'quizshow_templates',
  'leads',
  'lead_entries',
  'cultural_ideas',
  'cultural_idea_comments',
  'cultural_tasks',
  'cultural_guides',
  'vj_clips',
  'vj_packs',
  'vj_scenes',
  'vj_setlists',
  'quiz_game_winners',
  'quiz_badge_wins',
  // Messaging and connections.
  'messages',
  'conversations',
  'conversation_participants',
  'connections',
  'connection_notes',
  'event_cohost_invites',
  'barter_proposals',
  // Profiles and matching.
  'profiles',
  'profile_now_history',
  'flatmate_profiles',
  'friend_match_profiles',
  'event_match_entries',
  'event_rsvps',
  // Reports, moderation and staff notes about members.
  'reports',
  'appeals',
  'mod_audit_logs',
  'content_moderation',
  'ban_evasion_escalations',
  'removed_account_signals',
  'safe_space_flags',
  'community_bans',
  'event_bans',
  'community_join_requests',
  'vouches',
  // Verification, account and legal records.
  'verification_requests',
  'verification_events',
  'member_verifications',
  'identity_relink_candidates',
  'dsar_request',
  'deletion_request',
  'data_export_job',
  'legal_requests',
  'legal_request_amendments',
  // Credentials, keys and invite codes.
  'push_subscriptions',
  'refresh_tokens',
  'account_reauth_token',
  'calendar_feed_tokens',
  'invites',
  'join_requests',
  'intake_submissions',
  // Payment details.
  'community_giving_methods',
  'studio_payment_methods',
  'studio_purchases',
  // Housing, listings and contact details.
  'housing_listings',
  'landlord_intro_requests',
  'coop_join_requests',
  'group_join_requests',
  'housing_viewings',
  'listing_claims',
  'inquiries',
  'job_applications',
  'changemaker_nomination',
  'commission_interest',
  'volunteer_signups',
  // Unpublished writing, claims and submissions.
  'magazine_writer_applications',
  'magazine_story_submission',
  'magazine_piece_message',
  'magazine_letter',
  'magazine_pitch',
  'studio_copyright_claims',
  'studio_release_disputes',
  'cinema_submissions',
] as const;

/**
 * One-word table names that are also common string values in unrelated
 * queries: `'draft'` is a status, `'connections'` a visibility, and `'leads'`,
 * `'appeals'` and `'vouches'` are queue, category or preference keys. These
 * match only as a quoted identifier, the form TypeORM writes.
 */
const QUOTED_ONLY_PRIVATE_PARAMETER_TABLES: ReadonlySet<string> = new Set([
  'draft',
  'leads',
  'connections',
  'appeals',
  'vouches',
]);

/**
 * Matches a whole table name in any letter case. A name with an underscore,
 * and a one-word name such as `messages`, `profiles` or `reports`, matches
 * quoted or bare, so raw SQL such as `FROM messages m` is covered too. A name
 * in `QUOTED_ONLY_PRIVATE_PARAMETER_TABLES` matches only quoted. Matching too
 * much only hides parameters, which is the safe direction.
 */
const PRIVATE_PARAMETER_TABLE_PATTERN = new RegExp(
  PRIVATE_PARAMETER_TABLES.map((table) =>
    QUOTED_ONLY_PRIVATE_PARAMETER_TABLES.has(table)
      ? `"${table}"`
      : `\\b${table}\\b`,
  ).join('|'),
  'i',
);

/**
 * The SQL comment a query carries to opt into the same treatment from any
 * table. A query builder adds it with `.comment('private-parameters')`, which
 * TypeORM renders as `/* private-parameters *\/` at the head of the SQL; a raw
 * `query()` call writes the comment into its SQL text itself. The users lookup
 * by email address uses it, since that table also binds plenty of values that
 * are fine to log. The join requests table is on the list above, so its lookups
 * lose their parameters with or without the comment.
 */
export const PRIVATE_PARAMETERS_COMMENT = 'private-parameters';

const PRIVATE_PARAMETERS_MARKER = `/* ${PRIVATE_PARAMETERS_COMMENT} */`;

/**
 * True when a query names a table in `PRIVATE_PARAMETER_TABLES` or carries the
 * `/* private-parameters *\/` marker comment.
 */
export function touchesPrivateParameterTable(query: string): boolean {
  return (
    typeof query === 'string' &&
    (PRIVATE_PARAMETER_TABLE_PATTERN.test(query) ||
      query.includes(PRIVATE_PARAMETERS_MARKER))
  );
}

function parametersFit(
  query: string,
  parameters: unknown[] | undefined,
): unknown[] | undefined {
  return touchesPrivateParameterTable(query) ? undefined : parameters;
}

/**
 * TypeORM's default logger (the one `logging` picks when no `logger` is set),
 * with one change: the `-- PARAMETERS:` comment is dropped from a logged query
 * that touches a table in `PRIVATE_PARAMETER_TABLES` or carries the
 * `PRIVATE_PARAMETERS_COMMENT` marker. Every other line, and every other
 * query, logs exactly as before.
 */
export class PrivateParametersLogger extends AdvancedConsoleLogger {
  logQuery(
    query: string,
    parameters?: unknown[],
    queryRunner?: QueryRunner,
  ): void {
    super.logQuery(query, parametersFit(query, parameters), queryRunner);
  }

  logQueryError(
    error: string,
    query: string,
    parameters?: unknown[],
    queryRunner?: QueryRunner,
  ): void {
    super.logQueryError(
      error,
      query,
      parametersFit(query, parameters),
      queryRunner,
    );
  }

  logQuerySlow(
    time: number,
    query: string,
    parameters?: unknown[],
    queryRunner?: QueryRunner,
  ): void {
    super.logQuerySlow(
      time,
      query,
      parametersFit(query, parameters),
      queryRunner,
    );
  }
}
