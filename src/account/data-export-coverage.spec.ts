import { readdirSync, readFileSync } from 'fs';
import { join, relative } from 'path';
import { getMetadataArgsStorage } from 'typeorm';
import { User } from '../users/entities/user.entity';
import { CORE_EXPORT_COVERS } from './account-export.service';
import { ARCHIVE_KEY_ORDER } from './archive-key-order';
import {
  DataExportContribution,
  ExportedTable,
  exportContributorOptionsOf,
} from './data-export-contributor';

/**
 * The completeness tripwire for the Art. 20 export: every member-keyed table
 * must be exported by a contributor (its `@ExportContributor({ covers })`, or
 * `CORE_EXPORT_COVERS` for the seven core sections) or carry a written
 * exemption below. A new table that holds a member's data and has neither
 * fails this test, so it gets an export (or a stated reason) in the same
 * change that adds it.
 *
 * A table is member-keyed when it has a foreign key to `users`, found two
 * ways and unioned:
 * 1. reflection: every `*.entity.ts` is loaded and TypeORM's metadata gives
 *    each `ManyToOne`/`OneToOne` relation whose target is `User`;
 * 2. the migrations: a `CREATE TABLE`/`ALTER TABLE` statement that holds a
 *    `REFERENCES "users"` clause. Several entities keep the member's id as a
 *    plain column (`blocks.blocker_id`), and only their migration has the key.
 * Tables no entity maps any more are dropped from the second set.
 *
 * Coverage is per table. A contributor that exports some of a table's
 * columns covers the table; which columns it withholds is its own spec's
 * concern.
 */

const STAFF_CONTENT =
  'Staff-made platform content; the users key names the staff author or editor.';
const STAFF_AUDIT_TRAIL =
  'A staff audit trail; the users keys name who acted and on whom.';
const STAFF_WORKSPACE = 'A staff-only workspace; its rows are staff work.';
const MODERATION_RECORD =
  'A moderation record staff keep about a member, which the member did not provide.';
const LIVE_CREDENTIAL =
  'A live credential; exporting it would hand out a working secret.';

/** A table that only copies member rows another archive key already holds. */
function derivedCopyOf(source: string, archiveKey: string): string {
  return `A derived copy of ${source}, which the archive exports under ${archiveKey}.`;
}

/**
 * Member-keyed tables with no export, each with the reason. A row tagged
 * `Gap:` is member data the archive does not carry yet; the C5 report lists
 * those under New findings. Every other row says why the table stays out.
 */
