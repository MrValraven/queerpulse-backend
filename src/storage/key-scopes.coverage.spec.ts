/**
 * The golden list of every `@AcceptsStorageKeys(...)` declaration.
 *
 * ADDING A ROW HERE IS A SECURITY DECISION. Each grant loosens
 * `StorageKeyOwnershipInterceptor` for one handler, so each row must pair
 * with a check of the same strength on the service side:
 *
 * - 'shared-upload': a multi-editor entity (a community, an event, a group
 *   chat, a co-owned persona, a staff library, the magazine desk) whose edit
 *   form re-sends the stored image another editor uploaded. A foreign key
 *   passes only in the resolved `/files/<key>` URL form, and the service
 *   compares it against the stored value (`assertNoForeignUploadIntroduced`)
 *   where that check has landed. Listing photo framing pairs with
 *   `ListingsService.savePhotoFraming`, which accepts only images already in
 *   the listing's gallery.
 * - 'persona': the body may carry a persona-scoped key, which names no
 *   uploader. The persona editor writes, Studio releases and persona posts
 *   keep the stored value and otherwise accept a key of a persona the
 *   requester co-owns (`assertNoForeignUploadIntroducedForPersona`);
 *   `UploadsController.saveCrop` checks `isMemberOfKeyPersona`;
 *   `MyMediaService.deleteMine` checks the registry names the caller.
 * - 'studio-scene': `AdminStudioScenesService` keeps a scene-scoped key only
 *   when it is that scene's stored cover.
 * - 'studio-landing': `AdminStudioLandingPhotosService` keeps a
 *   landing-scoped key only when it is that slot's stored photo.
 * - 'vj': the VJ service checks shape, existence and magic bytes itself;
 *   `UploadsController.confirm` checks the caller's VJ access (the Admin role
 *   or the `vj_operator` grant) before it reads the object.
 * - 'listing-framing-reference-urls': a framing save may name a listing
 *   gallery or cover reference, rewritten to the `/files/<key>` URL form;
 *   paired with the same gallery check in `ListingsService.savePhotoFraming`.
 */
import 'reflect-metadata';
import { AdminBotsController } from '../admin-bots/admin-bots.controller';
import { AdminChangemakersController } from '../changemakers/admin-changemakers.controller';
import { AdminCinemaCollectionsController } from '../cinema/admin-cinema-collections.controller';
import { AdminCinemaTitlePartsController } from '../cinema/admin-cinema-title-parts.controller';
import { AdminCinemaTitlesController } from '../cinema/admin-cinema-titles.controller';
import { CommunitiesController } from '../communities/communities.controller';
import { CompaniesController } from '../companies/companies.controller';
import { EventsController } from '../events/events.controller';
import { HousingListingsController } from '../housing-listings/housing-listings.controller';
import { AdminLandlordsController } from '../landlords/admin-landlords.controller';
import { AdminListingsController } from '../listings/admin-listings.controller';
import { ListingsController } from '../listings/listings.controller';
import { AdminMagazineDecksController } from '../magazine/admin-magazine-decks.controller';
import { AdminMagazineIssuesController } from '../magazine/admin-magazine-issues.controller';
import { AdminMagazinePiecesController } from '../magazine/admin-magazine-pieces.controller';
import { ConversationsController } from '../messaging/messaging.controller';
import { MyMediaController } from '../my-media/my-media.controller';
import { AdminQuizshowTemplatesController } from '../quizshow/admin-quizshow-templates.controller';
import { QuizshowEventController } from '../quizshow/quizshow-event.controller';
import { QuizshowGamesController } from '../quizshow/quizshow-games.controller';
import { AdminStudioLandingController } from '../studio/admin-studio-landing.controller';
import { AdminStudioScenesController } from '../studio/admin-studio-scenes.controller';
import { StudioReleasesController } from '../studio/studio-releases.controller';
import { PersonaPostEditsController } from '../subprofile-posts/persona-post-edits.controller';
import { PersonaPostsController } from '../subprofile-posts/persona-posts.controller';
import { SubprofilesController } from '../subprofiles/subprofiles.controller';
import { AdminVjController } from '../vj/admin-vj.controller';
import {
  ACCEPTS_STORAGE_KEYS_METADATA,
  handlerNamesWithGrant,
  storageKeyGrantsOf,
} from './accepts-storage-keys.decorator';
import { KEY_SCOPES, KEY_SCOPE_ORDER, KeyGrant } from './key-scopes';
import { UploadsController } from './uploads.controller';

