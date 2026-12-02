import { Repository } from 'typeorm';
import {
  AccountExportService,
  toReceivedVouchExport,
} from './account-export.service';
import { Connection } from '../connections/entities/connection.entity';
import { EventRsvp } from '../events/entities/event-rsvp.entity';
import { Event } from '../events/entities/event.entity';
import { ForumPost } from '../forum/entities/forum-post.entity';
import { ForumThread } from '../forum/entities/forum-thread.entity';
import { IdentitiesService } from '../identities/identities.service';
import {
  LandingFeature,
  LandingSection,
} from '../landing/entities/landing-feature.entity';
import { Message } from '../messaging/entities/message.entity';
import { Activity } from '../profiles/entities/activity.entity';
import { Profile } from '../users/entities/profile.entity';
import { User } from '../users/entities/user.entity';
import { Vouch } from '../vouch/entities/vouch.entity';

const MEMBER_ID = 'member-id';
const ANONYMOUS_VOUCHER_ID = 'anonymous-voucher-id';
const NAMED_VOUCHER_ID = 'named-voucher-id';
const STAFF_ID = 'staff-id';

function vouchRow(overrides: Partial<Vouch>): Vouch {
  return {
    id: 'vouch-id',
    voucherId: NAMED_VOUCHER_ID,
    voucheeId: MEMBER_ID,
    note: 'Lovely person',
    relationships: ['friends'],
    anonymous: false,
    withdrawnAt: null,
    reactivatedAt: null,
    createdAt: new Date('2026-11-01T10:00:00.000Z'),
    ...overrides,
  };
}

function landingRow(overrides: Partial<LandingFeature>): LandingFeature {
  return {
    id: 'slot-id',
    section: LandingSection.Member,
    targetId: MEMBER_ID,
    position: 2,
    copy: {
      quote: 'Found my people here',
      subtitle: 'Bookbinder',
      photoKey: 'homepage-landing/slot-uuid/photo-uuid',
      photoConsentedAt: '2026-10-01T09:00:00.000Z',
      photoConsentedBy: STAFF_ID,
      photoFraming: { focusX: 0.5, focusY: 0.4, zoom: 1 },
      photoFramedKey: 'homepage-landing/slot-uuid/photo-uuid',
    },
    active: true,
    createdBy: STAFF_ID,
    createdAt: new Date('2026-10-01T08:00:00.000Z'),
    updatedAt: new Date('2026-10-02T08:00:00.000Z'),
    ...overrides,
  };
}

/** The service over in-memory repositories. Only the ones a test reads hold
 *  anything; the rest answer empty. */
function buildService(sources: {
  vouchesGiven?: Vouch[];
  vouchesReceived?: Vouch[];
  landingRows?: LandingFeature[];
}): {
  service: AccountExportService;
  landingFind: jest.Mock;
} {
  const emptyFind = { find: jest.fn().mockResolvedValue([]) };
  const userQuery = {
    addSelect: jest.fn().mockReturnThis(),
    leftJoin: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    getOne: jest.fn().mockResolvedValue({
      email: 'member@example.test',
      status: 'active',
      role: 'member',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      activatedAt: null,
      onboardedAt: null,
      invitedBy: null,
    }),
  };
  const users = { createQueryBuilder: jest.fn(() => userQuery) };
  const profiles = {
    findOne: jest.fn().mockResolvedValue({
      firstName: 'Ines',
      lastName: 'Rocha',
      featuredConsent: true,
    }),
  };
  const vouches = {
    find: jest.fn(({ where }: { where: Partial<Vouch> }) =>
      Promise.resolve(
        where.voucherId === MEMBER_ID
          ? (sources.vouchesGiven ?? [])
          : (sources.vouchesReceived ?? []),
      ),
    ),
  };
  const landingFind = jest.fn().mockResolvedValue(sources.landingRows ?? []);
  const service = new AccountExportService(
    users as unknown as Repository<User>,
    profiles as unknown as Repository<Profile>,
    emptyFind as unknown as Repository<Message>,
    emptyFind as unknown as Repository<ForumThread>,
    emptyFind as unknown as Repository<ForumPost>,
    emptyFind as unknown as Repository<Event>,
    emptyFind as unknown as Repository<EventRsvp>,
    emptyFind as unknown as Repository<Connection>,
    vouches as unknown as Repository<Vouch>,
    emptyFind as unknown as Repository<Activity>,
    { find: landingFind } as unknown as Repository<LandingFeature>,
    {} as IdentitiesService,
    [],
  );
  return { service, landingFind };
}

