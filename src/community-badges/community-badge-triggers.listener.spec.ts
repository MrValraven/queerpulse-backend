// Failures are asserted on what reaches Sentry, so the SDK is a spy.
jest.mock('@sentry/node', () => ({ captureException: jest.fn() }));

import { Logger } from '@nestjs/common';
import * as Sentry from '@sentry/node';
import { AccessTier } from '../communities/entities/community.entity';
import { CommunityBadgeTriggersListener } from './community-badge-triggers.listener';

describe('CommunityBadgeTriggersListener', () => {
  let listener: CommunityBadgeTriggersListener;
  let awarding: { evaluateMember: jest.Mock };
  let dataSource: { query: jest.Mock };

  const postEvent = (overrides: Record<string, unknown> = {}) => ({
    authorId: 'u1',
    communitySlug: 'night-swim',
    communityName: 'Night Swim',
    accessTier: AccessTier.Public,
    postId: 'p1',
    excerpt: 'hello',
    ...overrides,
  });
  const replyEvent = (overrides: Record<string, unknown> = {}) => ({
    communityId: 'c1',
    authorId: 'u1',
    postId: 'p1',
    replyId: 'r1',
    ...overrides,
  });
  const checkInEvent = (overrides: Record<string, unknown> = {}) => ({
    eventId: 'e1',
    communityId: 'c1',
    userId: 'u1',
    ...overrides,
  });
  const volunteerEvent = (overrides: Record<string, unknown> = {}) => ({
    signupId: 's1',
    opportunityId: 'o1',
    opportunitySlug: 'beach-cleanup',
    volunteerId: 'u1',
    confirmedById: 'u2',
    attended: true,
    hoursContributed: 2,
    completedAt: '2026-11-22T10:00:00.000Z',
    ...overrides,
  });

  beforeEach(() => {
    awarding = { evaluateMember: jest.fn().mockResolvedValue(0) };
    dataSource = { query: jest.fn() };
    listener = new CommunityBadgeTriggersListener(
      awarding as never,
      dataSource as never,
    );
    (Sentry.captureException as jest.Mock).mockReset();
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('notifies on a post through the community resolved by slug', async () => {
    dataSource.query.mockResolvedValue([{ id: 'c1' }]);
    await listener.onPostCreated(
      postEvent({ communitySlug: 'night-swim', authorId: 'u1' }),
    );
    expect(dataSource.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM "communities" WHERE "slug" = $1'),
      ['night-swim'],
    );
    expect(awarding.evaluateMember).toHaveBeenCalledWith({
      communityId: 'c1',
      userId: 'u1',
      shouldNotify: true,
    });
  });

  it('evaluates nothing for a post whose slug resolves to no community', async () => {
    dataSource.query.mockResolvedValue([]);
    await listener.onPostCreated(postEvent());
    expect(awarding.evaluateMember).not.toHaveBeenCalled();
  });

  it('notifies on a reply', async () => {
    await listener.onReplyCreated(replyEvent());
    expect(awarding.evaluateMember).toHaveBeenCalledWith({
      communityId: 'c1',
      userId: 'u1',
      shouldNotify: true,
    });
  });

  it('notifies on a check-in at a community event', async () => {
    await listener.onAttendeeCheckedIn(checkInEvent());
    expect(awarding.evaluateMember).toHaveBeenCalledWith({
      communityId: 'c1',
      userId: 'u1',
      shouldNotify: true,
    });
  });

  it('ignores a check-in at an event with no community', async () => {
    await listener.onAttendeeCheckedIn(checkInEvent({ communityId: null }));
    expect(awarding.evaluateMember).not.toHaveBeenCalled();
  });

  it('notifies the volunteer through the opportunity community', async () => {
    dataSource.query.mockResolvedValue([{ community_id: 'c1' }]);
    await listener.onVolunteerSessionCompleted(volunteerEvent());
    expect(dataSource.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM "volunteer_opportunities" WHERE "id" = $1'),
      ['o1'],
    );
    expect(awarding.evaluateMember).toHaveBeenCalledWith({
      communityId: 'c1',
      userId: 'u1',
      shouldNotify: true,
    });
  });

  it('ignores a no-show volunteer session', async () => {
    await listener.onVolunteerSessionCompleted(
      volunteerEvent({ attended: false }),
    );
    expect(dataSource.query).not.toHaveBeenCalled();
    expect(awarding.evaluateMember).not.toHaveBeenCalled();
  });

  it('ignores a volunteer session on an opportunity with no community', async () => {
    dataSource.query.mockResolvedValue([{ community_id: null }]);
    await listener.onVolunteerSessionCompleted(volunteerEvent());
    expect(awarding.evaluateMember).not.toHaveBeenCalled();
  });

  it('evaluates a joining member silently', async () => {
    await listener.onMemberJoined({ communityId: 'c1', userId: 'u1' });
    expect(awarding.evaluateMember).toHaveBeenCalledWith({
      communityId: 'c1',
      userId: 'u1',
      shouldNotify: false,
    });
  });

  it('swallows an evaluation failure', async () => {
    awarding.evaluateMember.mockRejectedValue(new Error('db down'));
    await expect(
      listener.onReplyCreated(replyEvent() as never),
    ).resolves.toBeUndefined();
  });

  it('swallows a lookup failure on a post', async () => {
    dataSource.query.mockRejectedValue(new Error('db down'));
    await expect(
      listener.onPostCreated(postEvent() as never),
    ).resolves.toBeUndefined();
    expect(awarding.evaluateMember).not.toHaveBeenCalled();
  });

  it('reports a failure under the handler job name', async () => {
    const errorSpy = jest.spyOn(Logger.prototype, 'error');
    const failure = new TypeError('secret detail');
    awarding.evaluateMember.mockRejectedValue(failure);
    await listener.onMemberJoined({ communityId: 'c1', userId: 'u1' });
    expect(errorSpy).toHaveBeenCalledWith(
      'community-badge-on-member-joined failed: TypeError',
    );
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('secret detail');
    expect(Sentry.captureException).toHaveBeenCalledWith(failure, {
      tags: { background_job: 'community-badge-on-member-joined' },
    });
  });

  it('logs only the class name when a post lookup fails', async () => {
    const errorSpy = jest.spyOn(Logger.prototype, 'error');
    const failure = new RangeError('secret detail');
    dataSource.query.mockRejectedValue(failure);
    await listener.onPostCreated(postEvent());
    expect(errorSpy).toHaveBeenCalledWith(
      'community-badge-on-post-created failed: RangeError',
    );
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('secret detail');
    expect(Sentry.captureException).toHaveBeenCalledWith(failure, {
      tags: { background_job: 'community-badge-on-post-created' },
    });
  });
});
