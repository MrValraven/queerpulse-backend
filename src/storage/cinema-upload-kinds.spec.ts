import { storageKeyOwnerId } from './storage-key';
import { SHARED_UPLOAD_HANDLERS } from './shared-upload-handlers';
import {
  CINEMA_CAPTION_UPLOAD_TYPES,
  CINEMA_POSTER_UPLOAD_TYPES,
} from './upload-content-types';
import { UPLOAD_KIND_SPECS } from './upload-kinds';

const USER_ID = '11111111-2222-4333-8444-555555555555';
const UUID = '66666666-7777-4888-9999-000000000000';

describe('Cinema upload kinds', () => {
  it('registers the two Cinema kinds with the contract caps', () => {
    expect(UPLOAD_KIND_SPECS['cinema-poster']).toEqual({
      prefix: 'cinema-posters',
      maxBytes: 10485760,
      requiresSession: false,
      signedOutReadable: false,
    });
    expect(UPLOAD_KIND_SPECS['cinema-captions']).toEqual({
      prefix: 'cinema-captions',
      maxBytes: 2097152,
      requiresSession: true,
      signedOutReadable: false,
    });
  });

  it('accepts JPEG, PNG and WebP posters and WebVTT captions only', () => {
    expect(CINEMA_POSTER_UPLOAD_TYPES).toEqual({
      'image/jpeg': { extension: '.jpg' },
      'image/png': { extension: '.png' },
      'image/webp': { extension: '.webp' },
    });
    expect(CINEMA_CAPTION_UPLOAD_TYPES).toEqual({
      'text/vtt': { extension: '.vtt' },
    });
  });

  it('parses a caption key so ownership checks reach it', () => {
    expect(storageKeyOwnerId(`cinema-captions/${USER_ID}/${UUID}.vtt`)).toBe(
      USER_ID,
    );
  });

  it('parses a poster key', () => {
    expect(storageKeyOwnerId(`cinema-posters/${USER_ID}/${UUID}.webp`)).toBe(
      USER_ID,
    );
  });

  it('lists the new admin handlers as shared upload surfaces', () => {
    for (const handler of [
      'AdminCinemaTitlesController.create',
      'AdminCinemaTitlesController.update',
      'AdminCinemaTitlePartsController.createCaptionTrack',
      'AdminCinemaTitlePartsController.replaceCaptionFile',
      'AdminCinemaCollectionsController.create',
      'AdminCinemaCollectionsController.update',
    ]) {
      expect(SHARED_UPLOAD_HANDLERS.has(handler)).toBe(true);
    }
    expect(SHARED_UPLOAD_HANDLERS.has('AdminTitlesController.create')).toBe(
      false,
    );
  });
});
