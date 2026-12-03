import {
  resetImageUrlBaseForTesting,
  setImageUrlBase,
} from '../../common/image-url';
import {
  Event,
  EventVenueConfirmation,
} from '../../events/entities/event.entity';
import { Profile } from '../../users/entities/profile.entity';
import { toVenueEventAttachmentDTO } from './venue-event-attachment.dto';

// C6 (2026-12-03): pins the organiser's avatar on a venue's event list as it
// was served before the photo gate moved into `common/member-ref.ts`.
const HOST_AVATAR_KEY =
  'avatars/11111111-1111-1111-1111-111111111111/22222222-2222-2222-2222-222222222222.jpg';

const ATTACHED_EVENT = {
  id: 'event-1',
  slug: 'drag-brunch',
  title: 'Drag brunch',
  startAt: new Date('2026-12-20T12:00:00.000Z'),
  endAt: null,
  venueConfirmation: EventVenueConfirmation.Confirmed,
  venueConfirmedAt: new Date('2026-12-02T09:00:00.000Z'),
  createdAt: new Date('2026-12-01T09:00:00.000Z'),
  visibility: 'public',
} as unknown as Event;

function hostProfile(overrides: Partial<Profile> = {}): Profile {
  return {
    userId: 'host-1',
    slug: 'ana-silva',
    firstName: 'Ana',
    lastName: 'Silva',
    avatarUrl: HOST_AVATAR_KEY,
    photoVisible: true,
    ...overrides,
  } as Profile;
}

describe('toVenueEventAttachmentDTO host avatar gate (C6 pin)', () => {
  beforeEach(() => setImageUrlBase('https://api.test'));
  afterEach(() => resetImageUrlBaseForTesting());

  it('serves the resolved avatar URL while the photo is visible', () => {
    expect(
      toVenueEventAttachmentDTO(ATTACHED_EVENT, hostProfile()).host,
    ).toEqual({
      slug: 'ana-silva',
      firstName: 'Ana',
      lastName: 'Silva',
      avatarUrl: `https://api.test/files/${HOST_AVATAR_KEY}`,
    });
  });

  it('serves no avatar while the photo is hidden and keeps the name', () => {
    expect(
      toVenueEventAttachmentDTO(
        ATTACHED_EVENT,
        hostProfile({ photoVisible: false }),
      ).host,
    ).toEqual({
      slug: 'ana-silva',
      firstName: 'Ana',
      lastName: 'Silva',
      avatarUrl: null,
    });
  });

  it('gives the organiser no owner exception: the mapper takes no viewer, so a hidden photo is hidden for everyone', () => {
    const ownHiddenHost = hostProfile({ photoVisible: false });
    expect(
      toVenueEventAttachmentDTO(ATTACHED_EVENT, ownHiddenHost).host,
    ).toEqual(expect.objectContaining({ avatarUrl: null }));
  });

  it('serves no host when no profile is linked (an erased organiser)', () => {
    expect(
      toVenueEventAttachmentDTO(ATTACHED_EVENT, undefined).host,
    ).toBeNull();
  });
});
