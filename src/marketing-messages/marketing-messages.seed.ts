export interface MarketingMessageSeed {
  title: string;
  usageNote: string | null;
  bodyEn: string | null;
  bodyPt: string | null;
}

/**
 * The starter marketing messages, inserted by `AddMarketingMessages1841840000000`.
 * The bodies are Tiago's own outreach copy, kept word for word (curly
 * apostrophes, emoji and line breaks included). The Studio message ends
 * mid-word on purpose: that is how it was sent, and staff complete it in the
 * admin. The frontend demo registry (`adminMarketingMessages.data.ts`) mirrors
 * this file.
 */
export const marketingMessagesSeed: MarketingMessageSeed[] = [
  {
    title: 'Pitch deck',
    usageNote: 'Pitch decks and partner introductions',
    bodyEn: [
      'Queer Pulse is the place where you’ll find new friends and partnerships for your project, support for your ideas, and resources to help you with your creative and technical processes. ',
      'We aim to be the central place where individuals and organizations alike connect and find each other and where we help you in your work to create a real-life positive impact in society.',
      'We empower creative LGBTQ+ individuals by providing an inclusive and safe environment where you can explore your craft with the right tools, mentorship, and vibrant community.',
      'The world needs new ideas and we’re here to help you solve the small nuances that prevent them from seeing the light of day.',
      "Let’s discover what's possible, together.",
    ].join('\n\n'),
    bodyPt: null,
  },
  {
    title: 'Introducing QueerPulse in groups',
    usageNote: 'Post in community group chats when introducing QueerPulse',
    bodyEn: [
      'Hey everyone! 💙',
      'I’m Tiago (they/he/she), and I’ve been working on QueerPulse, a platform built to bring Lisbon’s queer community closer together and make it easier to discover people, initiatives, and spaces where we can connect and create things together.',
      'The idea came from wanting a place where it’s easier to find out what’s happening around the city, meet people with similar interests, discover queer collectives, and get involved in the community without having to rely on algorithms or big tech stealing our data.',
      'On QueerPulse, you can create or discover communities and collectives, find events, meet new people, share your projects, and find opportunities to collaborate. Recently we’ve been also building QueerPulse Studio, a space dedicated to local queer musicians where they can share their music and reach more people in the community, and get paid in a more fair way than mainstream platforms like Spotify do.',
      'We want the platform to grow with the community and be useful both for people who are already organising things or working on their own projects, and for those who are simply looking to meet people and feel more connected to queer life in Lisbon.',
      'If you’re curious, check us out at queerpulse.com! I’d love for you to have a look and hear what you think 🫶',
    ].join('\n\n'),
    bodyPt: null,
  },
  {
    title: 'Studio: invitation to an artist',
    usageNote: 'Send one to one to a queer musician',
    bodyEn: null,
    bodyPt: [
      'O Studio é espaço dedicado à música de artistas queer, pensado para ajudar a descobrir música feita por pessoas da comunidade e criar mais ligações entre artistas e ouvintes,oferecendo tambem uma alternativa à plataformas mainstream, que pague de forma mais jus',
      'Ainda estamos a construir o Studio e queremos que cresça com a comunidade, ouvindo quem faz parte dela e gostávamos que artistas como tu pudessem participar nesta conversa e ter voz na forma como o espaço evolui, no que oferece e no papel que pode ter na scene musical queer em Lisboa.',
      'Gostava muito de te mostrar o que estamos a fazer e ouvir a tua opinião e tambem perceber se há formas de construirmos algo que seja útil para artistas e para a comunidade 😊',
    ].join('\n\n'),
  },
];
