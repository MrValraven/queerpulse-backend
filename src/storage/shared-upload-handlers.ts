import { handlerNamesWithGrant } from './accepts-storage-keys.decorator';

/**
 * The storage-key allowances of `StorageKeyOwnershipInterceptor`, as name
 * views of the handler declarations.
 *
 * BACKGROUND. A storage key embeds the id of whoever presigned the upload
 * (`<prefix>/<ownerUserId>/<uuid><ext>`), and the interceptor rejects a write
 * body that references a key belonging to somebody else. That rule used to be
 * skipped entirely whenever the value arrived as the resolved
 * `<apiBaseUrl>/files/<key>` URL, on the theory that such a URL is
 * "server-issued" and therefore trusted. It is not: that URL is exactly what
 * every `<img src>` on every page carries, so any member could copy another
 * member's avatar URL out of the DOM and PATCH it onto their own profile
 * (impersonation), and a later replace or clear of that field would delete
 * the victim's object from the bucket. The check now runs on both forms.
 *
 * WHY THE SHARED-UPLOAD EXEMPTION EXISTS. Some entities are edited by more
 * than one member (a community by any of its moderators, an event by its
 * cohosts, a group chat by its admins, a co-owned persona by its
 * collaborators, the magazine desk by any editor). Their edit forms are
 * seeded with the CURRENTLY STORED image, which a DIFFERENT member may have
 * uploaded, and re-send it verbatim on save. Under a blanket rule that save
 * would 403 even though nothing about the image changed.
 *
 * WHAT THE EXEMPTION GRANTS. For a handler declaring it, and only for a value
 * that arrived in the resolved `/files/<key>` URL form (a bare key never
 * qualifies), a foreign key is normalised and passed through. That is the
 * PRE-EXISTING behaviour, kept narrowly per handler, so the fleet-wide
 * impersonation vector (`PATCH /profiles/me` with someone else's avatar,
 * work-item images, listing photos, community posts, DM attachments) stays
 * closed.
 *
 * THE INTENDED END STATE, per exempt handler: the SERVICE compares each
 * incoming image value against the entity's currently stored value and
 * allows a foreign key only when it is UNCHANGED, then the handler drops the
 * exemption. `SubprofilesService.update` and `replaceSection` already do this
 * (see `assertNoForeignUploadIntroduced`); the rest are follow-ups owned by
 * their own modules.
 *
 * HOW IT IS DECLARED. The exemption is declared with
 * `@AcceptsStorageKeys('shared-upload')` on the handler method, and the other
 * allowances the same way (`'persona'`, `'studio-scene'`, `'studio-landing'`,
 * `'vj'`). The interceptor reads the grants from the handler function it is
 * about to run, so a renamed controller or handler keeps its declaration and
 * can never borrow another handler's. The exports below are name views
 * (`${ControllerClassName}.${handlerMethodName}`) of those declarations, for
 * specs and diagnostics; each one names only the controllers loaded so far.
 *
 * ADDING A GRANT IS A SECURITY DECISION. Only a genuinely multi-editor entity
 * takes the shared-upload exemption, and only until its service does the
 * unchanged-value check. The golden list of every declaration lives in
 * `src/storage/key-scopes.coverage.spec.ts`.
 *
 * Per-handler rationale, to move beside each decorator:
 *
 * Shared uploads:
 * - SubprofilesController.update, .replaceSection: co-owned personas, paired
 *   with the service-side unchanged-value check.
 * - CommunitiesController.update: community cover; every owner and moderator
 *   edits the same community.
 * - EventsController.update: event cover; cohosts edit the same event.
 * - QuizshowEventController.replaceQuiz: Pulse Live question images; co-hosts
 *   edit the same quiz. Paired with the service-side unchanged-value check in
 *   QuizshowQuizService.
 * - QuizshowGamesController.replaceGame: Pulse Live game; a game imported from
 *   an event keeps question images a co-host uploaded. Paired with the same
 *   service-side unchanged-value check.
 * - AdminQuizshowTemplatesController.replaceTemplate: Pulse Live templates;
 *   any staff member re-saves images another staff member uploaded. Paired
 *   with the service-side unchanged-value check in QuizshowTemplatesService.
 * - ConversationsController.update: group-chat photo; any owner or admin of
 *   the group edits the same conversation.
 * - ListingsController.update: business listing photos; claimed listings have
 *   more than one editor.
 * - AdminListingsController.update: a listing the platform holds; admins
 *   re-save the photos its suggester uploaded. Paired with the same
 *   service-side unchanged-value check.
 * - ListingsController.updatePhotoFraming,
 *   AdminListingsController.updatePhotoFraming: listing photo positions; the
 *   owner, the co-managers and admins frame photos any of them uploaded.
 *   Paired with the service check that every named image is already in the
 *   listing's gallery (`ListingsService.savePhotoFraming`).
 * - HousingListingsController.update: housing listing gallery; co-listers
 *   edit the same listing.
 * - CompaniesController.update: company logo and work images; co-managed
 *   company pages.
 * - AdminLandlordsController.create, .update and
 *   AdminChangemakersController.create, .update: staff-curated shared
 *   libraries; any moderator or admin edits any row, and the images were
 *   uploaded by whichever staffer happened to source them.
 * - AdminCinemaTitlesController.create, .update,
 *   AdminCinemaTitlePartsController.createCaptionTrack, .replaceCaptionFile,
 *   AdminCinemaCollectionsController.create, .update: Cinema v1; any
 *   maintainer edits any film, collection or caption track. Paired with
 *   `assertNoForeignUploadIntroduced` in the admin services.
 * - AdminStudioScenesController.create, .update: Studio discovery scenes; any
 *   moderator or admin edits any scene. Paired with the service-side
 *   unchanged-value check in AdminStudioScenesService.
 * - AdminBotsController.updateBotProfile, .replaceBotWork.
 * - AdminMagazineIssuesController.updateCover,
 *   AdminMagazineDecksController.create, .update,
 *   AdminMagazinePiecesController.updateArticleDraft: the magazine desk; any
 *   `magazine_editor` edits any piece, issue or deck.
 *
 * Persona-scoped keys (T17). Such a key names no uploader, so the interceptor
 * cannot apply its "you may only reference keys you uploaded" rule to it. It
 * refuses one everywhere except these handlers, each of which makes the
 * decision itself:
 * - SubprofilesController.update, .replaceSection: the two persona editor
 *   writes re-send the persona's stored images on every save, and a persona
 *   copied from another one sends that persona's images.
 *   `SubprofilesService` allows a persona-scoped key only when the persona
 *   already stores it or the requester co-owns the persona the key belongs to
 *   (`assertNoForeignUploadIntroducedForPersona`), and saves the second kind
 *   as a fresh copy of its own.
 * - UploadsController.saveCrop reframes a persona image. The controller
 *   checks the requester co-owns the key's persona
 *   (`PersonaImageKeysService.isMemberOfKeyPersona`) before it saves.
 * - MyMediaController.remove deletes one of the caller's own uploads.
 *   `MyMediaService.deleteMine` accepts a persona-scoped key only when its
 *   registry row names the caller as the uploader, and only once nothing
 *   references it.
 * - StudioReleasesController.update (Studio v1) re-sends a release's stored
 *   cover, which is always persona-scoped. `StudioReleasesService` keeps it
 *   when it is the stored value, and otherwise allows a persona-scoped key
 *   only when the requester co-owns the persona it is registered to
 *   (`assertNoForeignUploadIntroducedForPersona`), then copies it to a key of
 *   the release's own persona.
 * - PersonaPostsController.create and PersonaPostEditsController.update
 *   (Studio v3 persona posts) may carry the post's stored photo or a photo of
 *   the persona. `SubprofilePostsService` keeps the stored value, and
 *   otherwise accepts a persona-scoped key only when it is registered to the
 *   post's own persona, then copies it to a fresh key of that persona.
 * A new handler takes this grant only with a check of the same strength.
 *
 * Scene-scoped keys (Studio discovery): AdminStudioScenesController.update. A
 * scene update re-sends the scene's stored cover, and
 * `AdminStudioScenesService` keeps it only when it is that scene's stored
 * value (`assertNoForeignUploadIntroduced`).
 *
 * Landing-scoped keys (Studio landing v2):
 * AdminStudioLandingController.putPhoto. A photo save re-sends the slot's
 * stored photo, and `AdminStudioLandingPhotosService` keeps it only when it
 * is that slot's stored value (`assertNoForeignUploadIntroduced`).
 *
 * VJ keys (`vj-clips/...`, `vj-thumbnails/...`, `vj-previews/...`):
 * AdminVjController.createClip, .setClipPreview and UploadsController.confirm.
 * The service checks shape, existence and magic bytes itself.
 * `UploadsController.confirm` checks the caller's VJ access (the Admin role
 * or the `vj_operator` grant) before it reads the object.
 */

