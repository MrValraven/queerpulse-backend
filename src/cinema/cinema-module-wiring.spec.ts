import { ConfigService } from '@nestjs/config';
import {
  GUARDS_METADATA,
  MODULE_METADATA,
  PARAMTYPES_METADATA,
  SELF_DECLARED_DEPS_METADATA,
} from '@nestjs/common/constants';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { ROLES_KEY } from '../auth/decorators/roles.decorator';
import { STAFF_ROLES_KEY } from '../auth/decorators/staff-roles.decorator';
import { ActiveMemberGuard } from '../auth/guards/active-member.guard';
import { RolesOrStaffGuard } from '../auth/guards/roles-or-staff.guard';
import { FEATURE_KEY } from '../common/feature.decorator';
import { CinemaTakedownReportService } from '../moderation/cinema-takedown-report.service';
import { ModAuditService } from '../moderation/mod-audit.service';
import { ModerationModule } from '../moderation/moderation.module';
import { FeedModule } from '../feed/feed.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { SearchModule } from '../search/search.module';
import { NotificationsService } from '../notifications/notifications.service';
import { StorageModule } from '../storage/storage.module';
import { StorageService } from '../storage/storage.service';
import { SubprofilePublicReadService } from '../subprofiles/subprofile-public-read.service';
import { SubprofilesModule } from '../subprofiles/subprofiles.module';
import { Profile } from '../users/entities/profile.entity';
import { UserStaffRole } from '../users/entities/user-staff-role.entity';
import { User, UserRole } from '../users/entities/user.entity';
import { AdminCinemaAccessRequestsController } from './admin-cinema-access-requests.controller';
import { AdminCinemaAccessController } from './admin-cinema-access.controller';
import { AdminCinemaCaptionTracksService } from './admin-cinema-caption-tracks.service';
import { AdminCinemaCollectionsController } from './admin-cinema-collections.controller';
import { AdminCinemaCollectionsService } from './admin-cinema-collections.service';
import { AdminCinemaConsoleController } from './admin-cinema-console.controller';
import { AdminCinemaConsoleService } from './admin-cinema-console.service';
import { AdminCinemaCreditsService } from './admin-cinema-credits.service';
import { AdminCinemaOpenCallsController } from './admin-cinema-open-calls.controller';
import { AdminCinemaOpenCallsService } from './admin-cinema-open-calls.service';
import { AdminCinemaProgrammeController } from './admin-cinema-programme.controller';
import { AdminCinemaProgrammeService } from './admin-cinema-programme.service';
import { AdminCinemaSubmissionsController } from './admin-cinema-submissions.controller';
import { AdminCinemaSubmissionsService } from './admin-cinema-submissions.service';
import { AdminCinemaTakedownService } from './admin-cinema-takedown.service';
import { AdminCinemaTitlePartsController } from './admin-cinema-title-parts.controller';
import { AdminCinemaTitleReader } from './admin-cinema-title-reader.service';
import { AdminCinemaTitlesController } from './admin-cinema-titles.controller';
import { AdminCinemaTitlesService } from './admin-cinema-titles.service';
import { CinemaAccessAlertsListener } from './cinema-access-alerts.listener';
import { CinemaAccessGuard } from './cinema-access.guard';
import { CinemaAccessRequestsController } from './cinema-access-requests.controller';
import { CinemaAccessRequestsService } from './cinema-access-requests.service';
import { CinemaAccessService } from './cinema-access.service';
import { CinemaBrowseService } from './cinema-browse.service';
import { CinemaCaptionAttachService } from './cinema-caption-attach.service';
import { CinemaCardLoader } from './cinema-card-loader.service';
import { CinemaCollectionsReadService } from './cinema-collections-read.service';
import { CinemaCreditAlertsListener } from './cinema-credit-alerts.listener';
import { CinemaCreditsController } from './cinema-credits.controller';
import { CinemaCreditsService } from './cinema-credits.service';
import { CinemaHomeService } from './cinema-home.service';
import { CinemaMeController } from './cinema-me.controller';
import { CinemaFeedSourceService } from './cinema-feed-source.service';
import { CinemaPeopleService } from './cinema-people.service';
import { CinemaPersonaFilmsController } from './cinema-persona-films.controller';
import { CinemaPersonaFilmsService } from './cinema-persona-films.service';
import { CinemaPlaybackService } from './cinema-playback.service';
import { CinemaReadsController } from './cinema-reads.controller';
import { CinemaReconciliationService } from './cinema-reconciliation.service';
import { CinemaSearchService } from './cinema-search.service';
import { CinemaSubmissionVideoService } from './cinema-submission-video.service';
import { CinemaSubmissionAlertsListener } from './cinema-submission-alerts.listener';
import { CinemaSubmissionsController } from './cinema-submissions.controller';
import { CinemaSubmissionsService } from './cinema-submissions.service';
import { CinemaTitleDetailService } from './cinema-title-detail.service';
import { CinemaTitlesController } from './cinema-titles.controller';
import { CinemaModule } from './cinema.module';
import { CinemaService } from './cinema.service';
import { CinemaAccessGrant } from './entities/cinema-access-grant.entity';
import { CinemaAccessRequest } from './entities/cinema-access-request.entity';
import { CinemaCaptionTrack } from './entities/cinema-caption-track.entity';
import { CinemaCollectionCurator } from './entities/cinema-collection-curator.entity';
import { CinemaCollectionTitle } from './entities/cinema-collection-title.entity';
import { CinemaCollection } from './entities/cinema-collection.entity';
import { CinemaContentNote } from './entities/cinema-content-note.entity';
import { CinemaOpenCall } from './entities/cinema-open-call.entity';
import { CinemaProgrammePick } from './entities/cinema-programme-pick.entity';
import { CinemaSubmission } from './entities/cinema-submission.entity';
import { CinemaTitleCredit } from './entities/cinema-title-credit.entity';
import { CinemaTitle } from './entities/cinema-title.entity';
import { WatchProgress } from './entities/watch-progress.entity';
import {
  CinemaAccessRequestExportContributor,
  CinemaCreditsExportContributor,
  CinemaSubmissionsExportContributor,
  WatchHistoryExportContributor,
} from './cinema-export-contributors';
import { MuxService } from './mux.service';
import { CinemaWebhooksController } from './webhooks.controller';

