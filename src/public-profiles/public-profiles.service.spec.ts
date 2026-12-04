import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { SelectQueryBuilder } from 'typeorm';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import {
  resetImageUrlBaseForTesting,
  setImageUrlBase,
} from '../common/image-url';
import { HandlesService } from '../handles/handles.service';
import { MemberPreferences } from '../preferences/entities/member-preferences.entity';
import { PublicCopySurface } from '../public-copies/entities/public-copy.entity';
import {
  PublicCopiesService,
  PublicCopyTarget,
} from '../public-copies/public-copies.service';
import { Activity } from '../profiles/entities/activity.entity';
import { ActivityVisibilityService } from '../profiles/activity-visibility.service';
import { SocialLink } from '../profiles/entities/social-link.entity';
import { WorkItem } from '../profiles/entities/work-item.entity';
import { Profile, ProfileVisibility } from '../users/entities/profile.entity';
import { UserStatus } from '../users/entities/user.entity';
import { PublicProfilesService } from './public-profiles.service';

/**
 * A row as the database sees it: the profile, plus the two things that live on
 * other tables and decide whether it may be published at all.
 * `publicEnabled: null` models the common case of a member who has never opened
 * the settings page and therefore has NO `member_preferences` row — the case an
 * INNER JOIN must reject.
 */
interface Fixture {
  profile: Profile;
  status: UserStatus;
  publicEnabled: boolean | null;
}

/**
 * A semantic stand-in for the query builder. Rather than letting the test hand
 * back a canned `getOne()` result — which would pass just as happily against a
 * service with every gate deleted — this records the predicates the service
 * actually registers and then EVALUATES them against the fixtures. A removed
 * `status = 'active'` join stops filtering here, so the deactivated-member test
 * fails, which is the point.
 */
class FakeQueryBuilder {
  readonly joins: { alias: string; condition: string; params: Params }[] = [];
  readonly wheres: { condition: string; params: Params }[] = [];

  constructor(private readonly rows: Fixture[]) {}

  innerJoin(
    _target: unknown,
    alias: string,
    condition: string,
    params?: Params,
  ) {
    this.joins.push({ alias, condition, params: params ?? {} });
    return this;
  }

  where(condition: string, params?: Params) {
    this.wheres.push({ condition, params: params ?? {} });
    return this;
  }

  andWhere(condition: string, params?: Params) {
    return this.where(condition, params);
  }

  /** True when the service asked for `users.status = 'active'`. */
  get gatesOnActiveStatus(): boolean {
    return this.joins.some(
      (j) =>
        /u\.status\s*=\s*:active/.test(j.condition) &&
        j.params.active === UserStatus.Active,
    );
  }

  /** True when the service asked for `public_profile_enabled = true`. */
  get gatesOnPublicFlag(): boolean {
    return this.joins.some((j) =>
      /public_profile_enabled\s*=\s*true/.test(j.condition),
    );
  }

  /** True when the service asked for `profiles.visibility = 'open'`. */
  get gatesOnOpenVisibility(): boolean {
    return this.wheres.some(
      (w) =>
        /p\.visibility\s*=\s*:open/.test(w.condition) &&
        w.params.open === ProfileVisibility.Open,
    );
  }

  /**
   * True when the service asked for the self-hide predicate over
   * `hidden_until` (ENG-440: "Hide me for 24 hours" must gate the open-web
   * page the same way it already gates the in-app one).
   */
  get gatesOnHiddenUntil(): boolean {
    return this.wheres.some((w) => /hidden_until/.test(w.condition));
  }

  private get requestedSlug(): unknown {
    return this.wheres.find((w) => /p\.slug\s*=\s*:slug/.test(w.condition))
      ?.params.slug;
  }

  /**
   * The moved-username path (PRD-204) resolves the previous owner's CURRENT
   * profile by user id instead of by slug, and it must clear the same three
   * gates. Modelled here so a test can tell "forwards" apart from "forwards to
   * a page the member has since turned off".
   */
  private get requestedPreviousOwnerUserId(): unknown {
    return this.wheres.find((w) =>
      /p\.user_id\s*=\s*:previousOwnerUserId/.test(w.condition),
    )?.params.previousOwnerUserId;
  }

