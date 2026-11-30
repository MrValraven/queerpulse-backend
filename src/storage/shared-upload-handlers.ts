/**
 * The ENUMERATED exemption list for `StorageKeyOwnershipInterceptor`'s
 * foreign-upload check.
 *
 * BACKGROUND. A storage key embeds the id of whoever presigned the upload
 * (`<prefix>/<ownerUserId>/<uuid><ext>`), and the interceptor rejects a write
 * body that references a key belonging to somebody else. That rule used to be
 * skipped entirely whenever the value arrived as the resolved
 * `<apiBaseUrl>/files/<key>` URL, on the theory that such a URL is
 * "server-issued" and therefore trusted. It is not: that URL is exactly what
 * every `<img src>` on every page carries, so any member could copy another
 * member's avatar URL out of the DOM and PATCH it onto their own profile
 * (impersonation), and a later replace/clear of that field would delete the
 * victim's object from the bucket. The check now runs on both forms.
 *
 * WHY THIS LIST EXISTS. Some entities are edited by more than one member
 * (a community by any of its moderators, an event by its cohosts, a group
 * chat by its admins, a co-owned persona by its collaborators, the magazine
 * desk by any editor). Their edit forms are seeded with the CURRENTLY STORED
 * image, which a DIFFERENT member may have uploaded, and re-send it verbatim
 * on save. Under a blanket rule that save would 403 even though nothing about
 * the image changed.
 *
 * WHAT THE EXEMPTION ACTUALLY GRANTS. For a handler listed here — and only for
 * a value that arrived in the resolved `/files/<key>` URL form, never a bare
 * key — a foreign key is normalised and passed through instead of rejected.
 * That is the PRE-EXISTING behaviour, preserved narrowly rather than globally,
 * so the fleet-wide impersonation vector (`PATCH /profiles/me` with someone
 * else's avatar, work-item images, listing photos, community posts, DM
 * attachments, …) is closed today.
 *
 * THE INTENDED END STATE, per handler on this list: the SERVICE compares each
 * incoming image value against the entity's currently stored value and allows
 * a foreign key only when it is UNCHANGED, then the handler comes off this
 * list. `SubprofilesService.update`/`replaceSection` already do this (see
 * `assertNoForeignUploadIntroduced`); the rest are follow-ups owned by their
 * own modules.
 *
 * ADDING AN ENTRY IS A SECURITY DECISION. Only a genuinely multi-editor entity
 * belongs here, and only until its service does the unchanged-value check.
 * Entries are `${ControllerClassName}.${handlerMethodName}` — the interceptor
 * reads both off the `ExecutionContext`, so a renamed controller/handler
 * silently falls back to the STRICT rule (fail-closed) rather than to the
 * exemption.
 */
