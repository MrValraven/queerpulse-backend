import {
  personaCreatorBlockedSql,
  personaCreatorClearOfBlocksSql,
  TITLE_HIDDEN_BY_BLOCK_SQL,
  titleHiddenByBlockSql,
  titleVisibleThroughBlocksSql,
} from './cinema-block-sql';

describe('cinema block SQL', () => {
  it('tests a block either way between the viewer and the persona creator only', () => {
    const sql = personaCreatorBlockedSql('"credit"."persona_id"', '$2');
    expect(sql).toContain('FROM "subprofiles" "cinema_block_creator"');
    expect(sql).toContain(
      '"cinema_block"."blocker_id" = $2 AND "cinema_block"."blocked_id" = "cinema_block_creator"."user_id"',
    );
    expect(sql).toContain(
      '"cinema_block"."blocked_id" = $2 AND "cinema_block"."blocker_id" = "cinema_block_creator"."user_id"',
    );
    expect(sql).toContain(
      '"cinema_block_creator"."id" = "credit"."persona_id"',
    );
    // Creator only: the blocks join reads the creator's user id alone, so a
    // co-owner's block never counts, and mutes never apply.
    expect(sql.match(/"cinema_block"\."block(er|ed)_id" = "(\w+)"/g)).toEqual([
      '"cinema_block"."blocked_id" = "cinema_block_creator"',
      '"cinema_block"."blocker_id" = "cinema_block_creator"',
    ]);
    expect(sql).not.toContain('mutes');
  });

  it('consults the creator block for a linked persona only (SEC-133)', () => {
    const sql = personaCreatorBlockedSql('"credit"."persona_id"', '$2');
    const linkedOnlyClause = `"cinema_block_creator"."link_visibility" = 'linked'`;
    // The linked test sits in the same EXISTS as the blocks join, so an
    // unlinked persona never matches: a block of its creator hides nothing.
    expect(sql).toContain(
      `WHERE "cinema_block_creator"."id" = "credit"."persona_id"\n         AND ${linkedOnlyClause}`,
    );
    expect(sql.indexOf(linkedOnlyClause)).toBeLessThan(
      sql.indexOf('FROM "subprofile_members" "cinema_block_own_member"'),
    );
    expect(sql).not.toContain(`'unlinked'`);
    // The clear-of-blocks predicate inherits it, so an unlinked persona is
    // always clear for every viewer.
    expect(
      personaCreatorClearOfBlocksSql('"persona"."id"', ':viewerId'),
    ).toContain(linkedOnlyClause);
  });

  it('keeps a film by an unlinked director visible and hides one by a linked director (SEC-133)', () => {
    const linkedOnlyClause = `"cinema_block_creator"."link_visibility" = 'linked'`;
    const hiddenSql = titleHiddenByBlockSql('title', '$1');
    // A blocked director credit hides the film only through the linked-only
    // persona test: unlinked director => film visible, linked => hidden.
    const blockedDirectorExists = hiddenSql.split(
      '"cinema_block_own_director_credit"',
    )[0];
    expect(blockedDirectorExists).toContain(
      '"cinema_block_director_credit"."role" IN',
    );
    expect(blockedDirectorExists).toContain(linkedOnlyClause);
    expect(TITLE_HIDDEN_BY_BLOCK_SQL).toContain(linkedOnlyClause);
    expect(titleVisibleThroughBlocksSql('title', '$1')).toContain(
      linkedOnlyClause,
    );
  });

  it('never hides a persona the viewer created or is a member of (rule 5)', () => {
    const sql = personaCreatorBlockedSql('"credit"."persona_id"', '$2');
    expect(sql).toContain('AND NOT EXISTS (');
    expect(sql).toContain(
      'FROM "subprofile_members" "cinema_block_own_member"',
    );
    expect(sql).toContain(
      '"cinema_block_own_member"."subprofile_id" = "cinema_block_creator"."id"',
    );
    expect(sql).toContain('"cinema_block_own_member"."user_id" = $2');
    // The title rule reads the same test, so a film directed by the viewer's
    // own co-owned persona stays visible to them.
    expect(titleHiddenByBlockSql('title', '$1')).toContain(
      '"cinema_block_own_member"."user_id" = $1',
    );
  });

  it('negates the persona test for the clear-of-blocks predicate', () => {
    expect(personaCreatorClearOfBlocksSql('"persona"."id"', ':viewerId')).toBe(
      `NOT ${personaCreatorBlockedSql('"persona"."id"', ':viewerId')}`,
    );
  });

  it('hides a title through its director and co-director credits only', () => {
    const sql = titleHiddenByBlockSql('title', '$1');
    expect(sql).toContain(
      '"cinema_block_director_credit"."title_id" = "title"."id"',
    );
    expect(sql).toContain(
      `"cinema_block_director_credit"."role" IN ('director', 'co_director')`,
    );
    expect(sql).toContain(
      personaCreatorBlockedSql(
        '"cinema_block_director_credit"."persona_id"',
        '$1',
      ),
    );
    expect(titleVisibleThroughBlocksSql('title', '$1')).toBe(`NOT ${sql}`);
  });

  it('keeps a film the viewer co-directed visible even when another director is blocked', () => {
    const sql = titleHiddenByBlockSql('title', '$1');
    // Hidden only when a blocked director credit exists AND no director or
    // co-director credit names a persona the viewer is a member of.
    expect(sql).toMatch(/^\(EXISTS \(.*\)\s+AND NOT EXISTS \(.*\)\)$/s);
    expect(sql).toContain(
      'JOIN "subprofile_members" "cinema_block_own_director_member"',
    );
    expect(sql).toContain(
      '"cinema_block_own_director_member"."subprofile_id" = "cinema_block_own_director_credit"."persona_id"',
    );
    expect(sql).toContain('"cinema_block_own_director_member"."user_id" = $1');
    expect(sql).toContain(
      '"cinema_block_own_director_credit"."title_id" = "title"."id"',
    );
    expect(sql).toContain(
      `"cinema_block_own_director_credit"."role" IN ('director', 'co_director')`,
    );
    // The one-title read and the visible predicate inherit it.
    expect(TITLE_HIDDEN_BY_BLOCK_SQL).toContain(
      '"cinema_block_own_director_member"."user_id" = $2',
    );
    expect(titleVisibleThroughBlocksSql('title', '$1')).toContain(
      '"cinema_block_own_director_member"."user_id" = $1',
    );
  });

  it('reads one title with the title id first and the viewer second', () => {
    expect(TITLE_HIDDEN_BY_BLOCK_SQL).toContain('"title"."id" = $1');
    expect(TITLE_HIDDEN_BY_BLOCK_SQL).toContain(
      titleHiddenByBlockSql('title', '$2'),
    );
  });

  it('refuses anything but a bound viewer parameter and literal aliases', () => {
    expect(() =>
      personaCreatorBlockedSql('"credit"."persona_id"', "'viewer'"),
    ).toThrow('bound viewer parameter');
    expect(() => personaCreatorBlockedSql('credit.persona_id', '$1')).toThrow(
      'quoted "alias"."column"',
    );
    expect(() => titleHiddenByBlockSql('title"; --', '$1')).toThrow(
      'plain alias',
    );
  });
});