type ClassReference = abstract new (...args: never[]) => unknown;

interface ProviderDescriptor {
  provide?: unknown;
}

interface DynamicModuleShape {
  module?: unknown;
  providers?: unknown[];
  forwardRef?: () => unknown;
}

const guardsOf = (controller: object): unknown[] =>
  (Reflect.getMetadata(GUARDS_METADATA, controller) as unknown[]) ?? [];

/** Guards bound on a controller's route handlers (method-level `@UseGuards`). */
const handlerGuardsOf = (controller: ClassReference): unknown[] => {
  const prototype = controller.prototype as Record<string, unknown>;
  return Object.getOwnPropertyNames(prototype)
    .filter((name) => name !== 'constructor')
    .map((name) => prototype[name])
    .filter((handler): handler is object => typeof handler === 'function')
    .flatMap(
      (handler) =>
        (Reflect.getMetadata(GUARDS_METADATA, handler) as
          unknown[] | undefined) ?? [],
    );
};

const moduleControllers = (): unknown[] =>
  (Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, CinemaModule) as
    unknown[] | undefined) ?? [];

const moduleProviders = (): unknown[] =>
  (Reflect.getMetadata(MODULE_METADATA.PROVIDERS, CinemaModule) as
    unknown[] | undefined) ?? [];

const moduleImports = (): unknown[] =>
  (Reflect.getMetadata(MODULE_METADATA.IMPORTS, CinemaModule) as
    unknown[] | undefined) ?? [];

const exportsOf = (moduleClass: object): unknown[] =>
  (Reflect.getMetadata(MODULE_METADATA.EXPORTS, moduleClass) as
    unknown[] | undefined) ?? [];

/** Every repository token the module's `TypeOrmModule.forFeature` provides. */
const registeredRepositoryTokens = (): unknown[] =>
  moduleImports()
    .filter(
      (entry): entry is DynamicModuleShape =>
        typeof entry === 'object' &&
        entry !== null &&
        Array.isArray((entry as DynamicModuleShape).providers),
    )
    .flatMap((dynamicModule) => dynamicModule.providers ?? [])
    .map((provider) => (provider as ProviderDescriptor).provide);

/** Resolves a static, dynamic or `forwardRef` import entry to its class. */
const moduleClassOf = (entry: unknown): unknown => {
  if (typeof entry === 'function') return entry;
  if (typeof entry !== 'object' || entry === null) return undefined;
  const shape = entry as DynamicModuleShape;
  if (typeof shape.forwardRef === 'function') return shape.forwardRef();
  return shape.module;
};

