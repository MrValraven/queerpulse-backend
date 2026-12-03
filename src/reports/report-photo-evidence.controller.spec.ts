import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { EventEmitter } from 'events';
import type { Response } from 'express';
import { PassThrough, Readable } from 'stream';
import { StorageService } from '../storage/storage.service';
import { Report, ReportSubjectType } from './entities/report.entity';
import { ReportPhotoEvidenceController } from './report-photo-evidence.controller';
import { REPORT_EVIDENCE_BYTES_REFUSED_CODE } from './report-message-attachment.controller';
import { REPORT_ABOUT_ACTOR_CODE } from '../moderation/report-about-actor';

const REPORT_ID = '3d2f8a10-9c4b-4d6e-8f01-2a3b4c5d6e7f';
const UPLOADER_ID = '11111111-2222-4333-8444-555555555555';
const MODERATOR = {
  userId: '99999999-8888-4777-8666-555555555555',
  email: 'mod@example.com',
  status: 'active',
  role: 'moderator',
};
const PHOTO_KEY =
  'gathering-photos/11111111-2222-4333-8444-555555555555/66666666-7777-4888-8999-aaaaaaaaaaaa.jpg';

function photoSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    type: 'photo-snapshot',
    photoId: '7f1c0e2a-3b4d-4e5f-8a9b-0c1d2e3f4a5b',
    eventId: 'b2c3d4e5-6f70-4812-9a3b-4c5d6e7f8091',
    storageKey: PHOTO_KEY,
    caption: null,
    uploaderId: '11111111-2222-4333-8444-555555555555',
    uploadedAt: '2026-08-20T21:30:00.000Z',
    snapshotAt: '2026-08-20T22:00:00.000Z',
    ...overrides,
  };
}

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

