import {
  isServableHomepageLandingKey,
  SERVABLE_HOMEPAGE_LANDING_KEY_SQL,
} from './homepage-landing-key-route';

const HOMEPAGE_KEY =
  'homepage-landing/77777777-7777-4777-8777-777777777777/88888888-8888-4888-8888-888888888888.webp';

describe('isServableHomepageLandingKey', () => {
  it('serves a key a slot query finds', async () => {
    const queryable = { query: jest.fn().mockResolvedValue([{ found: 1 }]) };

    await expect(
      isServableHomepageLandingKey(queryable, HOMEPAGE_KEY, false),
    ).resolves.toBe(true);
    expect(queryable.query).toHaveBeenCalledWith(
      SERVABLE_HOMEPAGE_LANDING_KEY_SQL,
      [HOMEPAGE_KEY, false],
    );
  });

  it('passes a staff viewer as the second parameter', async () => {
    const queryable = { query: jest.fn().mockResolvedValue([{ found: 1 }]) };

    await expect(
      isServableHomepageLandingKey(queryable, HOMEPAGE_KEY, true),
    ).resolves.toBe(true);
    expect(queryable.query).toHaveBeenCalledWith(
      SERVABLE_HOMEPAGE_LANDING_KEY_SQL,
      [HOMEPAGE_KEY, true],
    );
  });

  it('refuses a key no slot stores', async () => {
    const queryable = { query: jest.fn().mockResolvedValue([]) };

    await expect(
      isServableHomepageLandingKey(queryable, HOMEPAGE_KEY, false),
    ).resolves.toBe(false);
  });

  it('refuses any other key with no query', async () => {
    const queryable = { query: jest.fn() };

    await expect(
      isServableHomepageLandingKey(
        queryable,
        'avatars/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/cccccccc-cccc-4ccc-8ccc-cccccccccccc.webp',
        true,
      ),
    ).resolves.toBe(false);
    expect(queryable.query).not.toHaveBeenCalled();
  });

  describe('the SQL', () => {
    const sql = SERVABLE_HOMEPAGE_LANDING_KEY_SQL;

    it('serves an avatar copy only while the profile stores its source avatar', () => {
      expect(sql).toContain(`lf."copy"->>'photoKey' = $1`);
      expect(sql).toContain(
        `(lf."copy"->>'photoSource' IS DISTINCT FROM 'avatar'
         OR lf."copy"->>'photoSourceKey' = p."avatar_url")`,
      );
    });

    it('serves a member photo on a paused slot to a staff viewer alone', () => {
      const memberBranch = sql.slice(
        sql.indexOf(`lf."section" = 'member'`),
        sql.indexOf(`lf."section" = 'community'`),
      );
      expect(memberBranch).toContain(`AND (lf."active" = true OR $2)`);
      expect(sql.match(/\$2/g)).toHaveLength(1);
    });

    it('keeps every member eligibility rule', () => {
      for (const clause of [
        `p."photo_visible" = true`,
        `p."featured_consent" = true`,
        `p."visibility" = 'open'`,
        `(p."hidden_until" IS NULL OR p."hidden_until" <= now())`,
        `u."status" = 'active'`,
      ]) {
        expect(sql).toContain(clause);
      }
    });

    it('serves a cover copy only from an active slot whose target still stores the source', () => {
      for (const section of ['community', 'gathering', 'story']) {
        expect(sql).toContain(`lf."section" = '${section}'`);
      }
      // Three cover branches plus the member branch's staff allowance.
      expect(sql.match(/lf\."active" = true/g)).toHaveLength(4);
      expect(sql.match(/AND lf\."active" = true\n/g)).toHaveLength(3);
      expect(sql.match(/lf\."copy"->>'imageKey' = \$1/g)).toHaveLength(3);
      expect(sql).toContain(
        `lf."copy"->>'imageSourceKey' = c."cover_image_url"`,
      );
      expect(sql).toContain(
        `lf."copy"->>'imageSourceKey' = e."cover_image_url"`,
      );
      expect(sql).toContain(
        `lf."copy"->>'imageSourceKey' = a."hero_image_key"`,
      );
    });

    it('mirrors the community, gathering and story eligibility rules', () => {
      for (const clause of [
        `c."access_tier" = 'public'`,
        `c."archived_at" IS NULL`,
        `c."parent_id" IS NULL`,
        `c."kind" = 'community'`,
        `c."is_publicly_listed" = true`,
        `community_moderation."subject_type" = 'community'`,
        `community_moderation."subject_id" IN (c."slug", c."id"::text)`,
        `e."status" = 'published'`,
        `e."visibility" = 'public'`,
        `COALESCE(e."end_at", e."start_at") > now()`,
        `moderation."subject_type" = 'event'`,
        `a."published_at" <= now()`,
        `a."translation_of_article_id" IS NULL`,
      ]) {
        expect(sql).toContain(clause);
      }
    });
  });
});
