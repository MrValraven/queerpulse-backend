import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
} from '../account/data-export-contributor';
import { EventMatchEntry } from './entities/event-match-entry.entity';
import { FriendMatchProfile } from './entities/friend-match-profile.entity';
import { MatchAvoidance } from './entities/match-avoidance.entity';
import { MatchFeedback } from './entities/match-feedback.entity';
import { MatchGroupFeedback } from './entities/match-group-feedback.entity';

/**
 * `goTogether`: the member's Go together questionnaire, the opt-ins they
 * made, the "meet again" verdicts they gave about other people, their
 * answers about each group as a whole, and their private "Not for me"
 * avoidances.
 *
 * Only the member's own rows go into the export: the answers and verdicts
 * this member gave themselves. A "meet again" verdict is one member's
 * private read of another, so a row where this member is only the subject
 * (`rateeId`) stays in the rater's own export.
 */
@ExportContributor({
  covers: [
    FriendMatchProfile,
    EventMatchEntry,
    MatchFeedback,
    MatchGroupFeedback,
    MatchAvoidance,
  ],
})
export class GoTogetherExportContributor implements DataExportContribution {
  readonly category = 'goTogether';
  readonly archiveKey = 'go-together';

  constructor(
    @InjectRepository(FriendMatchProfile)
    private readonly profiles: Repository<FriendMatchProfile>,
    @InjectRepository(EventMatchEntry)
    private readonly entries: Repository<EventMatchEntry>,
    @InjectRepository(MatchFeedback)
    private readonly feedback: Repository<MatchFeedback>,
    @InjectRepository(MatchGroupFeedback)
    private readonly groupFeedback: Repository<MatchGroupFeedback>,
    @InjectRepository(MatchAvoidance)
    private readonly avoidances: Repository<MatchAvoidance>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const [profile, entries, given, groupAnswers, avoided] = await Promise.all([
      this.profiles.findOne({ where: { userId } }),
      this.entries.find({ where: { userId }, order: { createdAt: 'ASC' } }),
      this.feedback.find({
        where: { raterId: userId },
        order: { createdAt: 'ASC' },
      }),
      this.groupFeedback.find({
        where: { raterId: userId },
        order: { createdAt: 'ASC' },
      }),
      this.avoidances.find({
        where: { userId },
        order: { createdAt: 'ASC' },
      }),
    ]);
    return {
      questionnaire: profile
        ? {
            answers: profile.answers,
            questionnaireVersion: profile.questionnaireVersion,
            consentedAt: profile.consentedAt.toISOString(),
            updatedAt: profile.updatedAt.toISOString(),
          }
        : null,
      optIns: entries.map((entry) => ({
        eventId: entry.eventId,
        status: entry.status,
        pairStatus: entry.pairStatus,
        lens: entry.lens,
        lensConsentedAt: entry.lensConsentedAt?.toISOString() ?? null,
        hostAnswers: entry.hostAnswers,
        groupId: entry.groupId,
        checkedInAt: entry.checkedInAt?.toISOString() ?? null,
        leftEventAt: entry.leftEventAt?.toISOString() ?? null,
        createdAt: entry.createdAt.toISOString(),
      })),
      meetAgainAnswersGiven: given.map((row) => ({
        groupId: row.groupId,
        aboutUserId: row.rateeId,
        verdict: row.verdict,
        updatedAt: row.updatedAt.toISOString(),
      })),
      groupAnswersGiven: groupAnswers.map((row) => ({
        groupId: row.groupId,
        clicked: row.clicked,
        goAgain: row.goAgain,
        updatedAt: row.updatedAt.toISOString(),
      })),
      notForMe: avoided.map((row) => ({
        userId: row.avoidedUserId,
        createdAt: row.createdAt.toISOString(),
      })),
    };
  }
}
