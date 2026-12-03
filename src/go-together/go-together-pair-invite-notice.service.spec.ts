import { NotificationType } from '../notifications/entities/notification.entity';
import type { EventMatchEntry } from './entities/event-match-entry.entity';
import type { MemberBlocker } from './go-together-eligibility.service';
import {
  GoTogetherPairInviteNoticeService,
  sendPairInviteNoticeOnce,
} from './go-together-pair-invite-notice.service';

const EVENT = { id: 'event-1', slug: 'picnic', title: 'Picnic' };
const NOW = new Date('2026-12-02T12:00:00Z');

function entry(fields: Partial<EventMatchEntry>): EventMatchEntry {
  return {
    eventId: 'event-1',
    status: 'waiting',
    pairStatus: 'none',
    pairPartnerId: null,
    pairInviteNotifiedAt: null,
    ...fields,
  } as EventMatchEntry;
}

function setup(options: { blocker?: MemberBlocker; isConnected?: boolean }) {
  const entries = { update: jest.fn().mockResolvedValue({ affected: 1 }) };
  const notifications = { create: jest.fn().mockResolvedValue({}) };
  const eligibility = {
    memberBlockers: jest
      .fn()
      .mockResolvedValue(
        new Map(options.blocker ? [['friend', options.blocker]] : []),
      ),
  };
  const connections = {
    areConnected: jest.fn().mockResolvedValue(options.isConnected ?? true),
  };
  const blockFilter = {
    isBlockedEitherWay: jest.fn().mockResolvedValue(false),
  };
  const service = new GoTogetherPairInviteNoticeService(
    entries as never,
    eligibility as never,
    connections as never,
    blockFilter as never,
    notifications as never,
  );
  return { service, entries, notifications };
}

const dormantInvite = entry({
  id: 'entry-me',
  userId: 'me',
  pairPartnerId: 'friend',
  pairStatus: 'pending',
});

describe('sendPairInviteNoticeOnce', () => {
  it('sends nothing when the stamp was already claimed', async () => {
    const { entries, notifications } = setup({});
    entries.update.mockResolvedValue({ affected: 0 });
    const isSent = await sendPairInviteNoticeOnce(
      entries as never,
      notifications as never,
      EVENT,
      'me',
      'friend',
      NOW,
    );
    expect(isSent).toBe(false);
    expect(notifications.create).not.toHaveBeenCalled();
  });

  it('sends a fresh invite with no woken flag', async () => {
    const { entries, notifications } = setup({});
    await sendPairInviteNoticeOnce(
      entries as never,
      notifications as never,
      EVENT,
      'me',
      'friend',
      NOW,
    );
    const [, , payload] = notifications.create.mock.calls[0] as [
      string,
      NotificationType,
      Record<string, unknown>,
    ];
    expect(payload).not.toHaveProperty('isWokenInvite');
    expect(payload).not.toHaveProperty('invitedAt');
  });
});

describe('GoTogetherPairInviteNoticeService.wakeDormant', () => {
  it('notifies the friend once their dormant invite goes live', async () => {
    const { service, notifications } = setup({});
    const sentCount = await service.wakeDormant(
      EVENT,
      [dormantInvite],
      new Set(),
      NOW,
    );
    expect(sentCount).toBe(1);
    expect(notifications.create).toHaveBeenCalledWith(
      'friend',
      NotificationType.GoTogetherPairInvite,
      expect.objectContaining({ eventId: 'event-1', actorId: 'me' }),
      'me',
    );
  });

  // ENG-750: a woken invite tells the friend it was sent earlier, and when.
  it('marks a woken invite with the time the friend was asked', async () => {
    const { service, notifications } = setup({});
    const askedAt = new Date('2026-11-28T09:30:00Z');
    await service.wakeDormant(
      EVENT,
      [{ ...dormantInvite, updatedAt: askedAt }],
      new Set(),
      NOW,
    );
    expect(notifications.create).toHaveBeenCalledWith(
      'friend',
      NotificationType.GoTogetherPairInvite,
      expect.objectContaining({
        actorId: 'me',
        isWokenInvite: true,
        invitedAt: askedAt.toISOString(),
      }),
      'me',
    );
  });

  it('keeps the invite dormant while the friend still cannot answer', async () => {
    const { service, notifications } = setup({ blocker: 'notGoing' });
    await service.wakeDormant(EVENT, [dormantInvite], new Set(), NOW);
    expect(notifications.create).not.toHaveBeenCalled();
  });

  it('sends nothing once the two are no longer connected', async () => {
    const { service, notifications } = setup({ isConnected: false });
    await service.wakeDormant(EVENT, [dormantInvite], new Set(), NOW);
    expect(notifications.create).not.toHaveBeenCalled();
  });

  it('skips an invite that already sent its notification', async () => {
    const { service, entries } = setup({});
    await service.wakeDormant(
      EVENT,
      [{ ...dormantInvite, pairInviteNotifiedAt: NOW }],
      new Set(),
      NOW,
    );
    expect(entries.update).not.toHaveBeenCalled();
  });
});