export const SHARED_UPLOAD_HANDLERS: ReadonlySet<string> = new Set([
  // Co-owned personas — paired with the service-side unchanged-value check.
  'SubprofilesController.update',
  'SubprofilesController.replaceSection',
  // Community cover: every owner/moderator edits the same community.
  'CommunitiesController.update',
  // Event cover: cohosts edit the same event.
  'EventsController.update',
  // Pulse Live question images: co-hosts edit the same quiz. Paired with the service-side unchanged-value check in QuizshowQuizService.
  'QuizshowEventController.replaceQuiz',
  // Pulse Live game: a game imported from an event keeps question images a co-host uploaded; paired with the same service-side unchanged-value check.
  'QuizshowGamesController.replaceGame',
  // Pulse Live templates: any staff member re-saves images another staff member uploaded. Paired with the service-side unchanged-value check in QuizshowTemplatesService.
  'AdminQuizshowTemplatesController.replaceTemplate',
  // Group-chat photo: any owner/admin of the group edits the same conversation.
  'ConversationsController.update',
  // Business listing photos: claimed listings have more than one editor.
  'ListingsController.update',
  // A listing the platform holds: admins re-save the photos its suggester
  // uploaded. Paired with the same service-side unchanged-value check.
  'AdminListingsController.update',
  // Listing photo positions: the owner, the co-managers and admins frame photos
  // any of them uploaded. Paired with the service check that every named image
  // is already in the listing's gallery (`ListingsService.savePhotoFraming`).
  'ListingsController.updatePhotoFraming',
  'AdminListingsController.updatePhotoFraming',
  // Housing listing gallery: co-listers edit the same listing.
  'HousingListingsController.update',
  // Company logo/work images: co-managed company pages.
  'CompaniesController.update',
  // Staff-curated shared libraries — any moderator/admin edits any row, and
  // the images were uploaded by whichever staffer happened to source them.
  'AdminLandlordsController.create',
  'AdminLandlordsController.update',
  'AdminChangemakersController.create',
  'AdminChangemakersController.update',
  // Cinema v1: any maintainer edits any film, collection or caption track;
  // paired with `assertNoForeignUploadIntroduced` in the admin services.
  'AdminCinemaTitlesController.create',
  'AdminCinemaTitlesController.update',
  'AdminCinemaTitlePartsController.createCaptionTrack',
  'AdminCinemaTitlePartsController.replaceCaptionFile',
  'AdminCinemaCollectionsController.create',
  'AdminCinemaCollectionsController.update',
  // Studio discovery scenes: any moderator or admin edits any scene. Paired
  // with the service-side unchanged-value check in AdminStudioScenesService.
  'AdminStudioScenesController.create',
  'AdminStudioScenesController.update',
  'AdminBotsController.updateBotProfile',
  'AdminBotsController.replaceBotWork',
  // Magazine desk — any `magazine_editor` edits any piece/issue/deck.
  'AdminMagazineIssuesController.updateCover',
  'AdminMagazineDecksController.create',
  'AdminMagazineDecksController.update',
  'AdminMagazinePiecesController.updateArticleDraft',
]);

/**
 * Whether this controller+handler pair keeps the legacy "a resolved
 * `/files/<key>` URL may name a foreign upload" allowance. Unknown pairs are
 * NOT exempt — the strict rule is the default.
 */
export function allowsSharedUploads(
  controllerName: string | undefined,
  handlerName: string | undefined,
): boolean {
  if (!controllerName || !handlerName) {
    return false;
  }
  return SHARED_UPLOAD_HANDLERS.has(`${controllerName}.${handlerName}`);
}

/**
 * T17: the handlers that may carry a PERSONA-SCOPED key
 * (`persona/<uuid>/<uuid><ext>`) in their body.
 *
 * Such a key names no uploader, so the interceptor cannot apply its "you
 * may only reference keys you uploaded" rule to it. It refuses one
 * everywhere except the handlers below, each of which makes the decision
 * itself:
 * - The two persona editor writes re-send the persona's stored images on
 *   every save, and a persona copied from another one sends that persona's
 *   images. `SubprofilesService` allows a persona-scoped key only when the
 *   persona already stores it or the requester co-owns the persona the key
 *   belongs to (`assertNoForeignUploadIntroducedForPersona`), and saves the
 *   second kind as a fresh copy of its own.
 * - `UploadsController.saveCrop` reframes a persona image. The controller
 *   checks the requester co-owns the key's persona
 *   (`PersonaImageKeysService.isMemberOfKeyPersona`) before it saves.
 * - `MyMediaController.remove` deletes one of the caller's own uploads.
 *   `MyMediaService.deleteMine` accepts a persona-scoped key only when its
 *   registry row names the caller as the uploader, and only once nothing
 *   references it.
 * - `StudioReleasesController.update` (Studio v1) re-sends a release's stored
 *   cover, which is always persona-scoped. `StudioReleasesService` keeps it
 *   when it is the stored value, and otherwise allows a persona-scoped key
 *   only when the requester co-owns the persona it is registered to
 *   (`assertNoForeignUploadIntroducedForPersona`), then copies it to a key of
 *   the release's own persona.
 * - `PersonaPostsController.create` and `PersonaPostEditsController.update`
 *   (Studio v3 persona posts) may carry the post's stored photo or a photo
 *   of the persona. `SubprofilePostsService` keeps the stored value, and
 *   otherwise accepts a persona-scoped key only when it is registered to
 *   the post's own persona, then copies it to a fresh key of that persona.
 *
 * A new handler belongs here only with a check of the same strength.
 */