describe('AccountExportService received vouches (SEC-136)', () => {
  it('exports an anonymous vouch with no voucher id and no vouch row id', () => {
    const exported = toReceivedVouchExport(
      vouchRow({ anonymous: true, voucherId: ANONYMOUS_VOUCHER_ID }),
    );

    expect(exported).toEqual({
      type: 'vouch',
      direction: 'received',
      id: null,
      counterpartyId: null,
      note: 'Lovely person',
      relationships: ['friends'],
      anonymous: true,
      createdAt: '2026-11-01T10:00:00.000Z',
    });
    expect(JSON.stringify(exported)).not.toContain(ANONYMOUS_VOUCHER_ID);
  });

  it('keeps the voucher id on a named vouch', () => {
    expect(toReceivedVouchExport(vouchRow({}))).toEqual(
      expect.objectContaining({
        id: 'vouch-id',
        counterpartyId: NAMED_VOUCHER_ID,
        anonymous: false,
      }),
    );
  });

  it('never carries an anonymous voucher id anywhere in the connections archive', async () => {
    const { service } = buildService({
      vouchesReceived: [
        vouchRow({
          id: 'anonymous-vouch-id',
          anonymous: true,
          voucherId: ANONYMOUS_VOUCHER_ID,
        }),
        vouchRow({}),
      ],
      vouchesGiven: [
        vouchRow({
          id: 'given-vouch-id',
          voucherId: MEMBER_ID,
          voucheeId: 'someone-else',
          anonymous: true,
        }),
      ],
    });

    const archive = await service.build(MEMBER_ID, ['connections']);
    const serialized = JSON.stringify(archive);

    expect(serialized).not.toContain(ANONYMOUS_VOUCHER_ID);
    expect(serialized).not.toContain('anonymous-vouch-id');
    // The member's own anonymous vouch keeps its counterparty: they made it.
    expect(archive.connections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          direction: 'given',
          counterpartyId: 'someone-else',
          anonymous: true,
        }),
      ]),
    );
  });
});

describe('AccountExportService homepage slots (ENG-713)', () => {
  it('exports the member slots and featured consent, without staff ids', async () => {
    const { service, landingFind } = buildService({
      landingRows: [landingRow({})],
    });

    const archive = await service.build(MEMBER_ID, ['profile']);
    const profile = archive.profile as Record<string, unknown>;

    expect(landingFind).toHaveBeenCalledWith({
      where: { section: LandingSection.Member, targetId: MEMBER_ID },
      order: { createdAt: 'ASC' },
    });
    expect(profile.featuredConsent).toBe(true);
    expect(profile.homepageFeatures).toEqual([
      {
        id: 'slot-id',
        section: 'member',
        active: true,
        position: 2,
        quote: 'Found my people here',
        subtitle: 'Bookbinder',
        photoKey: 'homepage-landing/slot-uuid/photo-uuid',
        photoConsentedAt: '2026-10-01T09:00:00.000Z',
        photoFraming: { focusX: 0.5, focusY: 0.4, zoom: 1 },
        createdAt: '2026-10-01T08:00:00.000Z',
        updatedAt: '2026-10-02T08:00:00.000Z',
      },
    ]);
    expect(JSON.stringify(profile)).not.toContain(STAFF_ID);
  });

  it('exports an empty list for a member who was never featured', async () => {
    const { service } = buildService({});

    const archive = await service.build(MEMBER_ID, ['profile']);

    expect(
      (archive.profile as Record<string, unknown>).homepageFeatures,
    ).toEqual([]);
  });
});
