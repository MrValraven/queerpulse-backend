import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { reportBackgroundError } from '../common/report-background-error';
import {
  EVENT_CANCELLED,
  EVENT_DELETING,
  type EventCancelledEvent,
  type EventDeletingEvent,
} from '../events/event.events';
import {
  QUIZSHOW_OWNER_ERASING,
  type QuizshowOwnerErasingEvent,
} from './quizshow-owner-erasure.events';
import { QuizshowRuntimeService } from './quizshow-runtime.service';

/**
 * A cancelled or deleted event ends its open Pulse Live sessions as abandoned.
 * A failure here goes to `reportBackgroundError` with the error class only in
 * the log line and is swallowed, so the cancel or the delete never fails
 * because of Pulse Live. An owner whose account is being erased has the open
 * sessions of their games ended the same way, before the games cascade away
 * with the account.
 */
@Injectable()
export class QuizshowEventLifecycleListener {
  private readonly logger = new Logger(QuizshowEventLifecycleListener.name);

  constructor(private readonly runtime: QuizshowRuntimeService) {}

  @OnEvent(EVENT_CANCELLED)
  async handleEventCancelled(payload: EventCancelledEvent): Promise<void> {
    await this.abandonSessions(
      payload.eventIds,
      'quizshow-event-cancelled-abandon',
    );
  }

  @OnEvent(EVENT_DELETING)
  async handleEventDeleting(payload: EventDeletingEvent): Promise<void> {
    await this.abandonSessions(
      [payload.eventId],
      'quizshow-event-deleting-abandon',
    );
  }

  @OnEvent(QUIZSHOW_OWNER_ERASING)
  async handleOwnerErasing(payload: QuizshowOwnerErasingEvent): Promise<void> {
    try {
      await this.runtime.abandonSessionsOfOwner(payload.userId, Date.now());
    } catch (error: unknown) {
      reportBackgroundError(
        this.logger,
        'quizshow-owner-erasing-abandon',
        error,
        { logErrorClassOnly: true },
      );
    }
  }

  private async abandonSessions(
    eventIds: string[],
    job: string,
  ): Promise<void> {
    try {
      await this.runtime.abandonSessionsOfEvents(eventIds, Date.now());
    } catch (error: unknown) {
      reportBackgroundError(this.logger, job, error, {
        logErrorClassOnly: true,
      });
    }
  }
}
