import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
} from '../account/data-export-contributor';
import { MemberPreferences } from './entities/member-preferences.entity';

/**
 * `profile` -> `preferences`: the member's safety, privacy and visibility
 * switches (`member_preferences`), as one object. Null when the member never
 * changed one, which means every switch is on its default.
 */
@ExportContributor({ covers: [MemberPreferences] })
export class MemberPreferencesExportContributor implements DataExportContribution {
  readonly category = 'profile';
  readonly archiveKey = 'preferences';

  constructor(
    @InjectRepository(MemberPreferences)
    private readonly memberPreferences: Repository<MemberPreferences>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const preferences = await this.memberPreferences.findOne({
      where: { userId },
    });
    if (!preferences) return null;
    return {
      outAtWork: preferences.outAtWork,
      transSupport: preferences.transSupport,
      safeOnly: preferences.safeOnly,
      skills: preferences.skills,
      focusAreas: preferences.focusAreas,
      publicProfileEnabled: preferences.publicProfileEnabled,
      loginAlertsEnabled: preferences.loginAlertsEnabled,
      hidePushPreviews: preferences.hidePushPreviews,
      hideDatingContent: preferences.hideDatingContent,
      hideMentalHealthContent: preferences.hideMentalHealthContent,
      hideSexualityIdentityContent: preferences.hideSexualityIdentityContent,
      hideFromSuggestions: preferences.hideFromSuggestions,
      groupAddPolicy: preferences.groupAddPolicy,
      shareReadReceipts: preferences.shareReadReceipts,
      shareTyping: preferences.shareTyping,
      sharePresence: preferences.sharePresence,
      whoCanMessage: preferences.whoCanMessage,
      language: preferences.language,
      studioAutoplayNext: preferences.studioAutoplayNext,
      studioHideExplicit: preferences.studioHideExplicit,
      studioCrossfadeSeconds: preferences.studioCrossfadeSeconds,
      studioAskBeforeWarnings: preferences.studioAskBeforeWarnings,
      isListeningHistoryOn: preferences.isListeningHistoryOn,
      listeningNoticeSeenAt: preferences.listeningNoticeSeenAt
        ? preferences.listeningNoticeSeenAt.toISOString()
        : null,
      studioWelcomeSeenAt: preferences.studioWelcomeSeenAt
        ? preferences.studioWelcomeSeenAt.toISOString()
        : null,
      studioTasteGenres: preferences.studioTasteGenres ?? [],
      studioTasteMoods: preferences.studioTasteMoods ?? [],
      updatedAt: preferences.updatedAt.toISOString(),
    };
  }
}
