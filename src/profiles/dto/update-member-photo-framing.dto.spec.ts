import {
  ArgumentMetadata,
  BadRequestException,
  ValidationPipe,
} from '@nestjs/common';
import { VALIDATION_PIPE_OPTIONS } from '../../common/validation-pipe.options';
import { ListingPhotoFramingDto } from '../../listings/dto/update-listing-photo-framing.dto';
import { UpdateMemberPhotoFramingDto } from './update-member-photo-framing.dto';

const body = {
  avatarUrl:
    'avatars/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.webp',
  framing: { focusX: 0.25, focusY: 0.4, zoom: 2 },
};

// The real global pipe (`whitelist: true, forbidNonWhitelisted: true`), the
// same way `update-listing-photo-framing.dto.spec.ts` checks its body.
describe('UpdateMemberPhotoFramingDto through the real ValidationPipe', () => {
  const pipe = new ValidationPipe(VALIDATION_PIPE_OPTIONS);
  const metadata: ArgumentMetadata = {
    type: 'body',
    metatype: UpdateMemberPhotoFramingDto,
  };

  it('passes a framed photo and builds the nested framing instance', async () => {
    const transformed = (await pipe.transform(
      body,
      metadata,
    )) as UpdateMemberPhotoFramingDto;

    expect(transformed.framing).toBeInstanceOf(ListingPhotoFramingDto);
    expect(transformed.framing.zoom).toBe(2);
  });

  it('passes an out-of-range zoom, which the service clamps', async () => {
    await expect(
      pipe.transform(
        { ...body, framing: { ...body.framing, zoom: 9 } },
        metadata,
      ),
    ).resolves.toBeDefined();
  });

  it.each([
    ['a string', '0.5'],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['null', null],
  ])('answers 400 to a focusY that is %s', async (_label, focusYValue) => {
    await expect(
      pipe.transform(
        { ...body, framing: { ...body.framing, focusY: focusYValue } },
        metadata,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('answers 400 to an empty avatarUrl', async () => {
    await expect(
      pipe.transform({ ...body, avatarUrl: '' }, metadata),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('answers 400 to a missing framing', async () => {
    await expect(
      pipe.transform({ avatarUrl: body.avatarUrl }, metadata),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('answers 400 to an extra field such as tagline', async () => {
    await expect(
      pipe.transform({ ...body, tagline: 'Hello' }, metadata),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('passes an external Google avatar URL', async () => {
    await expect(
      pipe.transform(
        { ...body, avatarUrl: 'https://lh3.googleusercontent.com/a/x' },
        metadata,
      ),
    ).resolves.toBeDefined();
  });
});