/** Whether `target` is reachable through the import graph below `start`. */
const importGraphReaches = (start: unknown, target: unknown): boolean => {
  const visited = new Set<unknown>();
  const pending: unknown[] = [start];
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined || visited.has(current)) continue;
    visited.add(current);
    if (current === target) return true;
    if (typeof current !== 'function') continue;
    const importEntries =
      (Reflect.getMetadata(MODULE_METADATA.IMPORTS, current) as
        unknown[] | undefined) ?? [];
    for (const entry of importEntries) pending.push(moduleClassOf(entry));
  }
  return false;
};

const expectedControllers = [
  CinemaMeController,
  CinemaAccessRequestsController,
  CinemaCreditsController,
  CinemaTitlesController,
  CinemaReadsController,
  CinemaPersonaFilmsController,
  CinemaSubmissionsController,
  AdminCinemaAccessController,
  AdminCinemaAccessRequestsController,
  AdminCinemaConsoleController,
  AdminCinemaTitlesController,
  AdminCinemaTitlePartsController,
  AdminCinemaCollectionsController,
  AdminCinemaProgrammeController,
  AdminCinemaOpenCallsController,
  AdminCinemaSubmissionsController,
  CinemaWebhooksController,
];

const expectedProviders = [
  CinemaService,
  MuxService,
  CinemaReconciliationService,
  CinemaCaptionAttachService,
  CinemaSubmissionVideoService,
  CinemaAccessService,
  CinemaAccessGuard,
  CinemaAccessRequestsService,
  CinemaAccessAlertsListener,
  CinemaCardLoader,
  AdminCinemaTitleReader,
  CinemaBrowseService,
  CinemaTitleDetailService,
  CinemaPlaybackService,
  CinemaHomeService,
  CinemaCollectionsReadService,
  CinemaPeopleService,
  CinemaPersonaFilmsService,
  CinemaSearchService,
  CinemaFeedSourceService,
  AdminCinemaTitlesService,
  AdminCinemaTakedownService,
  AdminCinemaCreditsService,
  AdminCinemaCaptionTracksService,
  AdminCinemaCollectionsService,
  AdminCinemaProgrammeService,
  AdminCinemaOpenCallsService,
  CinemaSubmissionsService,
  AdminCinemaSubmissionsService,
  CinemaCreditsService,
  CinemaCreditAlertsListener,
  CinemaSubmissionAlertsListener,
  AdminCinemaConsoleService,
  // C5: the module provides its own sections of the member data export.
  CinemaAccessRequestExportContributor,
  CinemaSubmissionsExportContributor,
  CinemaCreditsExportContributor,
  WatchHistoryExportContributor,
];

const expectedEntities = [
  UserStaffRole,
  User,
  Profile,
  CinemaTitle,
  WatchProgress,
  CinemaAccessGrant,
  CinemaAccessRequest,
  CinemaTitleCredit,
  CinemaContentNote,
  CinemaCaptionTrack,
  CinemaCollection,
  CinemaCollectionCurator,
  CinemaCollectionTitle,
  CinemaProgrammePick,
  CinemaOpenCall,
  CinemaSubmission,
];

/** Constructor dependencies other modules or the app root supply. */
const externallyProvided: unknown[] = [
  DataSource,
  ConfigService,
  EventEmitter2,
  ModAuditService,
  CinemaTakedownReportService,
  NotificationsService,
  StorageService,
  SubprofilePublicReadService,
];