const MEMBER_TABLE_EXEMPTIONS: Record<string, string> = {
  account_reauth_token: LIVE_CREDENTIAL,
  announcement_dismissals:
    'Gap: the announcements the member dismissed; no contributor yet.',
  ban_evasion_escalations: MODERATION_RECORD,
  ban_ratifications: MODERATION_RECORD,
  calendar_feed_tokens: LIVE_CREDENTIAL,
  cinema_access_grants:
    "Gap: the member's Cinema access grant; only the access request is exported.",
  cinema_collections: STAFF_CONTENT,
  cinema_open_calls: STAFF_CONTENT,
  cinema_programme_picks: STAFF_CONTENT,
  cinema_titles:
    'Staff-published Cinema titles; the users keys name the staff creator and remover, and a member film is exported under cinemaSubmissions.',
  community_badges:
    'A community badge definition; the users key names its creator, and the badges a member earned are exported under communityBadges.',
  community_ban_ratifications: MODERATION_RECORD,
  community_bans: MODERATION_RECORD,
  community_governance_log: STAFF_AUDIT_TRAIL,
  community_support_offers:
    'Gap: the support offers the member made to a community; no contributor yet.',
  cultural_guides: STAFF_WORKSPACE,
  cultural_idea_backers: STAFF_WORKSPACE,
  cultural_idea_comments: STAFF_WORKSPACE,
  cultural_ideas: STAFF_WORKSPACE,
  cultural_task_assignees: STAFF_WORKSPACE,
  cultural_tasks: STAFF_WORKSPACE,
  data_export_job:
    'The export job itself, which holds the archive while it is built.',
  directory_partner_picks: STAFF_CONTENT,
  email_sign_in_challenges: LIVE_CREDENTIAL,
  email_templates: STAFF_CONTENT,
  event_bans: MODERATION_RECORD,
  event_communities:
    'Gap: the guest community invitations the member sent or answered for an event; no contributor yet.',
  feature_early_access_grants:
    "Gap: the member's early access grants to unlaunched features; no contributor yet.",
  funding_deadline_reminder:
    'Send bookkeeping: the deadline reminders the platform already sent the member.',
  governance_finance_changes: STAFF_AUDIT_TRAIL,
  governance_finance_report: STAFF_CONTENT,
  governance_overview_changes: STAFF_AUDIT_TRAIL,
  identities: "Gap: the member's mailbox identity rows; no contributor yet.",
  identity_relink_candidates: MODERATION_RECORD,
  inquiries:
    'Visitor contact inquiries; the users key names the staff member handling one.',
  lead_assignees: STAFF_WORKSPACE,
  lead_entries: STAFF_WORKSPACE,
  leads: STAFF_WORKSPACE,
  legal_request_amendments:
    'The legal request register staff keep; the users keys name staff, and disclosure can be restricted by law.',
  legal_requests:
    'The legal request register staff keep; the users keys name staff, and disclosure can be restricted by law.',
  listing_moderation_events: STAFF_AUDIT_TRAIL,
  listing_questions:
    'Moderator questions on a listing submission; the users key names the moderator who asked.',
  listing_team_members:
    "Gap: the member's seats on listing teams; no contributor yet.",
  magazine_author:
    "Gap: the member's magazine author profile; the magazine sections read it only to find the member's pieces.",
  magazine_desk_view: STAFF_WORKSPACE,
  mod_audit_logs: STAFF_AUDIT_TRAIL,
  mod_response_templates: STAFF_CONTENT,
  official_broadcasts: STAFF_CONTENT,
  persona_nudges:
    'Bookkeeping of the persona nudges the platform already showed the member.',
  persona_wall_picks: STAFF_CONTENT,
  persona_wall_settings: STAFF_CONTENT,
  platform_setting_changes: STAFF_AUDIT_TRAIL,
  platform_settings: STAFF_CONTENT,
  public_copies:
    "Derived public copies of the member's images; the originals are exported under media.",
  quiz_badge_definitions: STAFF_CONTENT,
  quiz_event_badge_slots: STAFF_CONTENT,
  quizshow_lobby_opens:
    'Rate limit bookkeeping of the lobbies the member opened; the games are exported under quizshowGames.',
  quizshow_sessions:
    "A game session shared by every player; the member's plays, answers and votes are exported under quizshowPlays.",
  quizshow_templates: STAFF_CONTENT,
  recognition_stats:
    'A derived XP total; the ledger it sums is exported under recognition.',
  removed_account_signals: MODERATION_RECORD,
  roadmap_audit_log: STAFF_AUDIT_TRAIL,
  roadmap_items: STAFF_WORKSPACE,
  roadmap_team_members: STAFF_WORKSPACE,
  safe_space_badge_suspensions: MODERATION_RECORD,
  status_incidents: STAFF_CONTENT,
  sticker_packs: STAFF_CONTENT,
  studio_access_grants:
    "Gap: the member's Studio access grant; only the access request is exported.",
  studio_curated_picks: STAFF_CONTENT,
  studio_founding_artists: STAFF_CONTENT,
  studio_landing_artist_cards: STAFF_CONTENT,
  studio_landing_photos: STAFF_CONTENT,
  studio_landing_previews:
    'Gap: the Studio page previews the member asked for; no contributor yet.',
  studio_landing_settings: STAFF_CONTENT,
  studio_profile_playlist_settings:
    "Gap: the member's Studio profile playlist settings; no contributor yet.",
  studio_releases:
    'Persona releases; the only users key names the staff member who took a release down.',
  studio_scene_events: STAFF_CONTENT,
  studio_scenes: STAFF_CONTENT,
  studio_spotlight_artists: STAFF_CONTENT,
  topic_post: derivedCopyOf('the forum threads the member started', 'posts'),
  vj_clips: STAFF_CONTENT,
  vj_packs: STAFF_CONTENT,
  vj_scenes: STAFF_CONTENT,
  vj_setlists: STAFF_CONTENT,
};