  getOne(): Promise<Profile | null> {
    const previousOwnerUserId = this.requestedPreviousOwnerUserId;
    const match = this.rows.find((row) => {
      if (previousOwnerUserId === undefined) {
        if (row.profile.slug !== this.requestedSlug) return false;
      } else if (row.profile.userId !== previousOwnerUserId) {
        return false;
      }
      if (this.gatesOnActiveStatus && row.status !== UserStatus.Active) {
        return false;
      }
      if (this.gatesOnPublicFlag && row.publicEnabled !== true) return false;
      if (
        this.gatesOnOpenVisibility &&
        row.profile.visibility !== ProfileVisibility.Open
      ) {
        return false;
      }
      if (
        this.gatesOnHiddenUntil &&
        row.profile.hiddenUntil &&
        row.profile.hiddenUntil > new Date()
      ) {
        return false;
      }
      return true;
    });
    return Promise.resolve(match?.profile ?? null);
  }
}

type Params = Record<string, unknown>;

const AVATAR_COPY_KEY =
  'public-copies/0b8e3f1c-6a2d-4c55-9e0f-2d7a1b3c4d5e/1f2e3d4c-5b6a-4789-8abc-def012345678.webp';
const WORK_COPY_KEY =
  'public-copies/2c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f/3d4e5f6a-7b8c-4d9e-8f01-2a3b4c5d6e7f.jpg';

/**
 * A stand-in for `PublicCopiesService.publicValueFor` that behaves like it:
 * an external `https://` value passes through, a storage key answers the
 * copy key for its surface, and an empty value answers null.
 */
function fakePublicValueFor(
  target: PublicCopyTarget,
  sourceValue: string | null,
): Promise<string | null> {
  if (!sourceValue) {
    return Promise.resolve(null);
  }
  if (sourceValue.startsWith('https://')) {
    return Promise.resolve(sourceValue);
  }
  return Promise.resolve(
    target.surface === PublicCopySurface.ProfileAvatar
      ? AVATAR_COPY_KEY
      : WORK_COPY_KEY,
  );
}

