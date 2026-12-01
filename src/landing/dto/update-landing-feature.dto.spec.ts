import {
  ArgumentMetadata,
  BadRequestException,
  ValidationPipe,
} from '@nestjs/common';
import { VALIDATION_PIPE_OPTIONS } from '../../common/validation-pipe.options';
import { ListingPhotoFramingDto } from '../../listings/dto/update-listing-photo-framing.dto';
import { LandingFeaturePhotoDto } from './landing-feature-photo.dto';
import { UpdateLandingFeatureDto } from './update-landing-feature.dto';

const body = {
  copy: { quote: 'Real words', subtitle: 'Poet and dinner host' },
  photo: {
    imageKey:
      'work/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.webp',
    consent: true,
  },
  photoFraming: { focusX: 0.25, focusY: 0.4, zoom: 2 },
};

// The real global pipe (`whitelist: true, forbidNonWhitelisted: true`), the
// same way `update-member-photo-framing.dto.spec.ts` checks its body.
describe('UpdateLandingFeatureDto through the real ValidationPipe', () => {
  const pipe = new ValidationPipe(VALIDATION_PIPE_OPTIONS);
  const metadata: ArgumentMetadata = {
    type: 'body',
    metatype: UpdateLandingFeatureDto,
  };

  it('passes copy + photo + photoFraming and builds nested instances', async () => {
    const transformed = (await pipe.transform(
      body,
      metadata,
    )) as UpdateLandingFeatureDto;

    expect(transformed.photo).toBeInstanceOf(LandingFeaturePhotoDto);
    expect(transformed.photo?.consent).toBe(true);
    expect(transformed.photoFraming).toBeInstanceOf(ListingPhotoFramingDto);
    expect(transformed.photoFraming?.zoom).toBe(2);
    expect(transformed.copy).toEqual(body.copy);
  });

  it('passes photo: null and photoFraming: null', async () => {
    const transformed = (await pipe.transform(
      { photo: null, photoFraming: null },
      metadata,
    )) as UpdateLandingFeatureDto;

    expect(transformed.photo).toBeNull();
    expect(transformed.photoFraming).toBeNull();
  });

  it('answers 400 to an unknown key inside photo', async () => {
    await expect(
      pipe.transform(
        { ...body, photo: { ...body.photo, credit: 'Someone' } },
        metadata,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('answers 400 to a non-boolean consent', async () => {
    await expect(
      pipe.transform(
        { ...body, photo: { ...body.photo, consent: 'yes' } },
        metadata,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('answers 400 to an array photoFraming', async () => {
    await expect(
      pipe.transform({ ...body, photoFraming: [0.5, 0.5, 1] }, metadata),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('answers 400 to a NaN focusX', async () => {
    await expect(
      pipe.transform(
        {
          ...body,
          photoFraming: { ...body.photoFraming, focusX: Number.NaN },
        },
        metadata,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
