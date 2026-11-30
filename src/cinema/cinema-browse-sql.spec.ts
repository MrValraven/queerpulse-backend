import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { listenablePersonaSql } from '../studio/studio-visibility';
import {
  cinemaBrowseOrderSql,
  cinemaBrowseWhereSql,
  escapeLikePattern,
  MADE_BY_GROUP_VALUES_SQL,
  pickRankJoinSql,
} from './cinema-browse-sql';
import { personaCreatorClearOfBlocksSql } from './cinema-block-sql';
import { CinemaBrowseQuery, toQueryArray } from './dto/cinema-browse.query';

describe('CinemaBrowseQuery', () => {
  it('reads one value as a one-item array and keeps repeated keys', () => {
    expect(toQueryArray('essay')).toEqual(['essay']);
    expect(toQueryArray(['essay', 'hybrid'])).toEqual(['essay', 'hybrid']);
    expect(toQueryArray(undefined)).toBeUndefined();
  });

  it('refuses unknown values with 400 field errors', async () => {
    const errors = await validate(
      plainToInstance(CinemaBrowseQuery, { format: 'series', madeBy: 'men' }),
    );
    expect(errors.map((error) => error.property).sort()).toEqual([
      'format',
      'madeBy',
    ]);
  });

  it('uppercases countries and treats an empty q as no search', () => {
    const query = plainToInstance(CinemaBrowseQuery, {
      country: 'pt',
      q: '   ',
    });
    expect(query.country).toEqual(['PT']);
    expect(query.q).toBeUndefined();
  });

  it('lowercases caption languages and accepts a valid query', async () => {
    const query = plainToInstance(CinemaBrowseQuery, {
      captions: ['PT', 'en'],
      mood: 'tender',
      page: '2',
      pageSize: '48',
      sort: 'az',
    });
    expect(query.captions).toEqual(['pt', 'en']);
    expect(query.mood).toEqual(['tender']);
    expect(query.page).toBe(2);
    expect(await validate(query)).toEqual([]);
  });

  it('refuses a page size over 48 and a search over 80 characters', async () => {
    const errors = await validate(
      plainToInstance(CinemaBrowseQuery, {
        pageSize: '49',
        q: 'a'.repeat(81),
      }),
    );
    expect(errors.map((error) => error.property).sort()).toEqual([
      'pageSize',
      'q',
    ]);
  });
});

describe('cinema browse SQL', () => {
  it('escapes LIKE wildcards', () => {
    expect(escapeLikePattern('100%_done\\')).toBe('100\\%\\_done\\\\');
  });

  it('numbers parameters from the given index, ORs within and ANDs across', () => {
    const fragment = cinemaBrowseWhereSql(
      {
        formats: ['essay', 'hybrid'],
        madeBy: ['trans', 'members'],
        countries: ['PT'],
        captions: [],
        moods: [],
        q: 'noite',
      },
      2,
      '$1',
    );
    expect(fragment.params).toEqual([
      ['essay', 'hybrid'],
      ['trans-woman', 'trans-man'],
      ['PT'],
      '%noite%',
    ]);
    expect(fragment.sql).toContain('"title"."format" = ANY($2::varchar[])');
    expect(fragment.sql).toContain(
      '"browse_credit"."identity_tags" && $3::varchar[]',
    );
    expect(fragment.sql).toMatch(
      /\(EXISTS \(SELECT 1 FROM "cinema_title_credits" "browse_credit".*\) OR EXISTS \(SELECT 1 FROM "cinema_title_credits" "browse_member_credit"/s,
    );
    expect(fragment.sql).toContain('"title"."countries" && $4::varchar[]');
    expect(fragment.sql.match(/\$5/g)).toHaveLength(2);
  });

  it('counts identity tags only through a listenable persona', () => {
    expect(
      cinemaBrowseWhereSql(
        {
          formats: [],
          madeBy: ['lesbian'],
          countries: [],
          captions: [],
          moods: [],
        },
        2,
        '$1',
      ).sql,
    ).toContain(listenablePersonaSql('browse_persona'));
  });

  it('drops credits whose persona creator is blocked with the viewer from made by and search', () => {
    const fragment = cinemaBrowseWhereSql(
      {
        formats: [],
        madeBy: ['lesbian', 'members'],
        countries: [],
        captions: [],
        moods: [],
        q: 'noite',
      },
      2,
      '$1',
    );
    expect(fragment.sql).toContain(
      personaCreatorClearOfBlocksSql('"browse_persona"."id"', '$1'),
    );
    expect(fragment.sql).toContain(
      personaCreatorClearOfBlocksSql('"browse_member_persona"."id"', '$1'),
    );
    expect(fragment.sql).toContain(
      personaCreatorClearOfBlocksSql('"browse_name_credit"."persona_id"', '$1'),
    );
  });

  it('answers an empty fragment when no filter applies', () => {
    expect(
      cinemaBrowseWhereSql(
        { formats: [], madeBy: [], countries: [], captions: [], moods: [] },
        2,
        '$1',
      ),
    ).toEqual({ sql: '', params: [] });
  });

  it('matches the base language of ready caption tracks and the kind', () => {
    const fragment = cinemaBrowseWhereSql(
      {
        kind: 'short',
        formats: [],
        madeBy: [],
        countries: [],
        captions: ['pt'],
        moods: ['slow'],
      },
      1,
      ':viewerId',
    );
    expect(fragment.params).toEqual(['short', ['pt'], ['slow']]);
    expect(fragment.sql).toContain('"title"."kind"::text = $1');
    expect(fragment.sql).toContain(
      `"browse_track"."status" = 'ready' AND split_part("browse_track"."language", '-', 1) = ANY($2::varchar[])`,
    );
    expect(fragment.sql).toContain('"title"."moods" && $3::varchar[]');
  });

  it('orders curated by the latest current or past pick, then publish date, id last', () => {
    expect(cinemaBrowseOrderSql('curated')).toBe(
      '("pick_rank"."pick_week" IS NULL) ASC, "pick_rank"."pick_week" DESC, "pick_rank"."pick_position" ASC, "title"."published_at" DESC, "title"."id" ASC',
    );
    expect(pickRankJoinSql(2, '$1')).toContain(
      '"pick"."week_starts_on" <= $2::date',
    );
    // A pick whose curator is blocked with the viewer never steers the order.
    expect(pickRankJoinSql(2, '$1')).toContain(
      personaCreatorClearOfBlocksSql('"pick"."curator_persona_id"', '$1'),
    );
    expect(cinemaBrowseOrderSql('az')).toBe(
      'lower("title"."title") ASC, "title"."id" ASC',
    );
    expect(cinemaBrowseOrderSql('newest')).toBe(
      '"title"."published_at" DESC, "title"."id" ASC',
    );
    expect(cinemaBrowseOrderSql('oldest')).toBe(
      '"title"."published_at" ASC, "title"."id" ASC',
    );
  });

  it('builds the made-by groups from constants', () => {
    expect(MADE_BY_GROUP_VALUES_SQL).toContain(
      "('trans', 'trans-woman'), ('trans', 'trans-man')",
    );
    expect(MADE_BY_GROUP_VALUES_SQL).toContain("('asexual', 'asexual')");
  });
});
