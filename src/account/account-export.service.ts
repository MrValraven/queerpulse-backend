import { Inject, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import {
  DATA_EXPORT_CONTRIBUTORS,
  DataExportContribution,
  ExportedTable,
} from './data-export-contributor';
import { MEDIA_ZIP_ONLY_NOTE } from './export-media';
import {
  attachMessageMediaPaths,
  buildOwnMessagesExport,
  buildReportedConversationsExport,
  isOwnMessageListTruncated,
  isReportedConversationListTruncated,
  OWN_MESSAGES_EXPORT_CAP,
  REPORTED_CONVERSATION_MESSAGES_EXPORT_CAP,
  REPORTED_CONVERSATION_TOTAL_MESSAGES_EXPORT_CAP,
  REPORTED_CONVERSATIONS_EXPORT_CAP,
} from './message-export';
import { Connection } from '../connections/entities/connection.entity';
import { EventRsvp } from '../events/entities/event-rsvp.entity';
import { IdentitiesService } from '../identities/identities.service';
import { Event } from '../events/entities/event.entity';
import { ForumPost } from '../forum/entities/forum-post.entity';
import { ForumThread } from '../forum/entities/forum-thread.entity';
import {
  LandingFeature,
  LandingMemberCopy,
  LandingSection,
} from '../landing/entities/landing-feature.entity';
import { Message } from '../messaging/entities/message.entity';
import { ConversationParticipant } from '../messaging/entities/conversation-participant.entity';
import { Conversation } from '../messaging/entities/conversation.entity';
import { Activity } from '../profiles/entities/activity.entity';
import { Profile } from '../users/entities/profile.entity';
import { User } from '../users/entities/user.entity';
import { Vouch } from '../vouch/entities/vouch.entity';

/**
 * The member-keyed tables each core section exports, keyed by archive key.
 * The seven core sections are built inline below and carry no
 * `@ExportContributor` mark, so the coverage tripwire
 * (`data-export-coverage.spec.ts`) reads their tables from here.
 */
export const CORE_EXPORT_COVERS = {
  profile: [User, Profile, LandingFeature],
  messages: [Message, ConversationParticipant],
  reportedConversations: [Conversation, ConversationParticipant, Message],
  posts: [ForumThread, ForumPost],
  events: [Event, EventRsvp],
  connections: [Connection, Vouch],
  activity: [Activity],
} satisfies Record<string, readonly ExportedTable[]>;

/**
 * The Art. 20 archive builder behind `POST /account/export`.
 *
 * Top-level key names are NOT free choice — they are the contract the frontend
 * already ships against. `useExportFlow.ts`'s `buildDemoArchive` produces the
 * demo-mode archive users can download today, and live mode has to be
 * recognisably the same document. Two of the keys deliberately differ from the
 * category id that requests them:
 *
 *   category id     -> archive key
 *   `profile`       -> `profile`
 *   `messages`      -> `messages`
 *   `forumPosts`    -> `posts`      (not `forumPosts`)
 *   `events`        -> `events`
 *   `connections`   -> `connections`
 *   `activityLog`   -> `activity`   (not `activityLog`)
 *
 * A category the caller did not ask for is omitted entirely (the demo archive
 * sets it `undefined`, which `JSON.stringify` drops — same observable result).
 */
@Injectable()
export class AccountExportService {
  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(Profile) private readonly profiles: Repository<Profile>,
    @InjectRepository(Message) private readonly messages: Repository<Message>,
    @InjectRepository(ForumThread)
    private readonly forumThreads: Repository<ForumThread>,
    @InjectRepository(ForumPost)
    private readonly forumPosts: Repository<ForumPost>,
    @InjectRepository(Event) private readonly events: Repository<Event>,
    @InjectRepository(EventRsvp)
    private readonly rsvps: Repository<EventRsvp>,
    @InjectRepository(Connection)
    private readonly connections: Repository<Connection>,
    @InjectRepository(Vouch) private readonly vouches: Repository<Vouch>,
    @InjectRepository(Activity)
    private readonly activities: Repository<Activity>,
    // ENG-713: the member's homepage slots, read for `profile`.
    @InjectRepository(LandingFeature)
    private readonly landingFeatures: Repository<LandingFeature>,
    // Task 13f: `IdentitiesService.getByIds`/`describeIdentities`, so a
    // business mailbox thread's counterpart and sender export as the
    // business itself, whichever staff member happened to answer.
    private readonly identities: IdentitiesService,
    // Contributions for domains beyond the six core categories built directly
    // below (subprofiles, listings, housing, saved, notifications, consent).
    // Registered under DATA_EXPORT_CONTRIBUTORS in AccountModule so a new
    // domain can't be silently forgotten from the Art. 20 archive.
    @Inject(DATA_EXPORT_CONTRIBUTORS)
    private readonly extraContributors: DataExportContribution[],
  ) {}

  /**
   * The six original categories, expressed as contributions so `build` can
   * iterate ALL contributions (core + registered) through one code path. The
   * builder methods and their output are unchanged — this is the same set of
   * keys the frontend has always shipped against.
   */
  private coreContributions(): DataExportContribution[] {
    return [
      {
        category: 'profile',
        archiveKey: 'profile',
        buildContribution: (userId) => this.buildProfile(userId),
      },
      {
        category: 'messages',
        archiveKey: 'messages',
        buildContribution: (userId) =>
          buildOwnMessagesExport(
            this.messages.manager,
            userId,
            this.identities,
          ),
      },
      // PRD-370: the same category also carries the threads the member
      // reported, under their own archive key (see `message-export.ts`).
      {
        category: 'messages',
        archiveKey: 'reportedConversations',
        buildContribution: (userId) =>
          buildReportedConversationsExport(
            this.messages.manager,
            userId,
            this.identities,
          ),
      },
      {
        category: 'forumPosts',
        archiveKey: 'posts',
        buildContribution: (userId) => this.buildPosts(userId),
      },
      {
        category: 'events',
        archiveKey: 'events',
        buildContribution: (userId) => this.buildEvents(userId),
      },
      {
        category: 'connections',
        archiveKey: 'connections',
        buildContribution: (userId) => this.buildConnections(userId),
      },
      {
        category: 'activityLog',
        archiveKey: 'activity',
        buildContribution: (userId) => this.buildActivity(userId),
      },
    ];
  }

  /**
   * Every category id `build` knows how to produce — the six core ones plus
   * whatever domains registered a contribution. `AccountService.requestExport`
   * range-checks the caller's `categories` against this before building, so an
   * arbitrary string can neither be persisted on the job row nor silently
   * produce an archive with nothing in it. It is a method rather than a
   * constant because the contributor list is assembled by DI at boot.
   */
  knownCategories(): string[] {
    // De-duplicated: `messages` contributes two archive keys (PRD-370).
    return [
      ...new Set(
        [...this.coreContributions(), ...this.extraContributors].map(
          (contribution) => contribution.category,
        ),
      ),
    ];
  }

  /**
   * Build the whole archive in memory and return it for inline `jsonb` storage.
   *
   * SIZE RISK — read before adding a category. Every row for every requested
   * category is loaded into one object, JSON-serialized, and written into
   * `data_export_job.data`. For a normal member that is kilobytes. For a
   * long-tenured, heavy chat user it is unbounded: `messages` has no cap and no
   * pagination here, and Postgres will refuse a `jsonb` value over 1GB (with
   * the request having already burned that much heap on the way there). The
   * moment exports start timing out or the job table starts bloating, this is
   * the thing to move to a streamed, chunked, object-storage-backed worker —
   * not a bigger timeout.
   */
  async build(
    userId: string,
    categories: string[],
  ): Promise<Record<string, unknown>> {
    const want = new Set(categories);
    const archive: Record<string, unknown> = {
      manifest: {
        exportedAt: new Date().toISOString(),
        schemaVersion: '1.0',
        categories,
        // The one category whose bytes cannot travel in this payload. `media`
        // contributes a LISTING of the member's uploaded files; the files
        // themselves are streamed into the zip at download time, so a
        // `json`-format export carries the list and no bytes. Stated in the
        // manifest so the archive explains itself without the member having to
        // remember the wording on the request form. Only present when they
        // asked for the category — a manifest should not footnote a category
        // that is not in the archive.
        ...(want.has('media') ? { mediaNote: MEDIA_ZIP_ONLY_NOTE } : {}),
      },
    };

    // One code path over every contribution — the six core categories plus any
    // registered domain contributor. A category the caller did not request is
    // skipped (and its key omitted), exactly as before.
    for (const contribution of [
      ...this.coreContributions(),
      ...this.extraContributors,
    ]) {
      if (want.has(contribution.category)) {
        archive[contribution.archiveKey] =
          await contribution.buildContribution(userId);
      }
    }
    // PRD-370: link each own message's attachment to its file under `media/`
    // (only knowable once both contributions exist), and say in the manifest
    // which caps bound this archive. A per-conversation cut is marked on the
    // `reportedConversations` entry itself; the two whole-list ceilings can
    // only be reported here, the same way the own-message list's is.
    if (want.has('messages')) {
      attachMessageMediaPaths(archive.messages, archive.media);
      (archive.manifest as Record<string, unknown>).messages = {
        ownMessagesCap: OWN_MESSAGES_EXPORT_CAP,
        ownMessagesTruncated: isOwnMessageListTruncated(archive.messages),
        reportedConversationMessagesCap:
          REPORTED_CONVERSATION_MESSAGES_EXPORT_CAP,
        reportedConversationsCap: REPORTED_CONVERSATIONS_EXPORT_CAP,
        reportedConversationMessagesTotalCap:
          REPORTED_CONVERSATION_TOTAL_MESSAGES_EXPORT_CAP,
        reportedConversationsTruncated: isReportedConversationListTruncated(
          archive.reportedConversations,
        ),
      };
    }
    return archive;
  }

  // `profile` — the `users` row joined with its `profiles` row. `googleId` is
  // deliberately excluded: it is an identifier for *our* relationship with
  // Google, not personal data the member gave us, and echoing it back invites
  // it into places it should not be.
  private async buildProfile(
    userId: string,
  ): Promise<Record<string, unknown> | null> {
    const [user, profile, homepageFeatures] = await Promise.all([
      // `addSelect('user.email')` re-includes the `select: false` email column —
      // the member's own email is core to the data-export archive they receive.
      // ENG-495b: the inviter is joined for their id alone, so the archive
      // records who invited the member and nothing of that person's profile.
      this.users
        .createQueryBuilder('user')
        .addSelect('user.email')
        .leftJoin('user.invitedBy', 'inviter')
        .addSelect('inviter.id')
        .where('user.id = :userId', { userId })
        .getOne(),
      this.profiles.findOne({ where: { userId } }),
      this.buildHomepageFeatures(userId),
    ]);
    if (!user) {
      return null;
    }
    return {
      email: user.email,
      status: user.status,
      role: user.role,
      joinedAt: user.createdAt.toISOString(),
      activatedAt: user.activatedAt ? user.activatedAt.toISOString() : null,
      onboardedAt: user.onboardedAt ? user.onboardedAt.toISOString() : null,
      invitedByUserId: user.invitedBy ? user.invitedBy.id : null,
      ...(profile
        ? {
            name: `${profile.firstName} ${profile.lastName}`.trim(),
            firstName: profile.firstName,
            lastName: profile.lastName,
            slug: profile.slug,
            pronouns: profile.pronouns,
            pronunciation: profile.pronunciation,
            tagline: profile.tagline,
            bio: profile.bio,
            bioPt: profile.bioPt,
            location: profile.location,
            avatarUrl: profile.avatarUrl,
            visibility: profile.visibility,
            identities: profile.identities,
            discoverableIdentities: profile.discoverableIdentities,
            lookingFor: profile.lookingFor,
            notHereFor: profile.notHereFor,
            tags: profile.tags,
            openTo: profile.openTo,
            now: profile.now,
            verified: profile.verified,
            // ENG-713: the member's opt-in to being featured on the homepage.
            featuredConsent: profile.featuredConsent,
          }
        : {}),
      homepageFeatures,
    };
  }

  /**
   * ENG-713: the member's homepage member slots, found the way erasure finds
   * them (`DELETE_ERASED_MEMBER_LANDING_SLOTS_SQL`: section `member`, target
   * the member). Each carries what the homepage publishes about the member
   * (quote, subtitle, photo, framing) and when consent for the photo was
   * confirmed. The staff ids on the row (`createdBy`, `photoConsentedBy`)
   * name another person and stay out, as does `photoFramedKey`, a server
   * bookkeeping copy of the photo value.
   */
  private async buildHomepageFeatures(
    userId: string,
  ): Promise<Record<string, unknown>[]> {
    const rows = await this.landingFeatures.find({
      where: { section: LandingSection.Member, targetId: userId },
      order: { createdAt: 'ASC' },
    });
    return rows.map((row) => {
      const copy = row.copy as LandingMemberCopy;
      return {
        id: row.id,
        section: row.section,
        active: row.active,
        position: row.position,
        quote: copy.quote ?? null,
        subtitle: copy.subtitle ?? null,
        photoKey: copy.photoKey ?? null,
        photoConsentedAt: copy.photoConsentedAt ?? null,
        photoFraming: copy.photoFraming ?? null,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      };
    });
  }

  // `posts` — forum threads the member started plus every reply they wrote.
  private async buildPosts(userId: string): Promise<Record<string, unknown>[]> {
    const [threads, posts] = await Promise.all([
      this.forumThreads.find({
        where: { authorId: userId },
        order: { createdAt: 'ASC' },
      }),
      this.forumPosts.find({
        where: { authorId: userId },
        order: { createdAt: 'ASC' },
      }),
    ]);
    return [
      ...threads.map((t) => ({
        type: 'thread' as const,
        id: t.id,
        slug: t.slug,
        title: t.title,
        category: t.category,
        replyCount: t.replyCount,
        createdAt: t.createdAt.toISOString(),
      })),
      ...posts.map((p) => ({
        type: 'reply' as const,
        id: p.id,
        threadId: p.threadId,
        body: p.body,
        voteCount: p.voteCount,
        createdAt: p.createdAt.toISOString(),
      })),
    ];
  }

  // `events` — events the member hosted, plus their own RSVPs. The RSVP entries
  // carry the event's title/date so the archive stands alone rather than being
  // a list of opaque uuids the member cannot interpret.
  private async buildEvents(
    userId: string,
  ): Promise<Record<string, unknown>[]> {
    const [hosted, rsvps] = await Promise.all([
      this.events.find({
        where: { hostId: userId },
        order: { startAt: 'ASC' },
      }),
      this.rsvps.find({ where: { userId }, order: { createdAt: 'ASC' } }),
    ]);
    // One extra query for the RSVP'd events rather than N — `In([])` is a no-op
    // guard for the common "never RSVP'd" case.
    const rsvpEventIds = rsvps.map((r) => r.eventId);
    const rsvpEvents = rsvpEventIds.length
      ? await this.events.find({ where: { id: In(rsvpEventIds) } })
      : [];
    const byId = new Map(rsvpEvents.map((e) => [e.id, e]));
    return [
      ...hosted.map((e) => ({
        role: 'host' as const,
        id: e.id,
        slug: e.slug,
        title: e.title,
        description: e.description,
        startAt: e.startAt.toISOString(),
        endAt: e.endAt ? e.endAt.toISOString() : null,
        venue: e.venue,
        isOnline: e.isOnline,
        status: e.status,
      })),
      ...rsvps.map((r) => {
        const event = byId.get(r.eventId);
        return {
          role: 'attendee' as const,
          eventId: r.eventId,
          title: event?.title ?? null,
          startAt: event?.startAt.toISOString() ?? null,
          rsvp: r.status,
          waitlistPosition: r.waitlistPosition,
          respondedAt: r.createdAt.toISOString(),
        };
      }),
    ];
  }

  // `connections` — the member's connection edges (either direction) plus
  // vouches they gave and received. The counterparty is exported as an id only:
  // another member's identity is that member's personal data, not this one's.
  // An anonymous vouch the member received carries no counterparty at all
  // (SEC-136, see `toReceivedVouchExport`).
  private async buildConnections(
    userId: string,
  ): Promise<Record<string, unknown>[]> {
    const [asRequester, asAddressee, given, received] = await Promise.all([
      this.connections.find({ where: { requesterId: userId } }),
      this.connections.find({ where: { addresseeId: userId } }),
      this.vouches.find({ where: { voucherId: userId } }),
      this.vouches.find({ where: { voucheeId: userId } }),
    ]);
    return [
      ...[...asRequester, ...asAddressee].map((c) => ({
        type: 'connection' as const,
        id: c.id,
        direction:
          c.requesterId === userId ? ('sent' as const) : ('received' as const),
        counterpartyId:
          c.requesterId === userId ? c.addresseeId : c.requesterId,
        status: c.status,
        requestMessage: c.requestMessage,
        requestReason: c.requestReason,
        createdAt: c.createdAt.toISOString(),
        respondedAt: c.respondedAt ? c.respondedAt.toISOString() : null,
      })),
      ...given.map((v) => ({
        type: 'vouch' as const,
        direction: 'given' as const,
        id: v.id,
        counterpartyId: v.voucheeId,
        note: v.note,
        relationships: v.relationships,
        anonymous: v.anonymous,
        createdAt: v.createdAt.toISOString(),
      })),
      ...received.map((v) => toReceivedVouchExport(v)),
    ];
  }

  // `activity` — the member's own activity feed rows.
  private async buildActivity(
    userId: string,
  ): Promise<Record<string, unknown>[]> {
    const rows = await this.activities.find({
      where: { userId },
      order: { occurredAt: 'ASC' },
    });
    return rows.map((a) => ({
      id: a.id,
      kind: a.kind,
      title: a.title,
      sub: a.sub,
      link: a.toLink,
      occurredAt: a.occurredAt.toISOString(),
    }));
  }
}

/**
 * SEC-136: one vouch the member received, as the archive carries it.
 *
 * An anonymous vouch shields the voucher from the vouchee on every surface
 * (`VouchService.listVouchers` emits it with empty identity fields,
 * `getVouchDirections` drops it, the bell payload omits `voucherId`). The
 * archive goes to the vouchee, so it keeps that promise: no voucher id, and no
 * vouch row id either, since the row id is a key into the `vouches` table that
 * names the voucher and nothing else in the archive needs it. What the vouchee
 * is shown in the app stays: the note (written knowing it would show
 * unsigned), the relationships and the date. A named vouch exports the
 * voucher's id as before, because the vouchee is shown who gave it.
 */
export function toReceivedVouchExport(vouch: Vouch): Record<string, unknown> {
  return {
    type: 'vouch' as const,
    direction: 'received' as const,
    id: vouch.anonymous ? null : vouch.id,
    counterpartyId: vouch.anonymous ? null : vouch.voucherId,
    note: vouch.note,
    relationships: vouch.relationships,
    anonymous: vouch.anonymous,
    createdAt: vouch.createdAt.toISOString(),
  };
}