type ControllerClass = abstract new (...args: never[]) => unknown;

const DECLARING_CONTROLLERS: readonly ControllerClass[] = [
  AdminBotsController,
  AdminChangemakersController,
  AdminCinemaCollectionsController,
  AdminCinemaTitlePartsController,
  AdminCinemaTitlesController,
  AdminLandlordsController,
  AdminListingsController,
  AdminMagazineDecksController,
  AdminMagazineIssuesController,
  AdminMagazinePiecesController,
  AdminQuizshowTemplatesController,
  AdminStudioLandingController,
  AdminStudioScenesController,
  AdminVjController,
  CommunitiesController,
  CompaniesController,
  ConversationsController,
  EventsController,
  HousingListingsController,
  ListingsController,
  MyMediaController,
  PersonaPostEditsController,
  PersonaPostsController,
  QuizshowEventController,
  QuizshowGamesController,
  StudioReleasesController,
  SubprofilesController,
  UploadsController,
];

// `Class.method` to its grants, each list sorted.
const GOLDEN_GRANTS_BY_HANDLER: Readonly<Record<string, readonly KeyGrant[]>> =
  {
    'AdminBotsController.replaceBotWork': ['shared-upload'],
    'AdminBotsController.updateBotProfile': ['shared-upload'],
    'AdminChangemakersController.create': ['shared-upload'],
    'AdminChangemakersController.update': ['shared-upload'],
    'AdminCinemaCollectionsController.create': ['shared-upload'],
    'AdminCinemaCollectionsController.update': ['shared-upload'],
    'AdminCinemaTitlePartsController.createCaptionTrack': ['shared-upload'],
    'AdminCinemaTitlePartsController.replaceCaptionFile': ['shared-upload'],
    'AdminCinemaTitlesController.create': ['shared-upload'],
    'AdminCinemaTitlesController.update': ['shared-upload'],
    'AdminLandlordsController.create': ['shared-upload'],
    'AdminLandlordsController.update': ['shared-upload'],
    'AdminListingsController.update': ['shared-upload'],
    'AdminListingsController.updatePhotoFraming': [
      'listing-framing-reference-urls',
      'shared-upload',
    ],
    'AdminMagazineDecksController.create': ['shared-upload'],
    'AdminMagazineDecksController.update': ['shared-upload'],
    'AdminMagazineIssuesController.updateCover': ['shared-upload'],
    'AdminMagazinePiecesController.updateArticleDraft': ['shared-upload'],
    'AdminQuizshowTemplatesController.replaceTemplate': ['shared-upload'],
    'AdminStudioLandingController.putPhoto': ['studio-landing'],
    'AdminStudioScenesController.create': ['shared-upload'],
    'AdminStudioScenesController.update': ['shared-upload', 'studio-scene'],
    'AdminVjController.createClip': ['vj'],
    'AdminVjController.setClipPreview': ['vj'],
    'CommunitiesController.update': ['shared-upload'],
    'CompaniesController.update': ['shared-upload'],
    'ConversationsController.update': ['shared-upload'],
    'EventsController.update': ['shared-upload'],
    'HousingListingsController.update': ['shared-upload'],
    'ListingsController.update': ['shared-upload'],
    'ListingsController.updatePhotoFraming': [
      'listing-framing-reference-urls',
      'shared-upload',
    ],
    'MyMediaController.remove': ['persona'],
    'PersonaPostEditsController.update': ['persona'],
    'PersonaPostsController.create': ['persona'],
    'QuizshowEventController.replaceQuiz': ['shared-upload'],
    'QuizshowGamesController.replaceGame': ['shared-upload'],
    'StudioReleasesController.update': ['persona'],
    'SubprofilesController.replaceSection': ['persona', 'shared-upload'],
    'SubprofilesController.update': ['persona', 'shared-upload'],
    'UploadsController.confirm': ['vj'],
    'UploadsController.saveCrop': ['persona'],
  };

