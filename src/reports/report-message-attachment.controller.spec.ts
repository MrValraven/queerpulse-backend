import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { EventEmitter } from 'events';
import type { Response } from 'express';
import { PassThrough, Readable } from 'stream';
import { Message } from '../messaging/entities/message.entity';
import { ModAuditLog } from '../moderation/entities/mod-audit-log.entity';
import { REPORT_ABOUT_ACTOR_CODE } from '../moderation/report-about-actor';
import { StorageService } from '../storage/storage.service';
import { Report, ReportSubjectType } from './entities/report.entity';
import {
  REPORT_EVIDENCE_BYTES_REFUSED_CODE,
  ReportMessageAttachmentController,
} from './report-message-attachment.controller';

/**
 * SEC-31: the staff member who sent a reported message is that report's
 * subject, so the file attached to it is refused to them and served to a
 * colleague as before.
 *
 * Members-only images (2026-12-02): the file is streamed, with no redirect
 * to a presigned bucket URL and no header naming the uploader.
 */

const REPORT_ID = '3d2f8a10-9c4b-4d6e-8f01-2a3b4c5d6e7f';
const MESSAGE_ID = '7f1c0e2a-3b4d-4e5f-8a9b-0c1d2e3f4a5b';
const SENDER_ID = '11111111-2222-4333-8444-555555555555';
const ATTACHMENT_KEY = `message-images/${SENDER_ID}/66666666-7777-4888-8999-aaaaaaaaaaaa.jpg`;
const DOCUMENT_KEY = `message-documents/${SENDER_ID}/66666666-7777-4888-8999-bbbbbbbbbbbb.pdf`;

interface Viewer {
  userId: string;
  email: string;
  status: string;
  role: string;
}

const COLLEAGUE: Viewer = {
  userId: '99999999-8888-4777-8666-555555555555',
  email: 'mod@example.com',
  status: 'active',
  role: 'moderator',
};

function streamingResponse(method = 'GET') {
  const sink = new PassThrough();
  const chunks: Buffer[] = [];
  sink.on('data', (chunk: Buffer) => chunks.push(chunk));
  const headers: Record<string, string> = {};
  // `pipeline` detaches listeners from `response.req`, so the stand-in
  // request is an emitter.
  const response = Object.assign(sink, {
    req: Object.assign(new EventEmitter(), { method }),
    setHeader: jest.fn((name: string, value: string) => {
      headers[name] = value;
    }),
    status: jest.fn(),
    redirect: jest.fn(),
  });
  response.status.mockReturnValue(response);
  // A HEAD answer ends without a body; a GET's end comes from `pipeline`.
  if (method === 'HEAD') {
    Object.assign(response, { end: jest.fn() });
  }
  return { response, headers, body: () => Buffer.concat(chunks) };
}

