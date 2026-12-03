import { Repository } from 'typeorm';
import { MemberPreferences } from './entities/member-preferences.entity';
import { MemberPreferencesExportContributor } from './preferences-export-contributors';

const MEMBER_ID = 'user-1';

/** A repository stub exposing only the given finder methods. */
function repositoryWith<Entity extends object>(
  methods: Partial<Record<'find' | 'findOne', jest.Mock>>,
): Repository<Entity> {
  return methods as unknown as Repository<Entity>;
}

describe('MemberPreferencesExportContributor', () => {
  it('exports the settings row with its timestamp as an ISO string', async () => {
    const findOne = jest.fn().mockResolvedValue({
      userId: 'user-1',
      outAtWork: 'private',
      transSupport: ['name'],
      safeOnly: true,
      skills: [],
      focusAreas: [],
      publicProfileEnabled: false,
      loginAlertsEnabled: true,
      hidePushPreviews: true,
      hideDatingContent: false,
      hideMentalHealthContent: true,
      hideSexualityIdentityContent: false,
      hideFromSuggestions: true,
      groupAddPolicy: 'invite_only',
      shareReadReceipts: false,
      shareTyping: true,
      sharePresence: false,
      whoCanMessage: 'connections',
      language: 'pt',
      updatedAt: new Date('2026-03-01T10:00:00.000Z'),
    });
    const contributor = new MemberPreferencesExportContributor(
      repositoryWith({ findOne }),
    );

    const result = (await contributor.buildContribution('user-1')) as Record<
      string,
      unknown
    >;

    expect(findOne).toHaveBeenCalledWith({ where: { userId: 'user-1' } });
    expect(result).toMatchObject({
      outAtWork: 'private',
      hideMentalHealthContent: true,
      groupAddPolicy: 'invite_only',
      language: 'pt',
      updatedAt: '2026-03-01T10:00:00.000Z',
    });
    expect(result).not.toHaveProperty('userId');
  });
});

describe('MemberPreferencesExportContributor, Studio player settings', () => {
  it('exports the four Studio player settings with the other switches', async () => {
    const findOne = jest.fn().mockResolvedValue({
      userId: MEMBER_ID,
      language: 'pt',
      studioAutoplayNext: false,
      studioHideExplicit: true,
      studioCrossfadeSeconds: 6,
      studioAskBeforeWarnings: false,
      isListeningHistoryOn: false,
      listeningNoticeSeenAt: new Date('2026-10-20T08:00:00.000Z'),
      updatedAt: new Date('2026-10-13T09:00:00.000Z'),
    });
    const contributor = new MemberPreferencesExportContributor(
      repositoryWith<MemberPreferences>({ findOne }),
    );

    const exported = (await contributor.buildContribution(MEMBER_ID)) as Record<
      string,
      unknown
    >;

    expect(findOne).toHaveBeenCalledWith({ where: { userId: MEMBER_ID } });
    expect(exported).toEqual(
      expect.objectContaining({
        language: 'pt',
        studioAutoplayNext: false,
        studioHideExplicit: true,
        studioCrossfadeSeconds: 6,
        studioAskBeforeWarnings: false,
        isListeningHistoryOn: false,
        listeningNoticeSeenAt: '2026-10-20T08:00:00.000Z',
        updatedAt: '2026-10-13T09:00:00.000Z',
      }),
    );
  });

  it('exports the listening history switch and the notice date, null staying null', async () => {
    const findOne = jest.fn().mockResolvedValue({
      userId: MEMBER_ID,
      language: 'pt',
      isListeningHistoryOn: true,
      listeningNoticeSeenAt: null,
      updatedAt: new Date('2026-10-13T09:00:00.000Z'),
    });
    const contributor = new MemberPreferencesExportContributor(
      repositoryWith<MemberPreferences>({ findOne }),
    );

    const exported = (await contributor.buildContribution(MEMBER_ID)) as Record<
      string,
      unknown
    >;

    expect(exported).toEqual(
      expect.objectContaining({
        isListeningHistoryOn: true,
        listeningNoticeSeenAt: null,
      }),
    );
  });
});

describe('MemberPreferencesExportContributor, Studio welcome', () => {
  it('exports the welcome stamp and the taste picks', async () => {
    const findOne = jest.fn().mockResolvedValue({
      userId: MEMBER_ID,
      language: 'pt',
      studioWelcomeSeenAt: new Date('2026-10-27T10:00:00.000Z'),
      studioTasteGenres: ['fado', 'jazz'],
      studioTasteMoods: ['tender'],
      updatedAt: new Date('2026-10-27T10:00:00.000Z'),
    });
    const contributor = new MemberPreferencesExportContributor(
      repositoryWith<MemberPreferences>({ findOne }),
    );

    const exported = (await contributor.buildContribution(MEMBER_ID)) as Record<
      string,
      unknown
    >;

    expect(exported).toEqual(
      expect.objectContaining({
        studioWelcomeSeenAt: '2026-10-27T10:00:00.000Z',
        studioTasteGenres: ['fado', 'jazz'],
        studioTasteMoods: ['tender'],
      }),
    );
  });

  it('exports a null stamp and empty picks for a member who never saved', async () => {
    const findOne = jest.fn().mockResolvedValue({
      userId: MEMBER_ID,
      language: 'pt',
      studioWelcomeSeenAt: null,
      studioTasteGenres: [],
      studioTasteMoods: [],
      updatedAt: new Date('2026-10-27T10:00:00.000Z'),
    });
    const contributor = new MemberPreferencesExportContributor(
      repositoryWith<MemberPreferences>({ findOne }),
    );

    const exported = (await contributor.buildContribution(MEMBER_ID)) as Record<
      string,
      unknown
    >;

    expect(exported).toEqual(
      expect.objectContaining({
        studioWelcomeSeenAt: null,
        studioTasteGenres: [],
        studioTasteMoods: [],
      }),
    );
  });
});
