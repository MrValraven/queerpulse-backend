import { NotificationType } from '../entities/notification.entity';
import { kind, type NotificationKindSpec } from './notification-kind-spec';

export const PLATFORM_KINDS = {
  // --- Reports and appeals --------------------------------------------------
  [NotificationType.ReportResolved]: kind({
    delivery: 'always:safety',
  }),
  [NotificationType.AppealResolved]: kind({
    delivery: 'always:safety',
  }),
  [NotificationType.RoadmapStatus]: kind({
    delivery: 'always:decision',
  }),
  [NotificationType.ModerationOutcome]: kind({
    delivery: 'always:safety',
    // `actionId` (ENG-480) is the `mod_audit_logs` row id of the decision, so
    // the bell can open the appeal form on that exact decision. It is the
    // recipient's own sanction, which `POST /appeals` already accepts by id
    // only when the row names them, so it discloses nothing new.
    clientPayloadKeys: ['action', 'note', 'actionId'],
  }),
  [NotificationType.ConcernUpdate]: kind({
    delivery: 'always:safety',
    clientPayloadKeys: ['status', 'category'],
  }),
  [NotificationType.IntakeReviewed]: kind({
    // The outcome of any non-concern intake form the member filled in, split off
    // from `ConcernUpdate` so the copy names the form and stops calling
    // everything a concern. Same reasoning as `ConcernUpdate`: a decision on
    // something you personally sent in is always delivered.
    delivery: 'always:decision',
    // The outcome of a non-concern intake form, read back to the member. Only
    // `status` (the terminal outcome the copy branches on) and `kind` (the
    // FORM's own name, a closed vocabulary from `INTAKE_KINDS`, which the copy
    // turns into "your playlist submission"). Everything the member actually
    // typed lives in the submission's opaque `payload` jsonb and appears in no
    // entry here, so none of it can reach the bell.
    clientPayloadKeys: ['status', 'kind'],
  }),
  [NotificationType.VerificationUpdate]: kind({
    delivery: 'always:lifecycle',
    clientPayloadKeys: [
      'fromLevel',
      'toLevel',
      'requestedLevel',
      'decision',
      'reason',
    ],
  }),
  [NotificationType.ReportFiled]: kind({
    delivery: 'always:safety',
    // Staff duty mail on a newly filed report (TS-04). The write sites
    // restrict recipients to platform `Moderator`/`Admin` and to a
    // community's own owner/co-owners/mods, so these keys never reach an
    // ordinary member.
    //
    // `severity` is what the bell keys its urgent presentation off (the
    // 1-hour outing/doxxing SLA), `reasonCode` is the server-derived taxonomy
    // code the queue filters on, and `subjectType` says what kind of thing was
    // reported. `reportId` rides along so a future queue deep-link can select
    // the row.
    //
    // What is absent matters as much: the reporter's id appears in NO payload
    // (the bell never names who filed, anonymously or not) and the reporter's
    // free-text `detail` appears in none either. Both live behind the
    // moderation queue's own authentication, which is where a responder reads
    // them.
    clientPayloadKeys: ['reportId', 'severity', 'reasonCode', 'subjectType'],
  }),
  [NotificationType.CommunityReportFiled]: kind({
    delivery: 'always:safety',
    // Same fields plus the community's own public name for the copy;
    // `communitySlug` already rides along in `COMMON_PAYLOAD_KEYS` and is what
    // the mod-tools deep link is built from.
    clientPayloadKeys: [
      'reportId',
      'severity',
      'reasonCode',
      'subjectType',
      'communityName',
    ],
  }),

  // --- Account security and lifecycle ---------------------------------------
  [NotificationType.SecurityNewSignIn]: kind({
    delivery: 'always:safety',
    // The new-device sign-in alert (ID-06). Both fields are the copy's
    // interpolation tokens: the coarse server-composed device name, never the
    // raw User-Agent, and the ISO instant the frontend formats in the member's
    // own language. Without this entry the alert reaches the bell reading "a
    // device we don't recognise, recently", which is the fallback wording for a
    // broken payload, where an answerable alert belongs. `familyId` stays off
    // the wire: the deep link to /account/sessions needs no id, and a session
    // identifier is not something a bell payload has to carry.
    clientPayloadKeys: ['deviceLabel', 'signedInAt'],
    // A sign-in from a device the member has not used before (ID-06).
    // No `NotificationPreferenceCategory` gate, deliberately: the member's
    // own switch (`member_preferences.login_alerts_enabled`) is enforced at
    // the EMIT site in `AuthService.issueTokens`, so this row exists only
    // because they asked to hear about it. Gating it a second time here
    // would mean a content-volume category could silence a security alert.
    /**
     * "A new device signed in to your account" (ID-06).
     *
     * THE ONE SENDER THAT DOES NOT SPLIT BY PREVIEW PREFERENCE, and the reason
     * is that there is nothing to split: this copy is already the generic copy
     * (`GENERIC_PUSH_COPY.newSignIn`). It goes through `sendGenericByLanguage`
     * so the plain fields iOS prints are in the member's stored language
     * (PRD-325). It names no member, carries no actor, no avatar and no image,
     * so hiding previews would replace one non-identifying sentence with a
     * vaguer one and cost the member the single fact that makes the
     * notification worth unlocking for.
     *
     * THE DEVICE LABEL IS DELIBERATELY ABSENT from the body. "Safari on iPhone"
     * is right on the in-app row and on `/account/sessions`, where the member is
     * already looking at their own account. On a lock screen it is a detail a
     * bystander can read, and it changes nothing about what the member does next:
     * they open the app either way. The label is in the notification payload and
     * on the sessions page, one tap away.
     *
     * Deep-links to `/account/sessions`, the one place the member can end the
     * session they do not recognise.
     *
     * ENG-228. The body key is one the service-worker catalog
     * (`pushMessages.ts`) actually holds; the old `notifications:` key lived
     * only in the app catalogs, so the worker could never localise this body.
     * Its keys live in `push-copy-extra.ts`.
     */
    push: { copy: {}, sendMode: 'genericNewSignIn', render: () => null },
  }),
  [NotificationType.AccountExportReady]: kind({
    delivery: 'always:lifecycle',
  }),
  [NotificationType.AccountDeletionFinalWarning]: kind({
    delivery: 'always:lifecycle',
    // The countdown on a scheduled account deletion. `daysRemaining` is a
    // NUMBER and the copy is CLDR-pluralised on it, so without this entry the
    // row would forward no count and fall back to the vague flat string.
    clientPayloadKeys: ['daysRemaining'],
  }),
  [NotificationType.DsarResolved]: kind({
    // An operator's decision on a statutory data right. It carries the member's
    // own case reference and there is no other channel it arrives on, so it is
    // not something a volume control may swallow.
    delivery: 'always:lifecycle',
    // The outcome of a data-subject request. `reference` is the member's OWN
    // case number, already shown to them on the data-request page when they
    // filed, and it is the only thing that tells one request from another. The
    // request's scope, its free-text detail and any operator note stay off this
    // wire: they are read behind the member's own authentication.
    clientPayloadKeys: ['status', 'reference'],
  }),
  [NotificationType.CardExpiring]: kind({
    // A membership card thirty days from expiry (SUS-07). Time-bounded and
    // irreversible if missed in the plainest sense this list has: miss it and
    // the card stops working at a door, in front of people. It arrives once per
    // term, so there is no volume for a switch to control.
    delivery: 'always:lifecycle',
    // The countdown on a membership card about to expire (SUS-07).
    // `daysRemaining` is a NUMBER the copy is CLDR-pluralised on, `communityName`
    // names the issuer, and `canSelfRenew` decides between "renew it here" and
    // "your community issues the new one"; without it the bell would offer an
    // action the member's programme does not allow. The card's serial and its
    // scannable token stay off this wire: a notification payload is the wrong
    // place for a credential, and the member reads both on /account/cards under
    // their own authentication. `communitySlug` rides in COMMON_PAYLOAD_KEYS.
    clientPayloadKeys: ['communityName', 'daysRemaining', 'canSelfRenew'],
  }),

  // --- Staff duty mail ------------------------------------------------------
  [NotificationType.ModerationQueueAlert]: kind({
    // A moderation queue crossing its warning or critical threshold, and its
    // recovery notice (TS-04). Reaches platform `moderator`/`admin` accounts
    // only (a member can never receive one), and it is duty mail about the
    // platform's own published review windows. A volume control that could
    // silence it would defeat the only thing it exists to do, and the alert is
    // already deduplicated at source (one per queue per state change, where an
    // hourly tick sends none), so there is no volume here for a switch to
    // control.
    delivery: 'always:safety',
    // Staff duty mail on a moderation queue crossing a threshold (TS-04). The
    // write site is a cron whose recipient list is a `moderator`/`admin` role
    // query, so these keys never reach an ordinary member.
    //
    // All five are the copy's interpolation tokens: `queue` is the stable
    // `ModerationQueueKey` the client keys its own label off, `severity`
    // (`ok | warning | critical`) is what the copy and the bell's urgent
    // presentation branch on, and `depth`/`overdueCount`/`oldestItemHours` are
    // the three numbers that say what kind of trouble the queue is in.
    // `oldestItemHours` and `overdueCount` are NUMBERS, so the client can
    // CLDR-pluralise on them.
    //
    // What is absent: nothing about any individual moderator, and nothing
    // about any individual item in the queue. This alert is about a QUEUE, and
    // the row that made it deep is read behind the moderation console's own
    // authentication.
    clientPayloadKeys: [
      'queue',
      'severity',
      'depth',
      'overdueCount',
      'oldestItemHours',
    ],
  }),
  [NotificationType.BanEvasionEscalationRaised]: kind({
    // A community moderator handing platform staff a ban-evasion question
    // (PRD-31). Reaches platform `moderator`/`admin` accounts only (a member
    // can never receive one), and it is duty mail on a question somebody asked
    // the platform: a volume control that could silence it would put the case
    // back where it started, findable only by whoever happens to open the
    // queue. It arrives at most once per open escalation, so there is no volume
    // here for a switch to control.
    delivery: 'always:safety',
    // A community moderator handing platform staff a ban-evasion question
    // (PRD-31). The write site's recipient list is a `moderator`/`admin` role
    // query, so these keys never reach an ordinary member. `communityName` is
    // the copy's only interpolation token and `escalationId` lets the console
    // select the row; `communitySlug` and `source` ride in
    // `COMMON_PAYLOAD_KEYS`.
    //
    // What is absent is the point of the whole feature: NOTHING about the
    // applicant (no id, no name, no slug, no assessment, no tier, no score) and
    // nothing about the escalating moderator, including their free-text note.
    // Staff read all of that on `/admin/ban-evasion`, behind that console's own
    // authentication, one click from this row.
    clientPayloadKeys: ['escalationId', 'communityName'],
  }),
  [NotificationType.BanEvasionEscalationResolved]: kind({
    // Staff closing the ban-evasion escalation this moderator raised (PRD-31).
    // It answers a question they asked by hand, one per escalation, and there
    // is no other channel it arrives on: reopening the community's own
    // escalation list is the only way to notice otherwise. It carries the fact
    // of the closure and nothing about what staff found, so there is nothing
    // here a member would want turned down.
    delivery: 'always:decision',
    // Staff closing that escalation, sent to the moderator who raised it and to
    // nobody else (PRD-31).
    //
    // EVERY KEY HERE IS SOMETHING THIS RECIPIENT ALREADY HOLDS from
    // `GET /communities/:slug/join-requests/escalations`, which is the test any
    // future addition has to pass. Absent, and never to be added: the
    // `resolutionNote`, the resolving staff member, the resolution timestamp,
    // and any part of the assessment (tier, score, matched signals). That is a
    // cross-community judgement, and this recipient is exactly the person
    // `CommunityBanEvasionFlagDTO` withholds it from. Widening this entry would
    // hand it to them through the bell.
    clientPayloadKeys: ['escalationId', 'joinRequestId', 'communityName'],
  }),

  // --- Submissions and reviews ----------------------------------------------
  [NotificationType.SubmissionDecided]: kind({
    // The outcome of a partner application, a swap proposal or a resource
    // suggestion (PRD-48), routed through `SubmissionDecisionNotifier`. Group 4
    // in the plainest form this list has: a person weighed something the member
    // sent in and said yes or no. None of the three intakes has a member-facing
    // tracker page and QueerPulse sends no email, so the bell is the entire
    // channel, and it arrives once per submission.
    delivery: 'always:decision',
    // --- The shared submission-decision row (PRD-48) ---
    //
    // `kind` and `outcome` are the two discriminators the client branches its
    // copy on: which intake this was (`SubmissionKind`) and how it ended
    // (`SubmissionOutcome`). Both are closed, code-defined vocabularies from
    // `src/submissions/submission-kinds.ts`, never free text.
    //
    // `subjectLabel` is the submission's own headline read back to the member,
    // so the row says WHICH submission: the same class of field as
    // `StorySubmissionDecided`'s `workingTitle` and
    // `ReadingGroupProposalDecided`'s `book`. Without it a member with two
    // pending suggestions cannot tell which one was answered.
    //
    // `reviewNote` IS FORWARDED, and that was the judgement call on this entry.
    // It is REVIEWER-authored prose written TO this recipient, the same class of
    // value `WriterApplicationApproved`'s `reviewNote`, `CommunityBanned`'s
    // `reason` and all four LOC-19 queues' `reason` already forward, and never
    // member-authored content. It is forwarded because the note is the
    // SUBSTANCE of the answer and the member should be able to read it wherever
    // the answer reaches them. All three kinds also carry the same note on the
    // member's own submissions index at `/account/submissions`; carrying it in
    // both costs nothing and means the row is complete on its own, which spares
    // the member the reasonless refusal PRD-48 exists to stop.
    // `StorySubmissionDecided` is the counter-precedent and withholds its note
    // because that note genuinely belongs somewhere else: a full editorial
    // critique is a document, too long for a notification line. That is why the
    // choice is per-kind on
    // `SUBMISSION_KIND_NOTIFICATION.isReviewNoteDelivered` and is not settled
    // once here.
    //
    // Nothing the member themself wrote into the submission body rides along:
    // their application text, their proposal message, the URL and description
    // on a suggested resource. All of it stays in the intake's own row.
    clientPayloadKeys: ['kind', 'outcome', 'subjectLabel', 'reviewNote'],
  }),
  [NotificationType.ReviewReplied]: kind({
    // The subject of a review the member wrote has answered it in public
    // (PRD-47): a business owner, an employer, a housing lister. Group 4 read
    // one step wider, because what the member asked for here was to be heard,
    // a wider ask than a decision, and this is the answer.
    //
    // It arrives AT MOST ONCE PER REVIEW. Every emit site fires on the first
    // reply only and stays silent on an edit, because a reply is overwritten in
    // place and notifying per save would let the subject of a review ring the
    // reviewer's bell as often as they cared to retype it. So there is no
    // volume here for a switch to control, and the reviewer is the less
    // powerful party in the exchange: the platform owes them the one answer.
    delivery: 'always:decision',
    // PRD-48. The SUBJECT of a review who publicly answered it: the business
    // owner, the employer, the housing lister. Listed here (and `SubmissionDecided`
    // deliberately is not) because this is one member answering another member in
    // public, so it is member-driven and has to sit behind the same block/mute
    // gate `ListingReview` sits behind. The actor is CONDITIONAL: a
    // MODERATOR-written reply omits `actorId` from the payload entirely, because
    // staff are never named on a public page, and on the business
    // directory so does a CO-MANAGER's reply and an owner whose public page does
    // not link their profile. Those rows yield `null` here and read as the
    // platform speaking. The block/mute gate is unaffected in every case: the
    // notifier passes the real replier as `create`'s `actorId` argument through
    // its separate `blockGateActorId` field.
    actorKey: 'actorId',
    // The subject of a review answering it in public (PRD-48). `subjectLabel`
    // is the reviewed thing's own PUBLIC name (the business, the employer, the
    // home), so the row can say which review was answered; the deep link is
    // built from `source` plus a slug, both in `COMMON_PAYLOAD_KEYS`.
    //
    // THE REPLY TEXT IS DELIBERATELY ABSENT, and no future writer may add it.
    // It is subject-authored prose, and it is already published on the page one
    // click away. The member's own review text is absent for the stronger reason
    // that this allowlist carries no member-authored content at all.
    clientPayloadKeys: ['subjectLabel'],
    // `SubmissionDecided` and `ReviewReplied` are both IN-APP ONLY, on
    // purpose: neither has a push, so neither buzzes a phone (PRD-47/48).
    //
    // The push whitelist is not "everything unmutable". Every other decision on
    // something a member sent in is already bell-only: `intake_reviewed`,
    // `writer_application_approved`/`_declined`, `volunteer_application_decided`,
    // `listing_claim_approved`/`_declined`, `join_request_approved`/`_declined`,
    // both changemaker nomination outcomes and `listing_approved`. The four LOC-19
    // queues and `housing_listing_decision` that DO push are the minority, and they
    // push because each unblocks something a member is waiting on to act.
    //
    // `review_replied` has a second reason on top of that one. A push is the
    // subject of a review buzzing the phone of the person who reviewed them, which
    // is the more powerful party reaching the less powerful one on their lock
    // screen. A bell row they find when they next look says the same thing without
    // the reach, and the reply is public on the page either way.
    //
    // Changing this is a `push` entry on the kind; it is written down here so
    // the omission reads as a decision and never as something nobody got to.
  }),
  [NotificationType.AdminQueueItem]: kind({
    // An item landing in an admin review queue (one value for all thirty-one
    // queues; see `notification.entity.ts`). It is staff duty mail with no
    // member-facing switch: a member can never receive one, so there is no
    // volume here for a switch to control.
    delivery: 'always:safety',
    // The queue this row is about, and nothing else. `source` rides in
    // COMMON_PAYLOAD_KEYS and is what the deep link is built from.
    //
    // `itemId` is stored on the row for correlation and is deliberately NOT
    // forwarded: the bell links to the QUEUE, and the item that landed is read
    // behind the console's own authentication. This is the same line
    // `ModerationQueueAlert` draws, for the same reason.
    clientPayloadKeys: ['queue'],
    // An admin queue's arrivals collapse onto the QUEUE.
    //
    // This is the one always-delivered type that bundles, which the
    // `bundleKeyFor` docstring otherwise rules out. The reason that rule holds
    // elsewhere is that an outcome (a ban, a decision, a security alert) has
    // no shared subject to collapse onto: each is its own distinct fact. A
    // queue does have one, and it is the queue itself. A second arrival in the
    // same queue says only "there are more", which is exactly what a bundle is
    // for. Twelve invite requests then read as one row, and once the row is
    // read the next arrival opens a fresh one.
    bundleOn: ['queue'],
  }),
  [NotificationType.ReportReceived]: kind({
    // PRD-289. The reporter's receipt on filing. Always delivered for the same
    // reason `ReportResolved` is: it is the platform's own word about a case
    // the member opened, and it is the only in-app record they hold until a
    // moderator closes it (up to 7 days at the low severity band). A volume
    // control that could silence it would recreate the silence this row exists
    // to end.
    delivery: 'always:safety',
    // PRD-289. The reporter's OWN receipt for the report they just filed, so
    // the bell can name the case and say more than a bare "we got it".
    // `reference` is the human-friendly code `formatReportReference` builds,
    // which is the one string a reporter can quote back; `subjectType` and
    // `severity` let the copy say what was reported and which review window it
    // fell into.
    //
    // This is a strip-by-default boundary: a type absent from this map forwards
    // only `COMMON_PAYLOAD_KEYS`, silently, with no type error. So the entry is
    // required for the copy to interpolate at all.
    //
    // `reasonCode` is deliberately absent, unlike `ReportFiled`. A responder
    // needs it to triage; the reporter chose it and re-stating their own
    // accusation in a bell row is not a receipt.
    clientPayloadKeys: ['reportId', 'reference', 'subjectType', 'severity'],
  }),
  [NotificationType.LeadAssigned]: kind({
    // A lead handed to this staff member by somebody else. Staff duty mail a
    // member can never receive: a switch that silenced it would leave a lead
    // with nobody following it up. One per assignment.
    delivery: 'always:safety',
    // The staff member who made the assignment. The emit site passes no
    // `actorId` argument to `create`, so a mute never silences it.
    actorKey: 'assignedById',
    // The deep link's lead id and nothing else. `assignedById` stays server
    // side and travels as `actor`.
    clientPayloadKeys: ['leadId'],
  }),
  [NotificationType.CulturalTaskAssigned]: kind({
    // A Cultural Production task, or a guide batch of them, handed to this
    // staff member by somebody else. Staff duty mail a member can never
    // receive: a switch that silenced it would leave a task with nobody
    // knowing it was theirs. One per assignment, or one per person for a guide
    // batch.
    delivery: 'always:safety',
    // The staff member who assigned the task or the guide batch. The emit site
    // passes no `actorId` argument to `create`, so a mute never silences either.
    actorKey: 'assignedById',
    // The deep link's ids and the title the row names, shown to staff only.
    // `assignedById` stays server side and travels as `actor`.
    clientPayloadKeys: ['taskId', 'taskTitle'],
  }),
  [NotificationType.CulturalTaskBatchAssigned]: kind({
    delivery: 'always:safety',
    actorKey: 'assignedById',
    clientPayloadKeys: ['guideId', 'guideTitle', 'taskCount'],
  }),
} satisfies Partial<Record<NotificationType, NotificationKindSpec>>;
