import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
} from '../account/data-export-contributor';
import { staleMentionExcerptIds } from '../mentions/mention-stale-excerpts';
import { exportWithheldPayloadKeysOf } from './kinds/notification-kinds';
import { NotificationDeliveryPreference } from './entities/notification-delivery-preference.entity';
import { NotificationPreference } from './entities/notification-preference.entity';
import { Notification } from './entities/notification.entity';
import { visibleThroughMailboxSeatRules } from './notification-mailbox-block';

/**
 * `notifications` -> `notificationPreferences`: the member's notification
 * settings as stored. One `type: 'category'` row per category they changed
 * (in-app and push switches), then one `type: 'delivery'` row for quiet hours
 * when they have set them. A category with no row is on its defaults.
 */
@ExportContributor({
  covers: [NotificationPreference, NotificationDeliveryPreference],
})
export class NotificationPreferencesExportContributor implements DataExportContribution {
  readonly category = 'notifications';
  readonly archiveKey = 'notificationPreferences';

  constructor(
    @InjectRepository(NotificationPreference)
    private readonly notificationPreferences: Repository<NotificationPreference>,
    @InjectRepository(NotificationDeliveryPreference)
    private readonly deliveryPreferences: Repository<NotificationDeliveryPreference>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const [categoryRows, delivery] = await Promise.all([
      this.notificationPreferences.find({
        where: { userId },
        order: { createdAt: 'ASC' },
      }),
      this.deliveryPreferences.findOne({ where: { userId } }),
    ]);
    return [
      ...categoryRows.map((preference) => ({
        type: 'category' as const,
        category: preference.category,
        inApp: preference.inApp,
        push: preference.push,
        createdAt: preference.createdAt.toISOString(),
        updatedAt: preference.updatedAt.toISOString(),
      })),
      ...(delivery
        ? [
            {
              type: 'delivery' as const,
              isQuietHoursEnabled: delivery.isQuietHoursEnabled,
              quietHoursStartMinute: delivery.quietHoursStartMinute,
              quietHoursEndMinute: delivery.quietHoursEndMinute,
              timeZone: delivery.timeZone,
              createdAt: delivery.createdAt.toISOString(),
              updatedAt: delivery.updatedAt.toISOString(),
            },
          ]
        : []),
    ];
  }
}

/** The payload with its `excerpt` emptied, when it carries one. */
function withBlankExcerpt(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  return payload && 'excerpt' in payload
    ? { ...payload, excerpt: '' }
    : payload;
}

/**
 * Which payload keys the export leaves out for each type now lives on the
 * notification kind (`exportWithheldTextKeys`, `isExportActorKept` and
 * `actorKey` in `src/notifications/kinds/`), read through
 * `exportWithheldPayloadKeysOf`. A new kind that copies someone else's text
 * into its payload names those keys on its own spec.
 */

/**
 * The payload as exported: the stale-excerpt blank applied, then every
 * withheld key removed. Keys are only ever removed, so a masked or anonymous
 * row that was written without an identifier never gains one. A payload with
 * nothing to change travels as stored.
 */
function exportedPayloadOf(
  notification: Notification,
  isExcerptStale: boolean,
): Record<string, unknown> {
  const payload = isExcerptStale
    ? withBlankExcerpt(notification.payload)
    : notification.payload;
  if (!payload) return payload;
  const presentWithheldKeys = exportWithheldPayloadKeysOf(
    notification.type,
  ).filter((key) => key in payload);
  if (!presentWithheldKeys.length) return payload;
  const exportedPayload = { ...payload };
  for (const key of presentWithheldKeys) delete exportedPayload[key];
  return exportedPayload;
}

@ExportContributor({ covers: [Notification] })
export class NotificationsExportContributor implements DataExportContribution {
  readonly category = 'notifications';
  readonly archiveKey = 'notifications';

  constructor(
    @InjectRepository(Notification)
    private readonly notifications: Repository<Notification>,
    private readonly dataSource: DataSource,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    // Task 13g: the raw `payload` goes out verbatim, a mention's excerpt
    // included, so a row naming a business mailbox thread this member is now
    // blocked out of is left out, as the bell and the mentions inbox leave
    // it out (`visibleThroughMailboxSeatRules`). Task 14a: a thread of a
    // business this member has left is left out the same way.
    const rows = await this.notifications.find({
      where: { userId, payload: visibleThroughMailboxSeatRules(userId) },
      order: { createdAt: 'ASC' },
    });
    // ENG-411: a mention's `excerpt` is a copy of someone else's words taken
    // at mention time. Once the source is deleted, deleted for everyone,
    // edited, taken down or in a thread the member can no longer read, the
    // export blanks it exactly as the mentions inbox does, through the same
    // check. Every other type leaves out the keys `exportWithheldPayloadKeysOf`
    // names: other people's words the member was never shown, and the
    // `actorId` of types whose bell never names the actor (unless the kind
    // sets `isExportActorKept`). The rest of the payload travels as stored.
    //
    // PRD-403: the bell also hides a row whose actor is blocked either way
    // (`visibleThroughActorBlocks`). The export leaves that filter off on
    // purpose, because the archive is the member's own record of what they
    // were sent.
    const staleExcerptIds = await staleMentionExcerptIds(rows, this.dataSource);
    return rows.map((notification) => ({
      id: notification.id,
      type: notification.type,
      payload: exportedPayloadOf(
        notification,
        staleExcerptIds.has(notification.id),
      ),
      read: notification.read,
      createdAt: notification.createdAt.toISOString(),
    }));
  }
}