export const PERSONA_SCOPED_KEY_HANDLERS: ReadonlySet<string> = new Set([
  'SubprofilesController.update',
  'SubprofilesController.replaceSection',
  'UploadsController.saveCrop',
  'MyMediaController.remove',
  'StudioReleasesController.update',
  'PersonaPostsController.create',
  'PersonaPostEditsController.update',
]);

/**
 * Studio discovery: the handlers that may carry a SCENE-SCOPED key
 * (`studio-scene/<uuid>/<uuid><ext>`) in their body. Such a key names no
 * uploader. A scene update re-sends the scene's stored cover, and
 * `AdminStudioScenesService` keeps it only when it is that scene's stored
 * value (`assertNoForeignUploadIntroduced`).
 */
export const STUDIO_SCENE_SCOPED_KEY_HANDLERS: ReadonlySet<string> = new Set([
  'AdminStudioScenesController.update',
]);

/** Whether this controller+handler pair may carry a scene-scoped key.
 *  Unknown pairs may not. */
export function allowsStudioSceneScopedKeys(
  controllerName: string | undefined,
  handlerName: string | undefined,
): boolean {
  if (!controllerName || !handlerName) {
    return false;
  }
  return STUDIO_SCENE_SCOPED_KEY_HANDLERS.has(
    `${controllerName}.${handlerName}`,
  );
}

/**
 * Studio landing v2: the handlers that may carry a LANDING-SCOPED key
 * (`studio-landing/<uuid>/<uuid><ext>`) in their body. Such a key names no
 * uploader. A photo save re-sends the slot's stored photo, and
 * `AdminStudioLandingPhotosService` keeps it only when it is that slot's
 * stored value (`assertNoForeignUploadIntroduced`).
 */
export const STUDIO_LANDING_SCOPED_KEY_HANDLERS: ReadonlySet<string> = new Set([
  'AdminStudioLandingController.putPhoto',
]);

/** Whether this controller+handler pair may carry a landing-scoped key.
 *  Unknown pairs may not. */
export function allowsStudioLandingScopedKeys(
  controllerName: string | undefined,
  handlerName: string | undefined,
): boolean {
  if (!controllerName || !handlerName) {
    return false;
  }
  return STUDIO_LANDING_SCOPED_KEY_HANDLERS.has(
    `${controllerName}.${handlerName}`,
  );
}

/** Handlers whose body may carry a VJ key (`vj-clips/...`, `vj-thumbnails/...`,
 *  `vj-previews/...`). The service checks shape, existence and magic bytes
 *  itself. `UploadsController.confirm` checks the caller's VJ access (the
 *  Admin role or the `vj_operator` grant) before it reads the object. */
export const VJ_KEY_HANDLERS: ReadonlySet<string> = new Set([
  'AdminVjController.createClip',
  'AdminVjController.setClipPreview',
  'UploadsController.confirm',
]);

/** Whether this controller+handler pair may carry a VJ key. Unknown pairs
 *  may not. */
export function allowsVjKeys(
  controllerName: string | undefined,
  handlerName: string | undefined,
): boolean {
  if (!controllerName || !handlerName) {
    return false;
  }
  return VJ_KEY_HANDLERS.has(`${controllerName}.${handlerName}`);
}

/** Whether this controller+handler pair may carry a persona-scoped key.
 *  Unknown pairs may not. */
export function allowsPersonaScopedKeys(
  controllerName: string | undefined,
  handlerName: string | undefined,
): boolean {
  if (!controllerName || !handlerName) {
    return false;
  }
  return PERSONA_SCOPED_KEY_HANDLERS.has(`${controllerName}.${handlerName}`);
}
