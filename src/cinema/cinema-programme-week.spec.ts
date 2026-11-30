import {
  currentProgrammeWeekStart,
  isIsoDate,
  isMonday,
  mondayOf,
} from './cinema-programme-week';

describe('cinema programme week', () => {
  it('reads Monday 00:30 Lisbon on the first night of summer time as the new week', () => {
    expect(currentProgrammeWeekStart(new Date('2026-03-29T23:30:00Z'))).toBe(
      '2026-03-30',
    );
  });

  it('reads Sunday 23:30 Lisbon as the old week', () => {
    expect(currentProgrammeWeekStart(new Date('2026-03-29T22:30:00Z'))).toBe(
      '2026-03-23',
    );
  });

  it('finds the Monday of any date and checks Mondays', () => {
    expect(mondayOf('2026-11-29')).toBe('2026-11-23');
    expect(mondayOf('2026-11-30')).toBe('2026-11-30');
    expect(isMonday('2026-11-30')).toBe(true);
    expect(isMonday('2026-12-01')).toBe(false);
    expect(isIsoDate('2026-02-30')).toBe(false);
    expect(isIsoDate('2026-02-28')).toBe(true);
  });
});
