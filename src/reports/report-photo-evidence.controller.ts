import {
  Controller,
  Get,
  Logger,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Res,
  UseGuards,
  VERSION_NEUTRAL,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Response } from 'express';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import {
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOperation,
  ApiResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import {
  CurrentUser,
  CurrentUserData,
} from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { ActiveMemberGuard } from '../auth/guards/active-member.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { UserRole } from '../users/entities/user.entity';
import { parseStorageKey } from '../storage/storage-key';
import { UPLOAD_KIND_SPECS } from '../storage/upload-kinds';
import { StorageService } from '../storage/storage.service';
import { Report, ReportSubjectType } from './entities/report.entity';
import { photoSnapshotFrom } from './report-evidence';
import { reportAboutActorRefusal } from '../moderation/report-about-actor';
import {
  assertReportedFileBytesServable,
  reportedImageHeaders,
} from './report-message-attachment.controller';

/**
 * The bytes of ONE reported gathering photo, for the moderator reviewing that
 * report and nobody else.
 *
 * ## Why this route exists rather than `GET /files/<key>`
 *
 * `gathering-photo` is a session-gated upload kind, and `FilesController` serves
 * a session-gated kind only to the member whose id is embedded in the key. That
 * is correct and must stay: it is what stops any logged-in member walking
 * `gathering-photos/<anyUserId>/<uuid>.jpg` and pulling identifiable photos of
 * people at events they never attended. It also means a moderator asking that
 * route for a reported photo gets a 404, so an `event_photo` report's evidence
 * would name a picture nobody reviewing it can see.
 *
 * Widening `/files` for staff would hand every moderator every gathering photo
 * on the platform. This route is the narrow version of the same grant: it takes
 * a REPORT id, never a storage key, and resolves the key from that report's own
 * `photo-snapshot` evidence. A moderator can therefore see exactly the photos
 * that have been reported to them, one report at a time, and nothing else. A
 * report's evidence never widens who can see a photograph.
 *
 * ## Shape
 *
 * Members-only images (2026-12-02): the bytes are streamed through this
 * service under `reportedImageHeaders`, the headers the reported message
 * image route sends: the content type forced from the key's extension, the
 * file named `photo.<ext>`, `private, no-store` and `nosniff`. A 302 to a
 * presigned GET put the bucket key, uploader id included, in the redirect's
 * `Location`, and that bucket URL opened for anyone it was pasted to. HEAD
 * is answered from `HeadObject` without opening the body. It works as a
 * plain `<img src>` because the session is an httpOnly cookie, which
 * browsers attach to image requests. `VERSION_NEUTRAL` for the same reason
 * `FilesController` is: an `<img src>` is built by hand from the API origin
 * and never passes through the `/v1`-injecting API client.
 *
 * Deliberately NOT `@LockdownExempt()`. `PlatformLockdownGuard` already lets an
 * admin through unconditionally and a moderator through when
 * `lockdownAllowsModerators` is set, which is the same access the rest of the
 * moderation console has during a lockdown. An exemption here would be a wider
 * grant than the queue this image is rendered inside.
 */
@ApiTags('Admin — Moderation')
@ApiCookieAuth()
@Controller({ path: 'mod/report-photo-evidence', version: VERSION_NEUTRAL })
@UseGuards(ActiveMemberGuard, RolesGuard)
@Roles(UserRole.Moderator, UserRole.Admin)
export class ReportPhotoEvidenceController {
  constructor(
    @InjectRepository(Report) private readonly reports: Repository<Report>,
    private readonly storage: StorageService,
  ) {}

  private readonly logger = new Logger(ReportPhotoEvidenceController.name);

  @Get(':reportId')
  @ApiOperation({
    summary:
      "Stream one event_photo report's snapshotted photo to the reviewing moderator",
  })
  @ApiResponse({
    status: 200,
    description: 'The photo bytes, inline, named `photo.<ext>`.',
  })
  @ApiUnauthorizedResponse({ description: 'Authentication is required.' })
  @ApiForbiddenResponse({
    description:
      'Requires a moderator or admin role. SEC-31: `code: "REPORT_ABOUT_ACTOR"` when the caller uploaded the reported photo.',
  })
  @ApiNotFoundResponse({
    description:
      'No such report, not a gathering-photo report, no snapshot on it, or the photo has since been deleted. `code: "REPORT_EVIDENCE_BYTES_REFUSED"` when the bytes fail the magic-byte check.',
  })
  async serve(
    @Param('reportId', new ParseUUIDPipe()) reportId: string,
    @CurrentUser() user: CurrentUserData,
    @Res() response: Response,
  ): Promise<void> {
    const report = await this.reports.findOne({
      where: { id: reportId },
      select: { id: true, subjectType: true, evidence: true },
    });
    // Every refusal below is the SAME 404, so the route never distinguishes
    // "no such report" from "that report is about something else" from "the
    // photo is gone". The frontend does not need them told apart: all four end
    // in the drawer saying the image is not available, and the report stays
    // actionable on the facts the snapshot carries.
    if (!report || report.subjectType !== ReportSubjectType.EventPhoto) {
      throw new NotFoundException();
    }

    const snapshot = photoSnapshotFrom(report.evidence);
    if (!snapshot) {
      throw new NotFoundException();
    }

    // SEC-31: the staff member who uploaded the reported photo is its subject
    // (the same author `ModerationService.isReportAboutActor` resolves for an
    // `event_photo`), so they get the queue's coded refusal and the image
    // stays with colleagues. Read off the filing-time snapshot, which records
    // the uploader the report was about.
    if (snapshot.uploaderId !== null && snapshot.uploaderId === user.userId) {
      throw reportAboutActorRefusal();
    }

    // The key came out of a `jsonb` column, so it is re-validated rather than
    // trusted: it must parse as a storage key at all (the anchored pattern in
    // `storage-key.ts` is the path-traversal boundary) and it must be a
    // GATHERING PHOTO. Without the second half, a future writer putting some
    // other kind's key into a `photo-snapshot` would turn a moderation route
    // into a general-purpose object reader.
    const kindSpec = parseStorageKey(snapshot.storageKey);
    if (kindSpec !== UPLOAD_KIND_SPECS['gathering-photo']) {
      throw new NotFoundException();
    }

    // Is the object still there? The uploader can remove the photo, and
    // `EventPhotosService.remove` deletes the stored object along with the row,
    // so a report can outlive its image. Asked BEFORE any header is set,
    // because a stream of a deleted key is a broken image in the drawer and a
    // moderator cannot tell that apart from an outage. One `HeadObject`, on a
    // route a human hits once per report.
    let contentLength: number | null;
    try {
      ({ contentLength } = await this.storage.headObject(snapshot.storageKey));
    } catch {
      throw new NotFoundException();
    }

    // The same magic-byte check the upload path and `/files` run: a file
    // whose bytes do not match its image type, or a JPEG still carrying a
    // GPS block, gets the coded 404 the moderator is told about.
    await assertReportedFileBytesServable(this.storage, snapshot.storageKey);

    // `private, no-store`: this response is specific to who is asking, and
    // Railway's edge cache once served authenticated responses to the wrong
    // users.
    const headers = reportedImageHeaders(snapshot.storageKey);

    if (response.req.method === 'HEAD') {
      this.setHeaders(response, headers);
      if (contentLength !== null) {
        response.setHeader('Content-Length', String(contentLength));
      }
      response.status(200).end();
      return;
    }

    let body: Readable;
    try {
      body = await this.storage.openObjectStream(snapshot.storageKey);
    } catch {
      throw new NotFoundException();
    }
    this.setHeaders(response, headers);
    response.status(200);
    try {
      await pipeline(body, response);
    } catch (error) {
      const isClientAbort =
        (error as { code?: unknown } | null)?.code ===
        'ERR_STREAM_PREMATURE_CLOSE';
      if (!isClientAbort) {
        this.logger.warn(
          `Reported photo stream failed for report ${report.id}: ${String(error)}`,
        );
      }
    }
  }

  private setHeaders(
    response: Response,
    headers: Readonly<Record<string, string>>,
  ): void {
    for (const [headerName, headerValue] of Object.entries(headers)) {
      response.setHeader(headerName, headerValue);
    }
  }
}
