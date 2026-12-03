import {
  resetImageUrlBaseForTesting,
  setImageUrlBase,
} from '../common/image-url';
import { MemberLookup } from '../common/member-ref';
import { EventPhoto } from './entities/event-photo.entity';
import { toEventPhotoViews } from './event-photo-response';

const UPLOADER_ID = 'ee000000-0000-4000-8000-000000000001';
const PHOTO_KEY = `gathering-photos/${UPLOADER_ID}/ee000000-0000-4000-8000-000000000002.jpg`;

const photo = (overrides: Partial<EventPhoto> = {}): EventPhoto => ({
  id: 'ee000000-0000-4000-8000-000000000003',
  eventId: 'ee000000-0000-4000-8000-000000000004',
  storageKey: PHOTO_KEY,
  uploaderId: null,
  caption: 'Dance floor at midnight',
  createdAt: new Date('2026-12-02T09:00:00.000Z'),
  ...overrides,
});

const memberLookupReturning = (
  refs: Map<string, unknown> = new Map(),
): MemberLookup =>
  ({
    byUserIds: jest.fn().mockResolvedValue(refs),
  }) as unknown as MemberLookup;

describe('toEventPhotoViews', () => {
  beforeAll(() => setImageUrlBase('https://api.test'));
  afterAll(() => resetImageUrlBaseForTesting());

  it('addresses each photo through the authorizing files route', async () => {
    const [view] = await toEventPhotoViews([photo()], memberLookupReturning());
    expect(view!.url).toBe(`https://api.test/files/${PHOTO_KEY}`);
  });

  it('keeps the uploader ref the lookup resolves', async () => {
    const uploaderRef = { id: UPLOADER_ID, displayName: 'Philippine' };
    const [view] = await toEventPhotoViews(
      [photo({ uploaderId: UPLOADER_ID })],
      memberLookupReturning(new Map([[UPLOADER_ID, uploaderRef]])),
    );
    expect(view!.uploader).toBe(uploaderRef);
    expect(view!.caption).toBe('Dance floor at midnight');
    expect(view!.createdAt).toBe('2026-12-02T09:00:00.000Z');
  });
});