/** The handlers declaring `@AcceptsStorageKeys('shared-upload')`. */
export const SHARED_UPLOAD_HANDLERS: ReadonlySet<string> =
  handlerNamesWithGrant('shared-upload');

/** The handlers declaring `@AcceptsStorageKeys('persona')`: they may carry a
 *  PERSONA-SCOPED key (`persona/<uuid>/<uuid><ext>`) in their body. */
export const PERSONA_SCOPED_KEY_HANDLERS: ReadonlySet<string> =
  handlerNamesWithGrant('persona');

/** The handlers declaring `@AcceptsStorageKeys('studio-scene')`: they may
 *  carry a SCENE-SCOPED key (`studio-scene/<uuid>/<uuid><ext>`). */
export const STUDIO_SCENE_SCOPED_KEY_HANDLERS: ReadonlySet<string> =
  handlerNamesWithGrant('studio-scene');

/** The handlers declaring `@AcceptsStorageKeys('studio-landing')`: they may
 *  carry a LANDING-SCOPED key (`studio-landing/<uuid>/<uuid><ext>`). */
export const STUDIO_LANDING_SCOPED_KEY_HANDLERS: ReadonlySet<string> =
  handlerNamesWithGrant('studio-landing');

/** The handlers declaring `@AcceptsStorageKeys('vj')`: they may carry a VJ
 *  key (`vj-clips/...`, `vj-thumbnails/...`, `vj-previews/...`). */