const SOURCE_ROOT = join(__dirname, '..');
const REPO_ROOT = join(SOURCE_ROOT, '..');

const MIGRATION_STATEMENT =
  /(?:CREATE TABLE|ALTER TABLE)\s+(?:IF NOT EXISTS\s+)?(?:ONLY\s+)?(?:"?public"?\.)?"?(\w+)"?/gi;
const REFERENCES_USERS = /REFERENCES\s+(?:"?public"?\.)?"?users"?\s*\(/i;
const CONTRIBUTOR_FILE = /export-contributors?\.ts$/;

/** Every file under `directory` whose name passes `isWanted`, recursively. */
function listSourceFiles(
  directory: string,
  isWanted: (fileName: string) => boolean,
): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      return entry.name === 'node_modules'
        ? []
        : listSourceFiles(entryPath, isWanted);
    }
    return isWanted(entry.name) ? [entryPath] : [];
  });
}

function isSpecFile(fileName: string): boolean {
  return fileName.endsWith('.spec.ts');
}

/** Loads every entity and maps each entity class to its table name. */
function loadEntityTables(): Map<unknown, string> {
  for (const entityFile of listSourceFiles(SOURCE_ROOT, (fileName) =>
    fileName.endsWith('.entity.ts'),
  )) {
    jest.requireActual(entityFile);
  }
  const tableByEntity = new Map<unknown, string>();
  for (const table of getMetadataArgsStorage().tables) {
    if (typeof table.target === 'function' && table.name) {
      tableByEntity.set(table.target, table.name);
    }
  }
  return tableByEntity;
}

/** The entity tables with a `ManyToOne`/`OneToOne` relation to `User`. */
function tablesRelatedToUser(tableByEntity: Map<unknown, string>): string[] {
  const tables: string[] = [];
  for (const relation of getMetadataArgsStorage().relations) {
    if (
      relation.relationType !== 'many-to-one' &&
      relation.relationType !== 'one-to-one'
    ) {
      continue;
    }
    let relatedEntity: unknown;
    try {
      relatedEntity =
        typeof relation.type === 'function'
          ? (relation.type as () => unknown)()
          : relation.type;
    } catch {
      continue;
    }
    const table = tableByEntity.get(relation.target);
    if (relatedEntity === User && table) {
      tables.push(table);
    }
  }
  return tables;
}

/** Tables a migration gave a foreign key to `users`. */
function tablesWithUsersForeignKey(): string[] {
  const tables: string[] = [];
  const migrationsDirectory = join(SOURCE_ROOT, 'migrations');
  for (const migrationFile of listSourceFiles(
    migrationsDirectory,
    (fileName) => fileName.endsWith('.ts') && !isSpecFile(fileName),
  )) {
    const source = readFileSync(migrationFile, 'utf8');
    const statements = [...source.matchAll(MIGRATION_STATEMENT)];
    statements.forEach((statement, index) => {
      const tableName = statement[1];
      const nextStatement = statements.at(index + 1);
      const statementEnd = nextStatement?.index ?? source.length;
      if (
        tableName &&
        REFERENCES_USERS.test(source.slice(statement.index, statementEnd))
      ) {
        tables.push(tableName);
      }
    });
  }
  return tables;
}

interface MarkedContributor {
  readonly className: string;
  readonly archiveKey: string;
  readonly covers: readonly ExportedTable[];
  readonly file: string;
}

