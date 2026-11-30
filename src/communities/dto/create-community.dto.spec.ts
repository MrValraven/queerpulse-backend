import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { VALIDATION_PIPE_OPTIONS } from '../../common/validation-pipe.options';
import { CommunityKind } from '../entities/community.entity';
import { CreateCommunityDto } from './create-community.dto';

/** Runs a plain value through the same transform and validation the global
 *  `ValidationPipe` applies, and answers the instance with its errors. */
async function validated<Dto extends object>(
  dtoClass: new () => Dto,
  plain: Record<string, unknown>,
) {
  const instance = plainToInstance(
    dtoClass,
    plain,
    VALIDATION_PIPE_OPTIONS.transformOptions,
  );
  const errors = await validate(instance, VALIDATION_PIPE_OPTIONS);
  return { instance, errors };
}

const validBody = {
  name: 'Night swim',
  purpose: 'Swimming after dark',
  type: 'social',
  whoFor: 'Anyone who likes cold water',
  accessTier: 'public',
  rosterVisible: true,
  features: ['discussion'],
  rules: ['Be kind'],
  tagline: 'Cold water, warm people',
  handle: 'night-swim',
};

describe('CreateCommunityDto', () => {
  it.each(['community', 'book_club'])(
    'accepts the kind %s on a create body',
    async (kind) => {
      const { instance, errors } = await validated(CreateCommunityDto, {
        ...validBody,
        kind,
      });
      expect(errors).toEqual([]);
      expect(instance.kind).toBe(kind);
    },
  );

  it('accepts a create body without a kind', async () => {
    const { instance, errors } = await validated(CreateCommunityDto, validBody);
    expect(errors).toEqual([]);
    expect(instance.kind).toBeUndefined();
  });

  it('refuses an unknown kind on a create body', async () => {
    const { errors } = await validated(CreateCommunityDto, {
      ...validBody,
      kind: 'reading_group',
    });
    expect(errors.map((error) => error.property)).toEqual(['kind']);
    expect(Object.keys(errors[0]?.constraints ?? {})).toEqual(['isEnum']);
  });

  it('refuses the retired book-club tag', async () => {
    const { errors } = await validated(CreateCommunityDto, {
      ...validBody,
      kind: CommunityKind.BookClub,
      nowReading: 'Stone Butch Blues',
      tags: ['book-club'],
    });
    expect(errors.map((error) => error.property)).toEqual(['tags']);
  });
});