export const VJ_KEY_HANDLERS: ReadonlySet<string> = handlerNamesWithGrant('vj');

function isNamedIn(
  handlerNames: ReadonlySet<string>,
  controllerName: string | undefined,
  handlerName: string | undefined,
): boolean {
  if (!controllerName || !handlerName) {
    return false;
  }
  return handlerNames.has(`${controllerName}.${handlerName}`);
}

/**
 * Whether this controller+handler pair keeps the legacy "a resolved
 * `/files/<key>` URL may name a foreign upload" allowance. Unknown pairs are
 * NOT exempt: the strict rule is the default.
 */
export function allowsSharedUploads(
  controllerName: string | undefined,
  handlerName: string | undefined,
): boolean {
  return isNamedIn(SHARED_UPLOAD_HANDLERS, controllerName, handlerName);
}

/** Whether this controller+handler pair may carry a scene-scoped key.
 *  Unknown pairs may not. */
export function allowsStudioSceneScopedKeys(
  controllerName: string | undefined,
  handlerName: string | undefined,
): boolean {
  return isNamedIn(
    STUDIO_SCENE_SCOPED_KEY_HANDLERS,
    controllerName,
    handlerName,
  );
}

/** Whether this controller+handler pair may carry a landing-scoped key.
 *  Unknown pairs may not. */
export function allowsStudioLandingScopedKeys(
  controllerName: string | undefined,
  handlerName: string | undefined,
): boolean {
  return isNamedIn(
    STUDIO_LANDING_SCOPED_KEY_HANDLERS,
    controllerName,
    handlerName,
  );
}

/** Whether this controller+handler pair may carry a VJ key. Unknown pairs
 *  may not. */
export function allowsVjKeys(
  controllerName: string | undefined,
  handlerName: string | undefined,
): boolean {
  return isNamedIn(VJ_KEY_HANDLERS, controllerName, handlerName);
}

/** Whether this controller+handler pair may carry a persona-scoped key.
 *  Unknown pairs may not. */
export function allowsPersonaScopedKeys(
  controllerName: string | undefined,
  handlerName: string | undefined,
): boolean {
  return isNamedIn(PERSONA_SCOPED_KEY_HANDLERS, controllerName, handlerName);
}