/** Every class marked `@ExportContributor` in an export contributor file. */
function loadMarkedContributors(): MarkedContributor[] {
  const byClass = new Map<unknown, MarkedContributor>();
  for (const contributorFile of listSourceFiles(
    SOURCE_ROOT,
    (fileName) => CONTRIBUTOR_FILE.test(fileName) && !isSpecFile(fileName),
  )) {
    const exportedValues = Object.values(
      jest.requireActual<Record<string, unknown>>(contributorFile),
    );
    for (const exportedValue of exportedValues) {
      if (typeof exportedValue !== 'function' || byClass.has(exportedValue)) {
        continue;
      }
      const contributorClass =
        exportedValue as new () => DataExportContribution;
      const options = exportContributorOptionsOf(contributorClass);
      if (!options) {
        continue;
      }
      byClass.set(exportedValue, {
        className: contributorClass.name,
        archiveKey: new contributorClass().archiveKey,
        covers: options.covers,
        file: relative(REPO_ROOT, contributorFile).split('\\').join('/'),
      });
    }
  }
  return [...byClass.values()];
}

describe('data export coverage (tripwire)', () => {
  const tableByEntity = loadEntityTables();
  const entityTables = new Set(tableByEntity.values());
  const memberKeyedTables = new Set([
    ...tablesRelatedToUser(tableByEntity),
    ...tablesWithUsersForeignKey().filter((table) => entityTables.has(table)),
  ]);
  const contributors = loadMarkedContributors();

  function tableNameOf(covered: ExportedTable): string {
    return typeof covered === 'string'
      ? covered
      : (tableByEntity.get(covered) ?? `unmapped entity ${covered.name}`);
  }

  const coveredTables = new Set(
    [
      ...contributors.flatMap((contributor) => contributor.covers),
      ...Object.values(CORE_EXPORT_COVERS).flat(),
    ].map(tableNameOf),
  );

  it('finds the member-keyed tables at all', () => {
    // A scan that reads nothing reports every table as covered.
    expect(entityTables.size).toBeGreaterThan(300);
    expect(memberKeyedTables.size).toBeGreaterThan(200);
    expect(contributors.length).toBeGreaterThan(90);
  });

  it('exports or exempts every member-keyed table', () => {
    const uncovered = [...memberKeyedTables]
      .filter(
        (table) =>
          !coveredTables.has(table) && !(table in MEMBER_TABLE_EXEMPTIONS),
      )
      .sort();

    expect(uncovered).toEqual([]);
  });

  it('keeps no exemption for a table that is exported or no longer member-keyed', () => {
    const staleExemptions = Object.keys(MEMBER_TABLE_EXEMPTIONS)
      .filter(
        (table) => coveredTables.has(table) || !memberKeyedTables.has(table),
      )
      .sort();

    expect(staleExemptions).toEqual([]);
  });

  it('gives every exemption a one-line reason', () => {
    const unexplained = Object.entries(MEMBER_TABLE_EXEMPTIONS)
      .filter(([, reason]) => reason.trim() === '' || reason.includes('\n'))
      .map(([table]) => table);

    expect(unexplained).toEqual([]);
  });

  it('names only real tables in covers', () => {
    const unknownCovers = contributors.flatMap((contributor) =>
      contributor.covers
        .map(tableNameOf)
        .filter((table) => !entityTables.has(table))
        .map((table) => `${contributor.className}: ${table}`),
    );

    expect(unknownCovers).toEqual([]);
  });

  it('lists every marked contributor in a module and its key in ARCHIVE_KEY_ORDER', () => {
    const moduleSources = listSourceFiles(SOURCE_ROOT, (fileName) =>
      fileName.endsWith('.module.ts'),
    ).map((moduleFile) => readFileSync(moduleFile, 'utf8'));
    const unprovided = contributors
      .filter(
        (contributor) =>
          !moduleSources.some((moduleSource) =>
            new RegExp(`\\b${contributor.className}\\b`).test(moduleSource),
          ),
      )
      .map((contributor) => `${contributor.className} (${contributor.file})`);
    const archiveKeys = contributors.map(
      (contributor) => contributor.archiveKey,
    );

    expect(unprovided).toEqual([]);
    expect([...archiveKeys].sort()).toEqual([...ARCHIVE_KEY_ORDER].sort());
  });
});
