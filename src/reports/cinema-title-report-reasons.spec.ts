import { CINEMA_TITLE_SUBJECT_SQL } from '../moderation/report-subject-resolver.service';
import { ReportSubjectType } from './entities/report.entity';
import { reasonsFor } from './reason-catalogue';

describe('Cinema film report subject', () => {
  it('stores the label the enum migration adds', () => {
    expect(ReportSubjectType.CinemaTitle).toBe('cinema_title');
  });

  it('offers the contract reasons for a film', () => {
    expect(
      reasonsFor(ReportSubjectType.CinemaTitle).map((reason) => reason.code),
    ).toEqual([
      'outing',
      'doxxing',
      'harassment',
      'hate_speech',
      'impersonation',
      'copyright',
      'discrimination',
      'untagged_explicit',
      'spam',
      'other',
    ]);
  });

  it('resolves a film report to no author with the title as excerpt', () => {
    expect(CINEMA_TITLE_SUBJECT_SQL).toContain('FROM cinema_titles t');
    expect(CINEMA_TITLE_SUBJECT_SQL).toContain('NULL::uuid AS author_user_id');
    expect(CINEMA_TITLE_SUBJECT_SQL).toContain("NULLIF(btrim(t.title), '')");
  });
});
