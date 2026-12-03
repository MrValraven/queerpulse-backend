import type { MarketingMessageSeed } from './marketing-messages.seed';

/**
 * Cold approach messages for one-to-one outreach, inserted by
 * `AddColdApproachMarketingMessages1841850000000` after the starter messages.
 * [Name] and [Nome] mark where staff swap in who they are writing to. The
 * frontend demo registry mirrors this file
 * (`queerpulse/src/features/admin/marketingMessages/marketingMessagesColdApproach.seed.ts`).
 */
export const coldApproachMarketingMessagesSeed: MarketingMessageSeed[] = [
  {
    title: 'Cold approach: communities and collectives',
    usageNote:
      'Send one to one to a community or collective. Swap in their name where it says [Name] or [Nome]',
    bodyEn: [
      'Hello friends! 💙',
      'I’m Tiago, and I’ve been a big fan of your work for some years now. I’ve been working on @thequeerpulse, a platform built around connecting Lisbon’s queer community, and I wanted to reach out because I think what you’re doing is exactly the kind of work we want to support and help people discover.',
      'One of the main parts of QueerPulse is Communities & Collectives, where groups can have their own space, share what they’re doing, and help people find and get involved with their work.',
      'We’re also building QueerPulse Studio, a music streaming space dedicated to local queer artists, giving them a place to share their music and reach more of the community.',
      'I’d love for you to have a look at what we’re building and see if it could be useful for [Name]. It would be lovely to connect and explore how we can support each other’s work 💙',
      'You can find us at @thequeerpulse!',
    ].join('\n\n'),
    bodyPt: [
      'Olá, malta! 💙',
      'Sou o Tiago e sou muito fã do vosso trabalho e projeto 😊 Tenho estado a trabalhar no @thequeerpulse, uma plataforma criada para aproximar a comunidade queer de Lisboa, e quis entrar em contacto convosco porque acho que o que fazem é exatamente o tipo de trabalho que queremos apoiar e ajudar a dar a conhecer.',
      'Uma das partes centrais do QueerPulse é a secção de Comunidades e Coletivos, onde cada grupo pode ter o seu próprio espaço, partilhar as suas iniciativas e eventos e chegar a pessoas que queiram conhecer melhor o seu trabalho e envolver-se.',
      'Estamos também a desenvolver o QueerPulse Studio, uma plataforma de streaming dedicada a artistas queer locais, para que possam partilhar a sua música e chegar a mais pessoas dentro da comunidade.',
      'Gostava muito que dessem uma vista de olhos ao que estamos a construir e que vissem se poderia ser útil para [Nome]! Era ótimo podermos conhecer melhor o vosso trabalho e perceber como podemos apoiar-nos mutuamente 💙',
      'Podem encontrar-nos em @thequeerpulse! E qualquer coisa, não hesitem em perguntar 🙂',
    ].join('\n\n'),
  },
  {
    title: 'Cold approach: musicians and artists',
    usageNote:
      'Send one to one to a queer musician or artist to invite them to QueerPulse Studio',
    bodyEn: [
      'Hi [Name]! 💙',
      "I'm Tiago, and I've had your music on repeat for a while now. I'm building @thequeerpulse, a platform that brings Lisbon's queer community together. One part of it is QueerPulse Studio, a streaming space made just for local queer artists.",
      'Your music would sit right next to the community that already comes to your shows and follows your work. People can listen, see when you’re playing next and share your tracks with their friends.',
      "I'd love to have you there from the start. I'm happy to walk you through it or set up your artist page with you if that helps 😊",
    ].join('\n\n'),
    bodyPt: [
      'Olá [Nome]! 💙',
      'Sou o Tiago e há algum tempo que tenho a tua música em repeat. Estou a construir o @thequeerpulse, uma plataforma para aproximar a comunidade queer de Lisboa. Uma das partes é o QueerPulse Studio, um espaço de streaming só para artistas queer locais.',
      'A tua música fica ao lado da comunidade que já vai aos teus concertos e acompanha o teu trabalho. As pessoas podem ouvir, ver a tua próxima data e partilhar as tuas músicas com quem quiserem.',
      'Adorava ter-te lá desde o início. Posso mostrar-te tudo ou montar a tua página de artista contigo, se der jeito 😊',
    ].join('\n\n'),
  },
  {
    title: 'Cold approach: event organisers',
    usageNote: 'Send to party collectives and people who run events',
    bodyEn: [
      'Hey [Name]! 💙',
      "I'm Tiago from @thequeerpulse. Your events are some of the ones my friends and I look forward to most in Lisbon, so I wanted to reach out.",
      "QueerPulse is a platform for Lisbon's queer community, and events are a big part of it. You can post yours, people can RSVP and see who else is going, and everything stays in one place long after the story disappears.",
      "If you're up for it, I'd love to add your next event together and hear what you and your crowd think 😊",
    ].join('\n\n'),
    bodyPt: [
      'Olá [Nome]! 💙',
      'Sou o Tiago do @thequeerpulse. Os vossos eventos são dos que eu e os meus amigos mais esperamos em Lisboa, por isso quis entrar em contacto.',
      'O QueerPulse é uma plataforma para a comunidade queer de Lisboa, e os eventos são uma parte central. Podem publicar os vossos, as pessoas confirmam presença e veem quem mais vai, e fica tudo num só sítio muito depois de a story desaparecer.',
      'Se tiverem vontade, adorava publicar convosco o vosso próximo evento e saber o que vocês e o vosso público acham 😊',
    ].join('\n\n'),
  },
  {
    title: 'Cold approach: venues and businesses',
    usageNote: 'Send to bars, venues and queer-friendly businesses',
    bodyEn: [
      'Hi [Name] team! 💙',
      "I'm Tiago, and [Name] has been one of my favourite spots in Lisbon for a long time. I'm building @thequeerpulse, a platform that connects Lisbon's queer community with the people and places that make it what it is.",
      'Venues get their own page on QueerPulse with the events they host, so anyone looking for somewhere to go can find you easily.',
      "Would you be up for a quick chat or a coffee? I'd love to show you what we're building 😊",
    ].join('\n\n'),
    bodyPt: [
      'Olá equipa do [Nome]! 💙',
      'Sou o Tiago e o [Nome] é um dos meus sítios preferidos em Lisboa há muito tempo. Estou a construir o @thequeerpulse, uma plataforma que liga a comunidade queer de Lisboa às pessoas e aos espaços que a fazem ser o que é.',
      'Os espaços têm a sua própria página no QueerPulse com os eventos que acolhem, para que quem procura onde ir vos encontre facilmente.',
      'Teriam disponibilidade para uma conversa rápida ou um café? Adorava mostrar-vos o que estamos a construir 😊',
    ].join('\n\n'),
  },
  {
    title: 'Cold approach: short version for collectives',
    usageNote: 'Quick DM to a community or collective',
    bodyEn:
      "Hi! 💙 I'm Tiago from @thequeerpulse, a platform for Lisbon's queer community. We have a Communities & Collectives space where groups like yours can share their work and events and reach more people. I'd love for you to have a look, it would be great to support what you do!",
    bodyPt:
      'Olá! 💙 Sou o Tiago do @thequeerpulse, uma plataforma para a comunidade queer de Lisboa. Temos um espaço de Comunidades e Coletivos onde grupos como o vosso podem partilhar o seu trabalho e eventos e chegar a mais pessoas. Adorava que dessem uma vista de olhos, seria muito bom apoiar o que fazem!',
  },
  {
    title: 'Cold approach: follow-up',
    usageNote: 'Send about a week after a cold approach that got no reply',
    bodyEn:
      "Hi again! 💙 Just bringing this back up in case it got buried. No pressure at all, I know inboxes get busy. If you'd ever like a quick look at QueerPulse, I'm happy to send a short video or meet for a coffee 😊",
    bodyPt:
      'Olá outra vez! 💙 Só a voltar a esta mensagem caso se tenha perdido no meio de tantas. Sem pressão nenhuma, sei bem como é. Se um dia quiserem ver o QueerPulse com calma, posso enviar um vídeo curto ou combinamos um café 😊',
  },
];