describe('PublicProfilesService', () => {
  let service: PublicProfilesService;
  let builder: FakeQueryBuilder;
  let fixtures: Fixture[];
  let socialRows: SocialLink[];
  let workRows: WorkItem[];
  let publicCopies: { publicValueFor: jest.Mock; publicValuesFor: jest.Mock };

  // Every field on the entity is populated, including the ones that must never
  // be published — a fixture with `identities: []` would let a leak pass
  // unnoticed because the leaked value looked empty.
  const profile = (overrides: Partial<Profile> = {}): Profile =>
    Object.assign(new Profile(), {
      userId: 'u1',
      slug: 'ada',
      firstName: 'Ada',
      lastName: 'Lovelace',
      pronouns: 'she/her',
      tagline: 'Building queer software',
      bio: 'Long-form bio.',
      location: 'Lisbon',
      avatarUrl: 'https://cdn.example/a.png',
      // The published avatar is gated on this, so the default fixture states
      // it rather than leaving it undefined: an omitted column reads as
      // "photo hidden" and would make the projection assertion pass against a
      // null it never meant to test.
      photoVisible: true,
      visibility: ProfileVisibility.Open,
      openTo: [{ kind: 'preset', id: 'mentoring' }],
      identities: ['Trans', 'Disabled or chronically ill'],
      discoverableIdentities: ['Trans'],
      lookingFor: ['Collaborators'],
      tags: ['design'],
      verified: true,
      now: 'Shipping a thing',
      // Not self-hidden by default, stated explicitly for the same reason
      // `photoVisible` is above: an omitted column must not read as either
      // state by accident.
      hiddenUntil: null,
      joinedAt: new Date('2026-01-01T00:00:00.000Z'),
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      ...overrides,
    });

  const published = (overrides: Partial<Profile> = {}): Fixture => ({
    profile: profile(overrides),
    status: UserStatus.Active,
    publicEnabled: true,
  });

  beforeEach(async () => {
    fixtures = [published()];
    socialRows = [
      Object.assign(new SocialLink(), {
        id: 's1',
        userId: 'u1',
        platform: 'mastodon',
        urlOrHandle: '@ada@example.social',
        position: 0,
      }),
    ];
    workRows = [
      Object.assign(new WorkItem(), {
        id: 'w1',
        userId: 'u1',
        category: 'Talk',
        title: 'On Notation',
        year: '2026',
        imageUrl: null,
        position: 0,
      }),
    ];

    const profiles = {
      createQueryBuilder: jest.fn(() => {
        builder = new FakeQueryBuilder(fixtures);
        return builder as unknown as SelectQueryBuilder<Profile>;
      }),
    };
    // `publicValuesFor` resolves each target of its batch through the
    // `publicValueFor` stand-in, so the per-target assertions below read
    // every target the batch held.
    const publicValueFor = jest.fn(fakePublicValueFor);
    publicCopies = {
      publicValueFor,
      publicValuesFor: jest.fn(
        (targets: PublicCopyTarget[], sourceValues: (string | null)[]) =>
          Promise.all(
            targets.map((target, index) =>
              publicValueFor(target, sourceValues[index] ?? null),
            ),
          ),
      ),
    };
    const socialLinks = { find: jest.fn(() => Promise.resolve(socialRows)) };
    const workItems = { find: jest.fn(() => Promise.resolve(workRows)) };
    const activities = { find: jest.fn(() => Promise.resolve([])) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PublicProfilesService,
        { provide: getRepositoryToken(Profile), useValue: profiles },
        { provide: getRepositoryToken(SocialLink), useValue: socialLinks },
        { provide: getRepositoryToken(WorkItem), useValue: workItems },
        { provide: getRepositoryToken(Activity), useValue: activities },
        { provide: getRepositoryToken(MemberPreferences), useValue: {} },
        {
          // The read-side activity gate. Its own spec covers which rows it
          // drops; here it passes the page through so these assertions stay
          // about the public projection.
          provide: ActivityVisibilityService,
          useValue: {
            filterVisible: jest.fn((rows: Activity[]): Promise<Activity[]> =>
              Promise.resolve(rows),
            ),
          },
        },
        {
          // No takedown by default: every published fixture is servable unless
          // a test says otherwise. A hidden/removed member is 404'd by the same
          // fail-closed gate as the others (asserted via the indistinguishable
          // 404 body), so the mapper never runs on a taken-down profile.
          provide: ContentModerationService,
          useValue: {
            statesFor: jest.fn().mockResolvedValue(new Map()),
          },
        },
        {
          // The handle registry, read-only and only for PRD-204 forwarding. No
          // reservation by default, so every existing gate test still takes the
          // plain not-found path.
          provide: HandlesService,
          useValue: {
            previousProfileOwnerOf: jest.fn().mockResolvedValue(null),
          },
        },
        // Members-only images: the page emits public copies. The fake
        // answers like the real service (external URLs pass through).
        { provide: PublicCopiesService, useValue: publicCopies },
      ],
    }).compile();

    service = module.get(PublicProfilesService);
  });

  afterEach(() => {
    resetImageUrlBaseForTesting();
  });

  describe('a published, active member', () => {
    it('returns exactly the allowlisted fields and nothing else', async () => {
      const result = await service.getBySlug('ada');

      // Deep equality on the WHOLE object, not field-by-field assertions: this
      // is what fails the moment an extra key appears in the projection.
      expect(result).toEqual({
        slug: 'ada',
        displayName: 'Ada Lovelace',
        pronouns: 'she/her',
        tagline: 'Building queer software',
        avatarUrl: 'https://cdn.example/a.png',
        bio: 'Long-form bio.',
        socials: [{ platform: 'mastodon', urlOrHandle: '@ada@example.social' }],
        work: [
          {
            category: 'Talk',
            title: 'On Notation',
            year: '2026',
            imageUrl: null,
          },
        ],
        // `activity` is a deliberate published field (2026-08-03): the public
        // page shows recent public-visible activity. The `activities` repo mock
        // returns [], so the allowlisted projection carries an empty list here.
        activity: [],
      });
    });

    // The named-key check, kept separate from the deep-equal above so a failure
    // says *which* private field escaped rather than dumping a whole diff.
    it('publishes none of the forbidden fields', async () => {
      const result = await service.getBySlug('ada');

      const forbidden = [
        'email',
        'identities',
        'discoverableIdentities',
        'lookingFor',
        'openTo',
        'outAtWork',
        'transSupport',
        'safeOnly',
        'publicProfileEnabled',
        'vouchCount',
        'connectionCount',
        'groups',
        'related',
        'status',
        'role',
        'verified',
        'visibility',
        'userId',
        'location',
        'now',
        'tags',
        'joinedAt',
        'createdAt',
        'updatedAt',
        'user',
        'limited',
      ];
      for (const key of forbidden) {
        expect(result).not.toHaveProperty(key);
      }
    });

    // ENG-151. Publishing the page and showing a face are two separate
    // decisions, and the open web is the least privileged audience of all, so
    // it cannot keep a photo that signed-in members have already lost. The
    // cost of getting this one wrong is one-way: a crawled face stays indexed
    // long after the toggle flips.
    it('withholds the avatar once the member turns photoVisible off, and publishes everything else', async () => {
      fixtures = [published({ photoVisible: false })];

      const result = await service.getBySlug('ada');

      expect(result.avatarUrl).toBeNull();
      // The rest of the page still publishes: hiding a photo is not
      // un-publishing the profile.
      expect(result.displayName).toBe('Ada Lovelace');
      expect(result.bio).toBe('Long-form bio.');
    });

    it('never serialises the raw first/last name as separate fields', async () => {
      const result = await service.getBySlug('ada');

      expect(result).not.toHaveProperty('firstName');
      expect(result).not.toHaveProperty('lastName');
      expect(result.displayName).toBe('Ada Lovelace');
    });

    it('orders socials and work by the member’s chosen position', async () => {
      await service.getBySlug('ada');

      expect(
        (
          service as unknown as {
            socialLinks: { find: jest.Mock };
          }
        ).socialLinks.find,
      ).toHaveBeenCalledWith({
        where: { userId: 'u1' },
        order: { position: 'ASC' },
      });
    });
  });

  // Members-only images: every `/files/*` object is served to signed-in
  // active members only, so the open web gets public copies that name
  // nobody, made only after the gates passed.
  describe('public image copies', () => {
    beforeEach(() => {
      setImageUrlBase('https://api.example');
    });

    it('emits only the avatar public copy', async () => {
      const privateKey =
        'member-avatars/4a5b6c7d-8e9f-4a0b-9c1d-2e3f4a5b6c7d/5b6c7d8e-9f0a-4b1c-8d2e-3f4a5b6c7d8e.webp';
      fixtures = [published({ avatarUrl: privateKey })];

      const result = await service.getBySlug('ada');

      expect(publicCopies.publicValueFor).toHaveBeenCalledWith(
        { surface: PublicCopySurface.ProfileAvatar, userId: 'u1' },
        privateKey,
      );
      expect(result.avatarUrl).toBe(
        `https://api.example/files/${AVATAR_COPY_KEY}`,
      );
      expect(JSON.stringify(result)).not.toContain(privateKey);
    });

    it('asks for no avatar copy while photoVisible is off', async () => {
      fixtures = [
        published({ avatarUrl: 'avatars/u1/a.webp', photoVisible: false }),
      ];

      const result = await service.getBySlug('ada');

      expect(result.avatarUrl).toBeNull();
      expect(publicCopies.publicValueFor).not.toHaveBeenCalledWith(
        expect.objectContaining({ surface: PublicCopySurface.ProfileAvatar }),
        expect.anything(),
      );
    });

    it('emits each work image as its own copy keyed by the work item id', async () => {
      const privateWorkKey = 'work-images/u1/w1.jpg';
      const [workRow] = workRows;
      if (!workRow) throw new Error('Expected the fixture to hold a work item');
      workRow.imageUrl = privateWorkKey;

      const result = await service.getBySlug('ada');

      expect(publicCopies.publicValuesFor).toHaveBeenCalledTimes(1);
      expect(publicCopies.publicValueFor).toHaveBeenCalledWith(
        {
          surface: PublicCopySurface.ProfileWork,
          userId: 'u1',
          targetRef: 'w1',
        },
        privateWorkKey,
      );
      expect(result.work[0]?.imageUrl).toBe(
        `https://api.example/files/${WORK_COPY_KEY}`,
      );
      expect(JSON.stringify(result)).not.toContain(privateWorkKey);
    });

    it('shows no image when a copy cannot be made, and still serves the page', async () => {
      fixtures = [published({ avatarUrl: 'avatars/u1/a.webp' })];
      publicCopies.publicValueFor.mockResolvedValue(null);

      const result = await service.getBySlug('ada');

      expect(result.avatarUrl).toBeNull();
      expect(result.displayName).toBe('Ada Lovelace');
    });

    it('makes no copy for a page that fails the gate', async () => {
      fixtures = [{ ...published(), publicEnabled: false }];

      await expect(service.getBySlug('ada')).rejects.toBeInstanceOf(
        NotFoundException,
      );

      expect(publicCopies.publicValuesFor).not.toHaveBeenCalled();
      expect(publicCopies.publicValueFor).not.toHaveBeenCalled();
    });

    it('makes no copy for a taken-down member', async () => {
      (
        service as unknown as {
          contentModeration: { statesFor: jest.Mock };
        }
      ).contentModeration.statesFor.mockResolvedValue(
        new Map([['u1', { hidden: true, removed: false }]]),
      );

      await expect(service.getBySlug('ada')).rejects.toBeInstanceOf(
        NotFoundException,
      );

      expect(publicCopies.publicValueFor).not.toHaveBeenCalled();
    });
  });

  describe('the gate', () => {
    const expectNotFound = async (slug: string) => {
      await expect(service.getBySlug(slug)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    };

    it('404s when the member has not enabled the public profile', async () => {
      fixtures = [{ ...published(), publicEnabled: false }];

      await expectNotFound('ada');
    });

    // Fail closed: no preferences row must never read as "published".
    it('404s when the member has no preferences row at all', async () => {
      fixtures = [{ ...published(), publicEnabled: null }];

      await expectNotFound('ada');
    });

    // Deactivation and the 30-day erasure grace period both land on
    // `deactivated`; the UI promises the member is already hidden.
    it('404s for a deactivated member even with the flag on', async () => {
      fixtures = [{ ...published(), status: UserStatus.Deactivated }];

      await expectNotFound('ada');
    });

    it('404s for a suspended member even with the flag on', async () => {
      fixtures = [{ ...published(), status: UserStatus.Suspended }];

      await expectNotFound('ada');
    });

    it('404s for an unknown slug', async () => {
      await expectNotFound('nobody-here');
    });

    // The composition rule: the flag intersects visibility, never overrides it.
    it('404s when visibility is network, even with the flag on', async () => {
      fixtures = [published({ visibility: ProfileVisibility.Network })];

      await expectNotFound('ada');
    });

    it('404s when visibility is private, even with the flag on', async () => {
      fixtures = [published({ visibility: ProfileVisibility.Private })];

      await expectNotFound('ada');
    });

    // ENG-440. During "Hide me for 24 hours" the in-app profile already 404s
    // for every non-owner viewer; the open-web page must give the same
    // answer and stop keeping the name, face, bio and links indexable.
    it('404s while a self-hide (hidden_until) is live, even with the flag on', async () => {
      fixtures = [
        published({ hiddenUntil: new Date(Date.now() + 60 * 60 * 1000) }),
      ];

      await expectNotFound('ada');
    });

    it('still publishes once a past self-hide has lapsed', async () => {
      fixtures = [
        published({ hiddenUntil: new Date(Date.now() - 60 * 60 * 1000) }),
      ];

      const result = await service.getBySlug('ada');

      expect(result.displayName).toBe('Ada Lovelace');
    });

    it('applies all four gates in the query itself', async () => {
      await service.getBySlug('ada');

      expect(builder.gatesOnActiveStatus).toBe(true);
      expect(builder.gatesOnPublicFlag).toBe(true);
      expect(builder.gatesOnOpenVisibility).toBe(true);
      expect(builder.gatesOnHiddenUntil).toBe(true);
    });
  });

  describe('indistinguishability', () => {
    // A 403, or any wording that differs by reason, would confirm the member
    // exists — the exact fact an unpublished member is withholding.
    it('gives an identical 404 body for unknown, unpublished and deactivated', async () => {
      const bodies: unknown[] = [];

      const capture = async (slug: string) => {
        try {
          await service.getBySlug(slug);
          throw new Error('expected a NotFoundException');
        } catch (err) {
          expect(err).toBeInstanceOf(NotFoundException);
          bodies.push((err as NotFoundException).getResponse());
        }
      };

      await capture('no-such-slug');

      fixtures = [{ ...published(), publicEnabled: false }];
      await capture('ada');

      fixtures = [{ ...published(), status: UserStatus.Deactivated }];
      await capture('ada');

      fixtures = [published({ visibility: ProfileVisibility.Private })];
      await capture('ada');

      fixtures = [
        published({ hiddenUntil: new Date(Date.now() + 60 * 60 * 1000) }),
      ];
      await capture('ada');

      expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(1);
    });

    // An unpublished member's related rows must not even be read — no query, no
    // timing difference, nothing in a slow-query log.
    it('does not read socials or work for an unpublished member', async () => {
      fixtures = [{ ...published(), publicEnabled: false }];
      const repos = service as unknown as {
        socialLinks: { find: jest.Mock };
        workItems: { find: jest.Mock };
      };

      await expect(service.getBySlug('ada')).rejects.toBeInstanceOf(
        NotFoundException,
      );

      expect(repos.socialLinks.find).not.toHaveBeenCalled();
      expect(repos.workItems.find).not.toHaveBeenCalled();
    });
  });

  // PRD-204. This is the address a member prints on a card or leaves in a bio,
  // so it is the link most likely to be old, and the person who hits the wall
  // is a stranger with no account and no way to search for anybody.
  describe('a username its owner renamed away from', () => {
    const internals = () =>
      service as unknown as {
        handles: { previousProfileOwnerOf: jest.Mock };
        contentModeration: { statesFor: jest.Mock };
      };

    const reservedFor = (userId: string) => {
      internals().handles.previousProfileOwnerOf.mockResolvedValue(userId);
    };

    const bodyOf = async (slug: string): Promise<unknown> => {
      try {
        await service.getBySlug(slug);
        throw new Error('expected a NotFoundException');
      } catch (err) {
        expect(err).toBeInstanceOf(NotFoundException);
        return (err as NotFoundException).getResponse();
      }
    };

    it('forwards to the current username while the reclaim cooldown runs', async () => {
      fixtures = [published({ slug: 'ada-l' })];
      reservedFor('u1');

      expect(await bodyOf('ada')).toEqual({
        code: 'PROFILE_MOVED',
        message: 'That username has moved',
        slug: 'ada-l',
      });
    });

    // The oracle guard. An anonymous caller learning that an account still
    // exists is a disclosure in itself, and a member who renamed AND turned
    // their public page off has said no twice.
    it('gives the plain 404 when the former owner has un-published their page', async () => {
      fixtures = [{ ...published({ slug: 'ada-l' }), publicEnabled: false }];
      reservedFor('u1');

      const unpublished = await bodyOf('ada');

      internals().handles.previousProfileOwnerOf.mockResolvedValue(null);
      fixtures = [];
      expect(unpublished).toEqual(await bodyOf('no-such-slug'));
    });

    it('gives the plain 404 when a takedown stands against the former owner', async () => {
      fixtures = [published({ slug: 'ada-l' })];
      reservedFor('u1');
      internals().contentModeration.statesFor.mockResolvedValue(
        new Map([['u1', { hidden: true, removed: false }]]),
      );

      const takenDown = await bodyOf('ada');

      internals().handles.previousProfileOwnerOf.mockResolvedValue(null);
      internals().contentModeration.statesFor.mockResolvedValue(new Map());
      fixtures = [];
      expect(takenDown).toEqual(await bodyOf('no-such-slug'));
    });

    // F37n: the forward reads the member subject under the old slug, the
    // current slug and the user id in one lookup.
    it('gives the plain 404 when a takedown was filed under the old slug', async () => {
      fixtures = [published({ slug: 'ada-l' })];
      reservedFor('u1');
      internals().contentModeration.statesFor.mockResolvedValue(
        new Map([['ada', { hidden: false, removed: true }]]),
      );

      const takenDown = await bodyOf('ada');

      expect(internals().contentModeration.statesFor).toHaveBeenLastCalledWith(
        'member',
        ['ada-l', 'u1', 'ada', 'u1'],
      );
      internals().handles.previousProfileOwnerOf.mockResolvedValue(null);
      internals().contentModeration.statesFor.mockResolvedValue(new Map());
      fixtures = [];
      expect(takenDown).toEqual(await bodyOf('no-such-slug'));
    });

    it('gives the plain 404 when no reservation holds the name', async () => {
      fixtures = [published({ slug: 'ada-l' })];

      expect(await bodyOf('ada')).toEqual(await bodyOf('no-such-slug'));
    });

    // ENG-440, the forwarding half: the previous owner's current page runs
    // through the same `publishedProfileQuery`, so a self-hide on THEIR
    // current profile must block the forward exactly as an un-publish does
    // above.
    it('gives the plain 404 when the former owner has self-hidden their current page', async () => {
      fixtures = [
        published({
          slug: 'ada-l',
          hiddenUntil: new Date(Date.now() + 60 * 60 * 1000),
        }),
      ];
      reservedFor('u1');

      const hidden = await bodyOf('ada');

      internals().handles.previousProfileOwnerOf.mockResolvedValue(null);
      fixtures = [];
      expect(hidden).toEqual(await bodyOf('no-such-slug'));
    });
  });
});
