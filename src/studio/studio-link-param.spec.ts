import {
  buildStudioLinkParam,
  parseStudioLinkParam,
  studioLinkCode,
  studioLinkIdRange,
  studioLinkSlug,
} from './studio-link-param';

const ITEM_ID = '052F33CA-5900-44a2-aa62-71bb0d7839cf';

/** This table is shared row for row with the frontend `studioLinkParam.test.ts`. */
const SLUG_ROWS: ReadonlyArray<[string, string]> = [
  ['Late Night Feelings', 'late-night-feelings'],
  ['Ação na Cidade dos Santos', 'acao-na-cidade-dos-santos'],
  ['  Dyke Bar -- Standards!! ', 'dyke-bar-standards'],
  ['🌈🌈', ''],
  ['Ночь', ''],
  ['ﬁnal cut', 'final-cut'],
  ['Straße', 'stra-e'],
  [
    `${'a'.repeat(30)} ${'b'.repeat(25)} ${'c'.repeat(12)}`,
    `${'a'.repeat(30)}-${'b'.repeat(25)}`,
  ],
  ['x'.repeat(75), 'x'.repeat(60)],
];

describe('studioLinkSlug', () => {
  it.each(SLUG_ROWS)('slugs %j as %j', (name, slug) => {
    expect(studioLinkSlug(name)).toBe(slug);
  });
});

describe('studioLinkCode', () => {
  it('takes the first 8 hex characters of the uuid, lower-cased', () => {
    expect(studioLinkCode(ITEM_ID)).toBe('052f33ca');
  });
});

describe('buildStudioLinkParam', () => {
  it('joins the slug and the code', () => {
    expect(buildStudioLinkParam(ITEM_ID, 'Late Night Feelings')).toBe(
      'late-night-feelings-052f33ca',
    );
  });

  it('gives the bare code when the name leaves no slug', () => {
    expect(buildStudioLinkParam(ITEM_ID, 'Ночь')).toBe('052f33ca');
  });
});

describe('parseStudioLinkParam', () => {
  const UPPERCASE_UUID = '0F8A3C2E-5B1D-4E6F-9A7B-1C2D3E4F5A6B';

  it.each([
    [
      'late-night-052f33ca',
      { kind: 'code', code: '052f33ca', slug: 'late-night' },
    ],
    ['052F33CA', { kind: 'code', code: '052f33ca', slug: '' }],
    [UPPERCASE_UUID, { kind: 'id', id: UPPERCASE_UUID.toLowerCase() }],
    [
      'mix-deadbeef-052f33ca',
      { kind: 'code', code: '052f33ca', slug: 'mix-deadbeef' },
    ],
  ])('reads %j', (rawParam, expected) => {
    expect(parseStudioLinkParam(rawParam)).toEqual(expected);
  });

  it.each([
    ['a code that is one character short', 'late-night-052f33c'],
    ['a doubled hyphen in the slug', 'late--night-052f33ca'],
    ['a leading hyphen with no slug', '-052f33ca'],
    ['a word that is no code', 'liked'],
    ['a param over 120 characters', `${'a'.repeat(112)}-052f33ca`],
  ])('answers null for %s', (_label, rawParam) => {
    expect(parseStudioLinkParam(rawParam)).toBeNull();
  });

  it('reads a 120-character param and refuses a 121-character one', () => {
    const atCap = `${'a'.repeat(111)}-052f33ca`;
    expect(atCap).toHaveLength(120);
    expect(parseStudioLinkParam(atCap)).toEqual({
      kind: 'code',
      code: '052f33ca',
      slug: 'a'.repeat(111),
    });
    const overCap = `${'a'.repeat(112)}-052f33ca`;
    expect(overCap).toHaveLength(121);
    expect(parseStudioLinkParam(overCap)).toBeNull();
  });
});

describe('studioLinkIdRange', () => {
  it('spans every uuid that starts with the code', () => {
    expect(studioLinkIdRange('052f33ca')).toEqual({
      lowestId: '052f33ca-0000-0000-0000-000000000000',
      highestId: '052f33ca-ffff-ffff-ffff-ffffffffffff',
    });
  });
});
