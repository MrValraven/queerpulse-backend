import type { MarketingMessageSeed } from './marketing-messages.seed';

/**
 * The general QueerPulse introduction message, inserted by
 * `AddAboutMarketingMessage1841860000000` after the cold approach messages.
 * It has no Portuguese body yet. The frontend demo registry mirrors this file
 * (`queerpulse/src/features/admin/marketingMessages/marketingMessagesAbout.seed.ts`).
 */
export const aboutMarketingMessagesSeed: MarketingMessageSeed[] = [
  {
    title: 'About QueerPulse',
    usageNote:
      'A general introduction to QueerPulse, for anywhere you need to explain what it is',
    bodyEn: [
      'Lisbon’s queer community is full of talented people, creative work, organisations and groups, but finding them isn’t always easy, and it can be hard to know what’s happening.',
      'That’s where QueerPulse comes in.',
      'We’re building a place for queer people, creatives, organisations and community builders to find each other, share what they’re working on, discover what’s happening across the city and get involved. A place to find your crowd, support local initiatives, discover new spaces, share your own work and make connections that might never happen otherwise.',
      "We built QueerPulse because we believe there’s so much more we can create when the right connections are easier to make so let’s discover what's possible, together.",
    ].join('\n\n'),
    bodyPt: null,
  },
];
