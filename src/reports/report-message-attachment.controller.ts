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
import {
  isDocumentAttachment,
  Message,
} from '../messaging/entities/message.entity';
import { ModAuditLog } from '../moderation/entities/mod-audit-log.entity';
import {
  isMessageAttachmentStorageKey,
  primaryMessageAttachmentStorageKey,
} from '../messaging/message-evidence-hold';
import {
  buildDocumentDownloadHeaders,
  storageKeyFileName,
} from '../storage/document-download-headers';
import { contentTypeForStorageKey } from '../storage/served-object';
import { parseStorageKey } from '../storage/storage-key';
import { StorageService } from '../storage/storage.service';
import { UPLOAD_KIND_SPECS } from '../storage/upload-kinds';
import { UserRole } from '../users/entities/user.entity';
import { Report, ReportSubjectType } from './entities/report.entity';
import { messageSnapshotFrom } from './report-evidence';
import { reportAboutActorRefusal } from '../moderation/report-about-actor';

// `reports.subject_id` is a client-supplied `varchar`; `messages.id` is `uuid`.
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The audit action one staff view of a reported message's file writes. The
 * frontend labels it through `admin:moderation.action.*` in
 * `queerpulse/src/features/admin/moderationActionLabels.ts`; an unmapped code
 * renders as the raw string, so the two must be added together.
 */
export const REPORT_MESSAGE_ATTACHMENT_VIEWED_AUDIT_ACTION =
  'report_message_attachment_viewed';

/**
 * The reason code on the 404 a staff evidence route answers when the stored
 * file's bytes fail the magic-byte check every upload and `/files` read
 * runs (`StorageService.validateImageMagicBytes`): they do not match the
 * type the key declares, or a JPEG still carries a GPS location block. The
 * admin console maps it to its own copy line.
 */
export const REPORT_EVIDENCE_BYTES_REFUSED_CODE =
  'REPORT_EVIDENCE_BYTES_REFUSED';

/** The refusal body for {@link REPORT_EVIDENCE_BYTES_REFUSED_CODE}, shaped
 *  like `reportAboutActorRefusal`. */
export function reportEvidenceBytesRefusal(): NotFoundException {
  return new NotFoundException({
    statusCode: 404,
    error: 'Not Found',
    code: REPORT_EVIDENCE_BYTES_REFUSED_CODE,
    message:
      'The reported file is withheld because its contents do not match its file type or it still carries location data.',
  });
}

/**
 * Runs the magic-byte check `FilesController` runs before it serves a key
 * (`assertServableBytes`), for one staff evidence route. A definite
 * `mismatch` is refused with {@link reportEvidenceBytesRefusal}. An
 * `indeterminate` verdict (a transient read error) serves, as `/files`
 * does: the content type is forced from the key's extension either way.
 */
export async function assertReportedFileBytesServable(
  storage: Pick<StorageService, 'validateImageMagicBytes'>,
  storageKey: string,
): Promise<void> {
  const verdict = await storage.validateImageMagicBytes(storageKey);
  if (verdict === 'mismatch') {
    throw reportEvidenceBytesRefusal();
  }
}

/**
 * Members-only images (2026-12-02): the headers a streamed reported image
 * carries, the ones `FilesController.streamImage` sends for a message image.
 * The content type is forced from the key's server-minted extension, the
 * file is named `photo.<ext>` so not even the object's uuid leaves the
 * server, and the answer stays out of every cache.
 */
export function reportedImageHeaders(
  storageKey: string,
): Readonly<Record<string, string>> {
  const keyFileName = storageKeyFileName(storageKey);
  const extensionStart = keyFileName.lastIndexOf('.');
  const extension =
    extensionStart === -1 ? '' : keyFileName.slice(extensionStart);
  return {
    'Content-Type':
      contentTypeForStorageKey(storageKey) ?? 'application/octet-stream',
    'Content-Disposition': `inline; filename="photo${extension}"`,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  };
}

/**
 * PRD-361: the bytes of ONE reported message's attachment, for the moderator
 * reviewing that report and nobody else.
 *
 * Modelled on `ReportPhotoEvidenceController`, for the same reason. A
 * `message-image`/`message-document` key is served by `GET /files/<key>` only to
 * participants of a conversation holding an UN-deleted message that references
 * it, so a moderator reviewing an unsent image gets a 404 there, which is
 * exactly the case this evidence exists for. Widening `/files` for staff would
 * hand every moderator every private attachment on the platform. This route
 * takes a REPORT id, never a key, and resolves the key from that report's own
 * message row (tombstones included, since a deleted message keeps its bytes
 * under the evidence hold), falling back to the key in its `message-snapshot`.
 *
 * Members-only images (2026-12-02): the bytes are streamed through this
 * service. A 302 to a presigned GET put the bucket key, uploader id
 * included, in the redirect's `Location`, and that bucket URL opened for
 * anyone it was pasted to. An image goes out under `reportedImageHeaders`,
 * a document under the sandboxed download headers
 * (`buildDocumentDownloadHeaders`), both `private, no-store` and `nosniff`.
 * It works as a plain `<img src>` or a download link (the session is the
 * httpOnly cookie), `VERSION_NEUTRAL` because that address is built by hand
 * from the API origin, and every refusal is the same 404 so the route never
 * distinguishes "no such report" from "no attachment" from "the bytes are
 * gone". The one coded 404 is a file whose bytes fail the magic-byte check
 * (`REPORT_EVIDENCE_BYTES_REFUSED`), which the reviewing moderator is told.
 */