const ALL_GRANTS: readonly KeyGrant[] = [
  'shared-upload',
  'persona',
  'studio-scene',
  'studio-landing',
  'vj',
  'listing-framing-reference-urls',
];

// Every own method of each controller prototype that carries grants.
function declaredGrantsByHandler(): Record<string, readonly KeyGrant[]> {
  const grantsByHandler: Record<string, readonly KeyGrant[]> = {};
  for (const controllerClass of DECLARING_CONTROLLERS) {
    const prototype = controllerClass.prototype as object;
    for (const methodName of Object.getOwnPropertyNames(prototype)) {
      if (methodName === 'constructor') {
        continue;
      }
      const descriptor = Object.getOwnPropertyDescriptor(prototype, methodName);
      const grants = storageKeyGrantsOf(descriptor?.value);
      if (grants.size > 0) {
        grantsByHandler[`${controllerClass.name}.${methodName}`] = [
          ...grants,
        ].sort();
      }
    }
  }
  return grantsByHandler;
}

function goldenHandlerNamesWith(grant: KeyGrant): string[] {
  return Object.entries(GOLDEN_GRANTS_BY_HANDLER)
    .filter(([, grants]) => grants.includes(grant))
    .map(([handlerName]) => handlerName)
    .sort();
}

describe('@AcceptsStorageKeys coverage', () => {
  it('declares exactly the golden grants, and no other method carries any', () => {
    expect(declaredGrantsByHandler()).toEqual(GOLDEN_GRANTS_BY_HANDLER);
  });

  it('never stores grants on a controller class', () => {
    for (const controllerClass of DECLARING_CONTROLLERS) {
      expect(
        Reflect.getMetadata(ACCEPTS_STORAGE_KEYS_METADATA, controllerClass),
      ).toBeUndefined();
    }
  });

  it.each(ALL_GRANTS)(
    'names exactly the golden handlers for the %s grant',
    (grant) => {
      expect([...handlerNamesWithGrant(grant)].sort()).toEqual(
        goldenHandlerNamesWith(grant),
      );
    },
  );

  it.each([...KEY_SCOPE_ORDER])(
    'gives the %s scope a body rule, a service rule and a sweep entry',
    (scope) => {
      const scopeSpec = KEY_SCOPES[scope];
      expect(scopeSpec.bodyRule).toBeDefined();
      expect(scopeSpec.serviceRule).toBeDefined();
      expect(scopeSpec.sweep).toBeDefined();
      expect(Array.isArray(scopeSpec.sweep.referenceSql)).toBe(true);
      expect(typeof scopeSpec.sweep.isRegistryForgottenOnDelete).toBe(
        'boolean',
      );
    },
  );

  // F8: every scope's key names no owner, so `copyObjectToOwner` must never
  // mint `<prefix>/<userId>/...` from one. A new scope that leaves its row
  // copyable as an owner key fails here.
  it.each([...KEY_SCOPE_ORDER])(
    'refuses the %s scope as a copyObjectToOwner source',
    (scope) => {
      expect(KEY_SCOPES[scope].isRefusedAsOwnerCopySource).toBe(true);
    },
  );

  it('gives every granted-handlers scope at least one golden handler', () => {
    for (const scope of KEY_SCOPE_ORDER) {
      const bodyRule = KEY_SCOPES[scope].bodyRule;
      if (bodyRule.kind === 'granted-handlers') {
        expect(goldenHandlerNamesWith(bodyRule.grant).length).toBeGreaterThan(
          0,
        );
      }
    }
  });
});
