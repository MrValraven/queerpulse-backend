import { ParseUUIDPipe } from '@nestjs/common';
import { GUARDS_METADATA, ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { Test, TestingModule } from '@nestjs/testing';
import { CurrentUserData } from '../auth/decorators/current-user.decorator';
import { ActiveMemberGuard } from '../auth/guards/active-member.guard';
import { NotRestrictedGuard } from '../auth/guards/not-restricted.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { RolesOrStaffGuard } from '../auth/guards/roles-or-staff.guard';
import { CreateListingDto } from './dto/create-listing.dto';
import { ListingStatus } from './entities/listing.entity';
import { AdminListingsController } from './admin-listings.controller';
import { ListingClaimsService } from './listing-claims.service';
import { ListingCoManagersService } from './listing-co-managers.service';
import { ListingEditSuggestionsService } from './listing-edit-suggestions.service';
import { ListingOwnerOffersService } from './listing-owner-offers.service';
import { ListingOwnerPendingService } from './listing-owner-pending.service';
import { ListingVenueEventsService } from './listing-venue-events.service';
import { ListingsController } from './listings.controller';
import { ListingsService } from './listings.service';
import { MySuggestedListingsService } from './my-suggested-listings.service';

describe('ListingsController', () => {
  let controller: ListingsController;
  // The moderator/admin routes moved to their own controller (BE-HSG-29); the
  // four tests below drive it through the same mocked service.
  let adminController: AdminListingsController;
  let service: {
    create: jest.Mock;
    listMine: jest.Mock;
    listManaged: jest.Mock;
    getByRef: jest.Mock;
    update: jest.Mock;
    remove: jest.Mock;
    setStatus: jest.Mock;
    replyToReview: jest.Mock;
    bulkSetStatus: jest.Mock;
    bulkRemove: jest.Mock;
    getListingHistory: jest.Mock;
    getOwnerListingHistory: jest.Mock;
    answerQuestion: jest.Mock;
    listMovedToCandidates: jest.Mock;
  };
  let ownerPendingService: { getPendingForOwner: jest.Mock };
  let mySuggestedListingsService: { listMine: jest.Mock };
  let editSuggestionsService: { resolve: jest.Mock };

  const user: CurrentUserData = {
    userId: 'owner-1',
    email: 'a@b.com',
    status: 'active',
    role: 'member',
  };

  beforeEach(async () => {
    service = {
      create: jest.fn(),
      listMine: jest.fn(),
      listManaged: jest.fn(),
      getByRef: jest.fn(),
      update: jest.fn(),
      remove: jest.fn(),
      setStatus: jest.fn(),
      replyToReview: jest.fn(),
      bulkSetStatus: jest.fn(),
      bulkRemove: jest.fn(),
      getListingHistory: jest.fn(),
      getOwnerListingHistory: jest.fn(),
      answerQuestion: jest.fn(),
      listMovedToCandidates: jest.fn(),
    };
    ownerPendingService = { getPendingForOwner: jest.fn() };
    mySuggestedListingsService = { listMine: jest.fn() };
    editSuggestionsService = { resolve: jest.fn() };
    const module: TestingModule = await Test.createTestingModule({
      controllers: [ListingsController, AdminListingsController],
      providers: [
        { provide: ListingsService, useValue: service },
        {
          provide: ListingEditSuggestionsService,
          useValue: editSuggestionsService,
        },
        { provide: ListingClaimsService, useValue: {} },
        // The admin delegation panel's nomination and co-manager seats; none
        // of the routes below reach them.
        { provide: ListingOwnerOffersService, useValue: {} },
        { provide: ListingCoManagersService, useValue: {} },
        {
          provide: ListingOwnerPendingService,
          useValue: ownerPendingService,
        },
        { provide: ListingVenueEventsService, useValue: {} },
        {
          provide: MySuggestedListingsService,
          useValue: mySuggestedListingsService,
        },
      ],
    })
      .overrideGuard(ActiveMemberGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(RolesOrStaffGuard)
      .useValue({ canActivate: () => true })
      .compile();
    controller = module.get(ListingsController);
    adminController = module.get(AdminListingsController);
  });

  it('GET /managed lists the listings the caller can name as running a gathering', async () => {
    const items = [
      {
        id: 'listing-42',
        ref: 'QPL-2026-0042',
        slug: 'lisboa-a-pe',
        name: 'Lisboa a Pé',
        kind: 'mobile',
        meetingPoint: null,
      },
    ];
    service.listManaged.mockResolvedValue(items);

    await expect(controller.listManaged(user)).resolves.toEqual(items);
    expect(service.listManaged).toHaveBeenCalledWith('owner-1');
  });

  it('declares GET /managed before GET /:ref, so "managed" never reads as a ref', () => {
    // Nest matches handlers in declaration order, and property order on the
    // prototype is the order the decorators registered them.
    const declarationOrder = Object.getOwnPropertyNames(
      ListingsController.prototype,
    );
    const managedIndex = declarationOrder.indexOf('listManaged');
    const byRefIndex = declarationOrder.indexOf('get');

    expect(managedIndex).toBeGreaterThan(-1);
    expect(byRefIndex).toBeGreaterThan(managedIndex);
  });

  it('GET /:ref/history passes the caller and page to the owner history read', async () => {
    const history = {
      events: [],
      questions: [],
      totalEvents: 0,
      page: 2,
      pageSize: 20,
    };
    service.getOwnerListingHistory.mockResolvedValue(history);

    const result = await controller.getOwnHistory(user, 'QPL-2026-0001', {
      page: 2,
    });

    expect(service.getOwnerListingHistory).toHaveBeenCalledWith(
      'QPL-2026-0001',
      'owner-1',
      2,
    );
    expect(result).toBe(history);
  });

  it('GET /suggestions/mine scopes the suggestions read to the caller', async () => {
    const page = { items: [], total: 0, page: 3, pageSize: 20 };
    mySuggestedListingsService.listMine.mockResolvedValue(page);

    const result = await controller.listMySuggestions(user, { page: 3 });

    expect(mySuggestedListingsService.listMine).toHaveBeenCalledWith(
      'owner-1',
      3,
    );
    expect(result).toBe(page);
  });

  it('GET /:ref/pending scopes the pending read to the caller as owner', async () => {
    const pending = {
      counts: {
        editSuggestions: 0,
        ownershipClaims: 0,
        disputes: 0,
        unansweredQuestions: 0,
        total: 0,
      },
      editSuggestions: [],
      ownershipClaims: [],
      disputes: [],
      unansweredQuestions: [],
    };
    ownerPendingService.getPendingForOwner.mockResolvedValue(pending);

    const result = await controller.getOwnPending(user, 'QPL-2026-0001');

    expect(ownerPendingService.getPendingForOwner).toHaveBeenCalledWith(
      'QPL-2026-0001',
      'owner-1',
    );
    expect(result).toBe(pending);
  });

  it('GET :ref/moved-to-candidates forwards the ref and the caller (ENG-742)', async () => {
    const candidates = [
      {
        id: 'listing-2',
        slug: 'new-home',
        name: 'New Home',
        address: 'Rua Nova 1',
      },
    ];
    service.listMovedToCandidates.mockResolvedValue(candidates);

    const result = await controller.listMovedToCandidates(
      user,
      'QPL-2026-0001',
    );

    expect(service.listMovedToCandidates).toHaveBeenCalledWith(
      'QPL-2026-0001',
      'owner-1',
    );
    expect(result).toBe(candidates);
  });

  it('POST / creates a listing owned by the caller', async () => {
    const dto = { name: 'Lux Café' } as CreateListingDto;
    const created = { ref: 'QPL-2026-0001', ...dto };
    service.create.mockResolvedValue(created);

    const result = await controller.create(user, dto);

    expect(service.create).toHaveBeenCalledWith('owner-1', dto);
    expect(result).toBe(created);
  });

  it('GET /mine lists the caller listings for the given page', async () => {
    const page = { items: [], total: 0, page: 1, pageSize: 20 };
    service.listMine.mockResolvedValue(page);

    const result = await controller.listMine(user, { page: 1 });

    expect(service.listMine).toHaveBeenCalledWith('owner-1', { page: 1 });
    expect(result).toBe(page);
  });

  it('GET /:ref fetches by ref for the caller', async () => {
    const dto = { ref: 'QPL-2026-0001' };
    service.getByRef.mockResolvedValue(dto);

    const result = await controller.get(user, 'QPL-2026-0001');

    expect(service.getByRef).toHaveBeenCalledWith('QPL-2026-0001', 'owner-1');
    expect(result).toBe(dto);
  });

  it('PATCH /:ref updates by ref for the caller', async () => {
    const patch = { blurb: 'new' };
    const updated = { ref: 'QPL-2026-0001', blurb: 'new' };
    service.update.mockResolvedValue(updated);

    const result = await controller.update(user, 'QPL-2026-0001', patch);

    expect(service.update).toHaveBeenCalledWith(
      'QPL-2026-0001',
      'owner-1',
      patch,
    );
    expect(result).toBe(updated);
  });

  it('DELETE /:ref removes by ref for the caller', async () => {
    service.remove.mockResolvedValue(undefined);

    await controller.remove(user, 'QPL-2026-0001');

    expect(service.remove).toHaveBeenCalledWith('QPL-2026-0001', 'owner-1');
  });

  it('PATCH /admin/listings/:ref/status forwards the status transition and the acting moderator', async () => {
    const updated = { ref: 'QPL-2026-0001', status: ListingStatus.Live };
    service.setStatus.mockResolvedValue(updated);

    const result = await adminController.setStatus(user, 'QPL-2026-0001', {
      status: ListingStatus.Live,
    });

    expect(service.setStatus).toHaveBeenCalledWith(
      'QPL-2026-0001',
      ListingStatus.Live,
      'owner-1',
      undefined,
    );
    // The handler now hand-maps the entity through
    // `toDirectoryModerationListingDTO`, so the response is a fresh object
    // carrying the transition rather than the entity itself.
    expect(result).toMatchObject({
      ref: 'QPL-2026-0001',
      status: ListingStatus.Live,
    });
  });

  it('PATCH /admin/listings/bulk-status forwards refs/status/actor/reason', async () => {
    const summary = { updated: ['QPL-2026-0001'], failed: [] };
    service.bulkSetStatus.mockResolvedValue(summary);

    const result = await adminController.bulkSetStatus(user, {
      refs: ['QPL-2026-0001'],
      status: ListingStatus.Live,
      reason: 'looks good',
    });

    expect(service.bulkSetStatus).toHaveBeenCalledWith(
      ['QPL-2026-0001'],
      ListingStatus.Live,
      'owner-1',
      'looks good',
    );
    expect(result).toBe(summary);
  });

  it('POST /admin/listings/bulk-remove forwards refs/actor/reason', async () => {
    const summary = { updated: ['QPL-2026-0001'], failed: ['QPL-2026-9999'] };
    service.bulkRemove.mockResolvedValue(summary);

    const result = await adminController.bulkRemove(user, {
      refs: ['QPL-2026-0001', 'QPL-2026-9999'],
    });

    expect(service.bulkRemove).toHaveBeenCalledWith(
      ['QPL-2026-0001', 'QPL-2026-9999'],
      'owner-1',
      undefined,
    );
    expect(result).toBe(summary);
  });

  it('GET /admin/listings/:ref/history forwards the ref', async () => {
    const history = { events: [], questions: [] };
    service.getListingHistory.mockResolvedValue(history);

    const result = await adminController.getHistory('QPL-2026-0001');

    expect(service.getListingHistory).toHaveBeenCalledWith('QPL-2026-0001');
    expect(result).toBe(history);
  });

  it('POST :ref/questions/:id/answer forwards to the service for the caller', async () => {
    const answered = { id: 'question-1', answer: 'Sure, opens at 9am.' };
    service.answerQuestion.mockResolvedValue(answered);

    const result = await controller.answerQuestion(
      user,
      'QPL-2026-0001',
      'question-1',
      { answer: 'Sure, opens at 9am.' },
    );

    expect(service.answerQuestion).toHaveBeenCalledWith(
      'QPL-2026-0001',
      'question-1',
      'owner-1',
      'Sure, opens at 9am.',
    );
    expect(result).toBe(answered);
  });

  it('PATCH /:ref/reviews/:reviewId/reply forwards to the service for the caller', async () => {
    const updated = { text: 'Thanks!' };
    service.replyToReview.mockResolvedValue(updated);

    const result = await controller.replyToReview(
      user,
      'QPL-2026-0001',
      'review-1',
      { text: 'Thanks!' },
    );

    expect(service.replyToReview).toHaveBeenCalledWith(
      'QPL-2026-0001',
      'owner-1',
      'review-1',
      { text: 'Thanks!' },
    );
    expect(result).toBe(updated);
  });

  it('keeps restricted members off PATCH /:ref/operating-state (SEC-148)', () => {
    const handler = Object.getOwnPropertyDescriptor(
      ListingsController.prototype,
      'setOperatingState',
    )?.value as (...args: never[]) => unknown;
    const guards =
      (Reflect.getMetadata(GUARDS_METADATA, handler) as
        unknown[] | undefined) ?? [];

    expect(guards).toContain(NotRestrictedGuard);
  });

  it('PATCH admin/listings/edit-suggestions/:id passes the caller account tier to the service (SEC-143)', async () => {
    const moderator: CurrentUserData = { ...user, role: 'moderator' };
    editSuggestionsService.resolve.mockResolvedValue({
      id: 'sugg-1',
      status: 'accepted',
    });

    await adminController.resolveEditSuggestion(moderator, 'sugg-1', {
      status: 'accepted',
      value: '123 New Street',
    });

    expect(editSuggestionsService.resolve).toHaveBeenCalledWith(
      'sugg-1',
      'owner-1',
      { status: 'accepted', value: '123 New Street' },
      'moderator',
    );
  });

  it.each(['resolveEditSuggestion', 'reviewClaim'])(
    'parses the admin %s id as a uuid, so a malformed id is a 400 (ENG-721)',
    (handlerName) => {
      const routeArguments = Reflect.getMetadata(
        ROUTE_ARGS_METADATA,
        AdminListingsController,
        handlerName,
      ) as Record<string, { data?: unknown; pipes?: unknown[] }>;
      const idArgument = Object.values(routeArguments).find(
        (argument) => argument.data === 'id',
      );

      expect(idArgument?.pipes).toContain(ParseUUIDPipe);
    },
  );
});