describe('ReportPhotoEvidenceController', () => {
  let controller: ReportPhotoEvidenceController;
  let reports: { findOne: jest.Mock };
  let storage: {
    headObject: jest.Mock;
    validateImageMagicBytes: jest.Mock;
    openObjectStream: jest.Mock;
    createPresignedDownload: jest.Mock;
  };
  let streamed: ReturnType<typeof streamingResponse>;

  beforeEach(async () => {
    reports = { findOne: jest.fn().mockResolvedValue(null) };
    storage = {
      headObject: jest
        .fn()
        .mockResolvedValue({ contentType: 'image/jpeg', contentLength: 1024 }),
      validateImageMagicBytes: jest.fn().mockResolvedValue('valid'),
      openObjectStream: jest
        .fn()
        .mockImplementation(() =>
          Promise.resolve(Readable.from([Buffer.from('reported-photo')])),
        ),
      createPresignedDownload: jest
        .fn()
        .mockResolvedValue('https://bucket.example/signed'),
    };
    streamed = streamingResponse();

    const module: TestingModule = await Test.createTestingModule({
      controllers: [ReportPhotoEvidenceController],
      providers: [
        { provide: getRepositoryToken(Report), useValue: reports },
        { provide: StorageService, useValue: storage },
      ],
    }).compile();
    controller = module.get(ReportPhotoEvidenceController);
  });

  const serve = (
    viewer: typeof MODERATOR = MODERATOR,
    target: ReturnType<typeof streamingResponse> = streamed,
  ) =>
    controller.serve(REPORT_ID, viewer, target.response as unknown as Response);

  it('streams the reported photo to a moderator with no redirect to the bucket', async () => {
    reports.findOne.mockResolvedValue({
      id: REPORT_ID,
      subjectType: ReportSubjectType.EventPhoto,
      evidence: [
        { type: 'url', value: 'https://example.test' },
        photoSnapshot(),
      ],
    });

    await serve();

    expect(storage.openObjectStream).toHaveBeenCalledWith(PHOTO_KEY);
    expect(storage.createPresignedDownload).not.toHaveBeenCalled();
    expect(streamed.response.redirect).not.toHaveBeenCalled();
    expect(streamed.response.status).toHaveBeenCalledWith(200);
    expect(streamed.body().toString()).toBe('reported-photo');
    expect(streamed.headers).toEqual({
      'Content-Type': 'image/jpeg',
      // A constant name: the object's uuid stays on the server.
      'Content-Disposition': 'inline; filename="photo.jpg"',
      // Specific to who is asking, so no shared or browser cache may keep it.
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    // No header names the uploader or the bucket key.
    expect(JSON.stringify(streamed.headers)).not.toContain(UPLOADER_ID);
  });

  it('answers HEAD from HeadObject without opening the body', async () => {
    reports.findOne.mockResolvedValue({
      id: REPORT_ID,
      subjectType: ReportSubjectType.EventPhoto,
      evidence: [photoSnapshot()],
    });
    const headRequest = streamingResponse('HEAD');

    await serve(MODERATOR, headRequest);

    expect(storage.openObjectStream).not.toHaveBeenCalled();
    expect(headRequest.headers['Content-Length']).toBe('1024');
    expect(headRequest.headers['Cache-Control']).toBe('private, no-store');
    expect(headRequest.response.status).toHaveBeenCalledWith(200);
  });

  // The whole point of the report-scoped route: the key is resolved from the
  // report, never accepted from the caller, so a moderator reaches exactly the
  // photos reported to them and no other gathering photo on the platform.
  it('refuses a report that is not about a gathering photo', async () => {
    reports.findOne.mockResolvedValue({
      id: REPORT_ID,
      subjectType: ReportSubjectType.Post,
      evidence: [photoSnapshot()],
    });

    await expect(serve()).rejects.toThrow(NotFoundException);
    expect(storage.openObjectStream).not.toHaveBeenCalled();
  });

  it('refuses a report filed before the snapshot existed', async () => {
    reports.findOne.mockResolvedValue({
      id: REPORT_ID,
      subjectType: ReportSubjectType.EventPhoto,
      evidence: [{ type: 'screenshot', uploadId: 'upload-1' }],
    });

    await expect(serve()).rejects.toThrow(NotFoundException);
    expect(storage.openObjectStream).not.toHaveBeenCalled();
  });

  // A `jsonb` value is not a promise. A snapshot naming some other kind's key
  // must not turn a moderation route into a general-purpose object reader.
  it('refuses a snapshot whose key is not a gathering photo', async () => {
    reports.findOne.mockResolvedValue({
      id: REPORT_ID,
      subjectType: ReportSubjectType.EventPhoto,
      evidence: [
        photoSnapshot({
          storageKey:
            'avatars/11111111-2222-4333-8444-555555555555/66666666-7777-4888-8999-aaaaaaaaaaaa.jpg',
        }),
      ],
    });

    await expect(serve()).rejects.toThrow(NotFoundException);
    expect(storage.openObjectStream).not.toHaveBeenCalled();
  });

  // The photo is held by reference, so the uploader can delete it out from
  // under an open report. The moderator gets an honest "gone": a stream of
  // a missing object would render as a broken image they cannot tell from
  // an outage. The report itself stays actionable on the snapshot's facts.
  it('answers 404 when the photo has been deleted', async () => {
    reports.findOne.mockResolvedValue({
      id: REPORT_ID,
      subjectType: ReportSubjectType.EventPhoto,
      evidence: [photoSnapshot()],
    });
    storage.headObject.mockRejectedValue(new Error('NoSuchKey'));

    await expect(serve()).rejects.toThrow(NotFoundException);
    expect(storage.openObjectStream).not.toHaveBeenCalled();
  });

  it('refuses with the coded 404 when the bytes fail the magic-byte check', async () => {
    reports.findOne.mockResolvedValue({
      id: REPORT_ID,
      subjectType: ReportSubjectType.EventPhoto,
      evidence: [photoSnapshot()],
    });
    storage.validateImageMagicBytes.mockResolvedValue('mismatch');

    const outcome = await serve().then(
      () => null,
      (error: unknown) => error,
    );

    expect(outcome).toBeInstanceOf(NotFoundException);
    if (outcome instanceof NotFoundException) {
      expect(outcome.getResponse()).toMatchObject({
        statusCode: 404,
        code: 'REPORT_EVIDENCE_BYTES_REFUSED',
      });
    }
    expect(REPORT_EVIDENCE_BYTES_REFUSED_CODE).toBe(
      'REPORT_EVIDENCE_BYTES_REFUSED',
    );
    expect(storage.validateImageMagicBytes).toHaveBeenCalledWith(PHOTO_KEY);
    expect(storage.openObjectStream).not.toHaveBeenCalled();
  });

  it('answers 404 for a report id that does not exist', async () => {
    reports.findOne.mockResolvedValue(null);

    await expect(serve()).rejects.toThrow(NotFoundException);
  });

  // SEC-31: the staff member who uploaded the reported photo is its subject.
  it('refuses the uploader with the coded report-about-you refusal', async () => {
    reports.findOne.mockResolvedValue({
      id: REPORT_ID,
      subjectType: ReportSubjectType.EventPhoto,
      evidence: [photoSnapshot()],
    });

    const outcome = await serve({ ...MODERATOR, userId: UPLOADER_ID }).then(
      () => null,
      (error: unknown) => error,
    );

    expect(outcome).toBeInstanceOf(ForbiddenException);
    if (outcome instanceof ForbiddenException) {
      expect(outcome.getResponse()).toMatchObject({
        code: REPORT_ABOUT_ACTOR_CODE,
      });
    }
    expect(storage.openObjectStream).not.toHaveBeenCalled();
  });
});
