import { BadRequestException } from '@nestjs/common';
import { ParseStudioLinkParamPipe } from './parse-studio-link-param.pipe';

describe('ParseStudioLinkParamPipe', () => {
  const pipe = new ParseStudioLinkParamPipe();

  it('reads a readable link param as a code with its slug', () => {
    expect(pipe.transform('late-night-052f33ca')).toEqual({
      kind: 'code',
      code: '052f33ca',
      slug: 'late-night',
    });
  });

  it('reads an uppercase uuid as an id, lower-cased', () => {
    expect(pipe.transform('052F33CA-1111-4111-8111-ABCDEF123456')).toEqual({
      kind: 'id',
      id: '052f33ca-1111-4111-8111-abcdef123456',
    });
  });

  it('refuses a word that is no link param', () => {
    expect(() => pipe.transform('liked')).toThrow(BadRequestException);
    expect(() => pipe.transform('liked')).toThrow(
      'Validation failed (a Studio link id is expected)',
    );
  });
});
