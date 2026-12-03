/**
 * The member-facing preference categories, one per genuinely-backed toggle row
 * in the frontend's Notifications settings pane. A category groups every
 * `NotificationType` that the same toggle should silence, so the UI stays a
 * short list of intent ("gathering invites", "replies to my threads") while the
 * write path can gate any number of concrete types behind it.
 *
 * Stored as a plain string (not a Postgres enum): adding a category is then a
 * code-only change with no `ALTER TYPE` migration, and the value never has to
 * round-trip through a DB enum the way `NotificationType` does. The DTO's
 * `@IsIn(NOTIFICATION_PREFERENCE_CATEGORIES)` is the write-time guard instead.
 */
export enum NotificationPreferenceCategory {
  /** "New gathering announced": you were invited to an event. */
  EventInvites = 'event_invites',
  /** "RSVP reminder": the lead-time reminder before an event you're attending. */
  EventReminders = 'event_reminders',
  /** "Someone RSVP'd" / "co-host invite": activity on gatherings you run. */
  EventActivity = 'event_activity',
  /**
   * "Last few spots": a gathering you saved, or said maybe to, is nearly full.
   *
   * Its own category, separate from `EventReminders`: that one is the
   * lead-time nudge before a gathering you are ALREADY attending, and this one
   * reaches people who have not decided yet. A member who wants the reminder
   * and not the scarcity nudge (or the other way round) can have exactly that.
   */
  EventCapacity = 'event_capacity',
  /**
   * "Pulse Live": the one push when an event you are going to opens its live
   * game. Push only, so the settings row shows the push switch alone. No
   * `NotificationType` maps to it: the push is sent straight by the game.
   */
  Quizshow = 'quizshow',
  /** "New message": a new direct message (delivered as push only, see below). */
  NewMessages = 'new_messages',
  /** "Connection request": someone asked to connect, or accepted your request. */
  Connections = 'connections',
  /** "Reply to a thread I'm in": forum/community replies. */
  CommunityReplies = 'community_replies',
  /** "New post in a community": ordinary posts and shared resources. */
  CommunityPosts = 'community_posts',
  /** "Community announcements": what an owner or mod marked as one. */
  CommunityAnnouncements = 'community_announcements',
  /** "Topics I follow": a new post under a topic you follow. */
  TopicFollows = 'topic_follows',
  /** "Mentions": someone @-mentioned you in a post or discussion. */
  Mentions = 'mentions',
  /** "Vouches": someone vouched for you, or for a space you own. */
  Vouches = 'vouches',
  /** "Recognition": XP, badges, endorsements, credits, new followers. */
  Recognition = 'recognition',
  /** "Personas": invitations to co-own a persona and who joined one. */
  Personas = 'personas',
  /**
   * "Personas you follow": a persona you follow published new work.
   *
   * Its own category, separate from `Personas`, which is about the
   * personas you RUN (an invitation to co-own one, somebody joining one). This
   * one is about somebody else's, and it is the only thing following a persona
   * ever sends you, so it is also the switch that makes following safe to try:
   * a member who wants the list without the buzz turns this off and keeps
   * every persona they follow.
   */
  PersonaFollows = 'persona_follows',
  /** "Invitations and introductions": invites accepted, intros made. */
  Invitations = 'invitations',
  /** "Listings I manage": questions, accepted edits, co-manager invites. */
  Listings = 'listings',
  /** "Opportunities": job/volunteer applications, swaps, housing matches. */
  Opportunities = 'opportunities',
  /** "The magazine": desk messages and a shipped issue. */
  Magazine = 'magazine',
}