@ApiTags('Admin — Moderation')
@ApiCookieAuth()
@Controller({ path: 'mod/report-message-attachment', version: VERSION_NEUTRAL })
@UseGuards(ActiveMemberGuard, RolesGuard)
@Roles(UserRole.Moderator, UserRole.Admin)
export class ReportMessageAttachmentController {
  constructor(
    @InjectRepository(Report) private readonly reports: Repository<Report>,
    @InjectRepository(Message) private readonly messages: Repository<Message>,
    // Written directly rather than through `ModAuditService`: `ModerationModule`
    // imports `ReportsModule`, so injecting that service here would close a
    // module cycle. `MessagesService`'s staff-delete row (ENG-245) is written
    // the same way, against the same table and the same columns.
    @InjectRepository(ModAuditLog)
    private readonly auditLogs: Repository<ModAuditLog>,
    private readonly storage: StorageService,
  ) {}

  private readonly logger = new Logger(ReportMessageAttachmentController.name);

  @Get(':reportId')
  @ApiOperation({
    summary:
      "Stream one message report's attachment to the reviewing moderator (writes an audit row)",
  })
  @ApiResponse({
    status: 200,
    description:
      'The file bytes: an image inline, a document as a sandboxed download.',
  })
  @ApiUnauthorizedResponse({ description: 'Authentication is required.' })
  @ApiForbiddenResponse({
    description:
      'Requires a moderator or admin role. SEC-31: `code: "REPORT_ABOUT_ACTOR"` when the caller sent the reported message.',
  })
  @ApiNotFoundResponse({
    description:
      'No such report, not a message report, no platform-stored attachment, or the bytes have been purged. `code: "REPORT_EVIDENCE_BYTES_REFUSED"` when the bytes fail the magic-byte check.',
  })
  async serve(
    @Param('reportId', new ParseUUIDPipe()) reportId: string,
    @CurrentUser() user: CurrentUserData,
    @Res() response: Response,
  ): Promise<void> {
    const report = await this.reports.findOne({
      where: { id: reportId },
      select: { id: true, subjectType: true, subjectId: true, evidence: true },
    });
    if (!report || report.subjectType !== ReportSubjectType.Message) {
      throw new NotFoundException();
    }

    const message = UUID_RE.test(report.subjectId)
      ? await this.messages.findOne({
          where: { id: report.subjectId },
          withDeleted: true,
          select: { id: true, attachment: true, senderId: true },
        })
      : null;
    // SEC-31: the staff member who sent the reported message is its subject
    // (the same author `ModerationService.isReportAboutActor` resolves for a
    // `message`), so they get the queue's coded refusal and the file stays
    // with colleagues. The live row names the sender; the filing-time
    // snapshot answers when the row is gone.
    const senderId =
      message?.senderId ?? messageSnapshotFrom(report.evidence)?.senderId;
    if (senderId && senderId === user.userId) {
      throw reportAboutActorRefusal();
    }
    const storageKey =
      primaryMessageAttachmentStorageKey(message?.attachment) ??
      messageSnapshotFrom(report.evidence)?.attachment?.storageKey ??
      null;
    // Re-validated even from our own row: the key must parse as a MESSAGE
    // attachment key (the anchored pattern in `storage-key.ts` is the
    // path-traversal boundary), so this route can never become a general
    // object reader.
    if (!storageKey || !isMessageAttachmentStorageKey(storageKey)) {
      throw new NotFoundException();
    }

    // The sweep purges the bytes once the hold ends and no open report names
    // the message, so ask BEFORE streaming a missing key.
    let contentLength: number | null;
    try {
      ({ contentLength } = await this.storage.headObject(storageKey));
    } catch {
      throw new NotFoundException();
    }

    // The same magic-byte check the upload path and `/files` run, before
    // the audit row so a refusal logs no view.
    await assertReportedFileBytesServable(this.storage, storageKey);

    // PRD-360's rule applied to the sharper case. The conversation-context
    // route records one row per opening because reading a private conversation
    // is a staff act worth a trail; opening an image somebody sent and then
    // unsent is at least as sensitive a look at private content, and this route
    // recorded nothing at all. Written only once the bytes are known to exist,
    // so a refusal logs no view, and before the bytes go out, so the record
    // cannot be lost to a response that never reaches the client.
    await this.auditLogs.save(
      this.auditLogs.create({
        reportId: report.id,
        actorId: user.userId,
        action: REPORT_MESSAGE_ATTACHMENT_VIEWED_AUDIT_ACTION,
        note: `Opened the file attached to reported message ${report.subjectId}`,
      }),
    );

    const isDocument =
      parseStorageKey(storageKey) === UPLOAD_KIND_SPECS['message-document'];
    const liveAttachment = message?.attachment;
    const headers = isDocument
      ? buildDocumentDownloadHeaders({
          storageKey,
          originalFileName:
            liveAttachment && isDocumentAttachment(liveAttachment)
              ? liveAttachment.fileName
              : (messageSnapshotFrom(report.evidence)?.attachment?.fileName ??
                null),
        })
      : reportedImageHeaders(storageKey);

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
      body = await this.storage.openObjectStream(storageKey);
    } catch {
      throw new NotFoundException();
    }
    // Set last so a document's headers replace the global helmet CSP and
    // CORP for this response only.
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
          `Reported attachment stream failed for report ${report.id}: ${String(error)}`,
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