describe('CinemaModule wiring', () => {
  it('registers every Cinema controller once', () => {
    expect(moduleControllers()).toEqual(expectedControllers);
  });

  it('registers every Cinema provider once', () => {
    const providers = moduleProviders();
    expect(providers).toHaveLength(expectedProviders.length);
    expect(providers).toEqual(expect.arrayContaining(expectedProviders));
    expect(new Set(providers).size).toBe(providers.length);
  });

  it('binds CinemaAccessGuard on every Granted controller and on no other', () => {
    for (const controller of [
      CinemaTitlesController,
      CinemaReadsController,
      CinemaPersonaFilmsController,
      CinemaSubmissionsController,
    ]) {
      expect(guardsOf(controller)).toContain(CinemaAccessGuard);
    }
    for (const controller of [
      CinemaMeController,
      CinemaAccessRequestsController,
      CinemaCreditsController,
    ]) {
      expect(guardsOf(controller)).not.toContain(CinemaAccessGuard);
    }
    const grantedControllers: unknown[] = [
      CinemaTitlesController,
      CinemaReadsController,
      CinemaPersonaFilmsController,
      CinemaSubmissionsController,
    ];
    for (const controller of expectedControllers) {
      if (grantedControllers.includes(controller)) continue;
      expect(guardsOf(controller)).not.toContain(CinemaAccessGuard);
      // A method-level `@UseGuards(CinemaAccessGuard)` on an ungated
      // controller would gate one route the contract leaves open.
      expect(handlerGuardsOf(controller)).not.toContain(CinemaAccessGuard);
    }
  });

  it('binds CinemaAccessGuard on CinemaPersonaFilmsController', () => {
    expect(guardsOf(CinemaPersonaFilmsController)).toEqual([
      ActiveMemberGuard,
      CinemaAccessGuard,
    ]);
  });

  it.each([
    ['AdminCinemaSubmissionsController', AdminCinemaSubmissionsController],
    ['AdminCinemaTitlesController', AdminCinemaTitlesController],
  ])(
    'opens %s to Moderator, Admin and the editorial staff grant',
    (_name, controller) => {
      expect(guardsOf(controller)).toEqual([
        ActiveMemberGuard,
        RolesOrStaffGuard,
      ]);
      expect(Reflect.getMetadata(ROLES_KEY, controller)).toEqual([
        UserRole.Moderator,
        UserRole.Admin,
      ]);
      expect(Reflect.getMetadata(STAFF_ROLES_KEY, controller)).toEqual([
        'editorial',
      ]);
    },
  );

  it.each(
    expectedControllers.map((controller) => [controller.name, controller]),
  )('tags %s with the cinema feature', (_name, controller) => {
    expect(Reflect.getMetadata(FEATURE_KEY, controller)).toBe('cinema');
  });

  it('registers a repository for every entity the module reads', () => {
    const tokens = registeredRepositoryTokens();
    for (const entity of expectedEntities) {
      expect(tokens).toContain(getRepositoryToken(entity));
    }
  });

  it('imports the modules that export its outside dependencies', () => {
    expect(moduleImports()).toEqual(
      expect.arrayContaining([
        ModerationModule,
        NotificationsModule,
        StorageModule,
      ]),
    );
    expect(exportsOf(ModerationModule)).toEqual(
      expect.arrayContaining([ModAuditService, CinemaTakedownReportService]),
    );
    expect(exportsOf(NotificationsModule)).toContain(NotificationsService);
    expect(exportsOf(StorageModule)).toContain(StorageService);
  });

  it('imports SubprofilesModule for the persona read rule', () => {
    expect(moduleImports()).toContain(SubprofilesModule);
    expect(exportsOf(SubprofilesModule)).toContain(SubprofilePublicReadService);
  });

  it('exports exactly the services search and the feed read', () => {
    expect(exportsOf(CinemaModule)).toEqual([
      CinemaSearchService,
      CinemaFeedSourceService,
    ]);
  });

  it('keeps SearchModule and FeedModule out of the Cinema import graph', () => {
    expect(importGraphReaches(CinemaModule, SearchModule)).toBe(false);
    expect(importGraphReaches(CinemaModule, FeedModule)).toBe(false);
  });

  it('keeps the import graph acyclic (no imported module reaches CinemaModule)', () => {
    for (const entry of moduleImports()) {
      const importedModule = moduleClassOf(entry);
      // An undefined entry is a circular file import that Nest cannot resolve.
      expect(importedModule).toBeDefined();
      expect(importGraphReaches(importedModule, CinemaModule)).toBe(false);
    }
  });

  it.each(
    [...expectedProviders, ...expectedControllers].map(
      (dependent: ClassReference) => [dependent.name, dependent],
    ),
  )('%s needs nothing the module cannot resolve', (_name, dependent) => {
    const parameterTypes =
      (Reflect.getMetadata(PARAMTYPES_METADATA, dependent) as
        unknown[] | undefined) ?? [];
    const declaredTokens =
      (Reflect.getMetadata(SELF_DECLARED_DEPS_METADATA, dependent) as
        { index: number; param: unknown }[] | undefined) ?? [];
    const repositoryTokens = registeredRepositoryTokens();
    parameterTypes.forEach((parameterType, index) => {
      const declared = declaredTokens.find((entry) => entry.index === index);
      if (declared) {
        expect(repositoryTokens).toContain(declared.param);
        return;
      }
      const isResolvable =
        expectedProviders.includes(parameterType as never) ||
        externallyProvided.includes(parameterType);
      expect({ index, isResolvable }).toEqual({ index, isResolvable: true });
    });
  });
});