describe('ReportMessageAttachmentController: reports about the viewer (SEC-31)', () => {
  let controller: ReportMessageAttachmentController;
  let reports: { findOne: jest.Mock };
  let messages: { findOne: jest.Mock };
  let auditLogs: { create: jest.Mock; save: jest.Mock };
  let storage: {
    headObject: jest.Mock;
    validateImageMagicBytes: jest.Mock;
    openObjectStream: jest.Mock;
    createPresignedDownload: jest.Mock;
  };
  let streamed: ReturnType<typeof streamingResponse>;

  beforeEach(async () => {
    reports = {
      findOne: jest.fn().mockResolvedValue({
        id: REPORT_ID,
        subjectType: ReportSubjectType.Message,
        subjectId: MESSAGE_ID,
        evidence: null,
      }),
    };
    messages = {
      findOne: jest.fn().mockResolvedValue({
        id: MESSAGE_ID,
        senderId: SENDER_ID,
        attachment: { kind: 'image', url: ATTACHMENT_KEY },
      }),
    };
    auditLogs = {
      create: jest.fn((values: object) => values),
      save: jest.fn((row: object) => Promise.resolve(row)),
    };
    storage = {
      headObject: jest
        .fn()
        .mockResolvedValue({ contentType: 'image/jpeg', contentLength: 1024 }),
      validateImageMagicBytes: jest.fn().mockResolvedValue('valid'),
      openObjectStream: jest
        .fn()
        .mockImplementation(() =>
          Promise.resolve(Readable.from([Buffer.from('reported-bytes')])),
        ),
      createPresignedDownload: jest
        .fn()
        .mockResolvedValue('https://bucket.example/signed'),
    };
    streamed = streamingResponse();

    const module: TestingModule = await Test.createTestingModule({
      controllers: [ReportMessageAttachmentController],
      providers: [
        { provide: getRepositoryToken(Report), useValue: reports },
        { provide: getRepositoryToken(Message), useValue: messages },
        { provide: getRepositoryToken(ModAuditLog), useValue: auditLogs },
        { provide: StorageService, useValue: storage },
      ],
    }).compile();
    controller = module.get(ReportMessageAttachmentController);
  });

  function serve(
    viewer: Viewer,
    target: ReturnType<typeof streamingResponse> = streamed,
  ): Promise<void> {
    return controller.serve(
      REPORT_ID,
      viewer,
      target.response as unknown as Response,
    );
  }

  it('refuses the sender with the coded report-about-you refusal and logs no view', async () => {
    const outcome = await serve({ ...COLLEAGUE, userId: SENDER_ID }).then(
      () => null,
      (error: unknown) => error,
    );

    expect(outcome).toBeInstanceOf(ForbiddenException);
    if (outcome instanceof ForbiddenException) {
      expect(outcome.getResponse()).toMatchObject({
        code: REPORT_ABOUT_ACTOR_CODE,
      });
    }
    expect(auditLogs.save).not.toHaveBeenCalled();
    expect(storage.createPresignedDownload).not.toHaveBeenCalled();
  });

  it('refuses the sender named by the snapshot once the message row is gone', async () => {
    messages.findOne.mockResolvedValue(null);
    reports.findOne.mockResolvedValue({
      id: REPORT_ID,
      subjectType: ReportSubjectType.Message,
      subjectId: MESSAGE_ID,
      evidence: [
        {
          type: 'message-snapshot',
          messageId: MESSAGE_ID,
          body: '',
          senderId: SENDER_ID,
          createdAt: '2026-11-20T10:00:00.000Z',
          editedAt: null,
          deletedAtTimeOfReport: true,
          attachment: {
            storageKey: ATTACHMENT_KEY,
            fileName: null,
            mimeType: 'image/jpeg',
            sizeBytes: 1024,
            provider: null,
            caption: null,
          },
        },
      ],
    });

    await expect(serve({ ...COLLEAGUE, userId: SENDER_ID })).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('streams the file to a colleague and records the view, with no redirect', async () => {
    await serve(COLLEAGUE);

    expect(auditLogs.save).toHaveBeenCalledTimes(1);
    expect(streamed.body().toString()).toBe('reported-bytes');
    expect(streamed.response.redirect).not.toHaveBeenCalled();
    expect(storage.createPresignedDownload).not.toHaveBeenCalled();
  });

  it('streams an image inline as photo.<ext>, private and nosniff, with no header naming the uploader', async () => {
    await serve(COLLEAGUE);

    expect(streamed.headers['Content-Type']).toBe('image/jpeg');
    expect(streamed.headers['Content-Disposition']).toBe(
      'inline; filename="photo.jpg"',
    );
    expect(streamed.headers['Cache-Control']).toBe('private, no-store');
    expect(streamed.headers['X-Content-Type-Options']).toBe('nosniff');
    expect(JSON.stringify(streamed.headers)).not.toContain(SENDER_ID);
  });

  it('streams a document under the sandboxed download headers, named from the message', async () => {
    messages.findOne.mockResolvedValue({
      id: MESSAGE_ID,
      senderId: SENDER_ID,
      attachment: {
        url: DOCUMENT_KEY,
        fileName: 'lease.pdf',
        byteSize: 1024,
        contentType: 'application/pdf',
        provider: 'upload',
      },
    });

    await serve(COLLEAGUE);

    expect(streamed.headers['Content-Disposition']).toMatch(/^attachment;/);
    expect(streamed.headers['Content-Disposition']).toContain('lease.pdf');
    expect(streamed.headers['Content-Security-Policy']).toBe(
      "sandbox; default-src 'none'",
    );
    expect(streamed.headers['Cache-Control']).toBe('private, no-store');
    expect(streamed.headers['X-Content-Type-Options']).toBe('nosniff');
    expect(JSON.stringify(streamed.headers)).not.toContain(SENDER_ID);
  });

  it('answers HEAD from the object metadata without opening the body', async () => {
    const head = streamingResponse('HEAD');

    await serve(COLLEAGUE, head);

    expect(storage.openObjectStream).not.toHaveBeenCalled();
    expect(head.headers['Content-Length']).toBe('1024');
    expect(
      (head.response as unknown as { end: jest.Mock }).end,
    ).toHaveBeenCalled();
  });

  it('refuses with 404 and logs no view once the bytes are purged', async () => {
    storage.headObject.mockRejectedValue(new Error('NotFound'));

    await expect(serve(COLLEAGUE)).rejects.toThrow(NotFoundException);
    expect(auditLogs.save).not.toHaveBeenCalled();
    expect(storage.openObjectStream).not.toHaveBeenCalled();
  });

  it('refuses with the coded 404 and logs no view when the bytes fail the magic-byte check', async () => {
    storage.validateImageMagicBytes.mockResolvedValue('mismatch');

    const outcome = await serve(COLLEAGUE).then(
      () => null,
      (error: unknown) => error,
    );

    expect(outcome).toBeInstanceOf(NotFoundException);
    if (outcome instanceof NotFoundException) {
      expect(outcome.getResponse()).toMatchObject({
        statusCode: 404,
        code: REPORT_EVIDENCE_BYTES_REFUSED_CODE,
      });
    }
    expect(REPORT_EVIDENCE_BYTES_REFUSED_CODE).toBe(
      'REPORT_EVIDENCE_BYTES_REFUSED',
    );
    expect(storage.validateImageMagicBytes).toHaveBeenCalledWith(
      ATTACHMENT_KEY,
    );
    expect(auditLogs.save).not.toHaveBeenCalled();
    expect(storage.openObjectStream).not.toHaveBeenCalled();
  });

  it('serves the file when the magic-byte check cannot run', async () => {
    storage.validateImageMagicBytes.mockResolvedValue('indeterminate');

    await serve(COLLEAGUE);

    expect(auditLogs.save).toHaveBeenCalledTimes(1);
    expect(storage.openObjectStream).toHaveBeenCalledWith(ATTACHMENT_KEY);
  });
});
