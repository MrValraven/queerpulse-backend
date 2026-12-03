import type { PushCopyEntries } from './notification-kind-spec';

/**
 * The push copy keys no notification kind sends: the senders outside the
 * generic push path. Each kind's own keys sit on its entry in the domain
 * files; `pushCopyCatalog` merges both into the one catalog the server and
 * the generated service worker tables are read from.
 */
export const PUSH_COPY_EXTRA: PushCopyEntries = {
  // Event reminders (`events/event-reminders.service.ts`).
  'push:event.reminder.body': {
    en: 'Starting soon. Tap to see the details.',
    pt: 'A começar em breve. Toca para ver os detalhes.',
  },
  // ENG-414: the reminder's "view" action button. The sender sets the English
  // `title` plus this `titleKey`; sw.ts localises the button from it.
  'push:event.reminder.actionDetails': { en: 'Details', pt: 'Detalhes' },
  // The message push (`push/push.listener.ts`) and its coalescing in the
  // service worker (`pushCoalesce.ts`). Attachment and share keys name the kind
  // of thing sent, so the recipient reads it in their own language.
  'push:messages.coalesced': {
    en: '{count} new messages from {name}',
    pt: '{count} novas mensagens de {name}',
    ptOnServer: null,
  },
  'push:messages.staffTitle': {
    en: '{name} from {business}',
    pt: '{name}, de {business}',
  },
  // PRD-333: a group burst names the group, since its senders differ.
  'push:messages.coalescedGroup': {
    en: '{count} new messages in {group}',
    pt: '{count} novas mensagens em {group}',
    ptOnServer: null,
  },
  // ENG-227: attachment-only messages. The server picks the key from the
  // message kind, so the recipient reads the kind in their own language.
  'push:messages.attachment.photo': { en: 'Photo', pt: 'Foto' },
  'push:messages.attachment.gif': { en: 'GIF', pt: 'GIF' },
  'push:messages.attachment.document': { en: 'Document', pt: 'Documento' },
  'push:messages.attachment.sticker': { en: 'Sticker', pt: 'Sticker' },
  'push:messages.group.attachment.photo': {
    en: '{name}: Photo',
    pt: '{name}: Foto',
  },
  'push:messages.group.attachment.gif': {
    en: '{name}: GIF',
    pt: '{name}: GIF',
  },
  'push:messages.group.attachment.document': {
    en: '{name}: Document',
    pt: '{name}: Documento',
  },
  'push:messages.group.attachment.sticker': {
    en: '{name}: Sticker',
    pt: '{name}: Sticker',
  },
  // PRD-336: a group message that also `@`-mentions the recipient gets
  // exactly one push. This is that push's body, folding "you were mentioned"
  // and the message itself into one line. `{preview}` carries the message
  // text verbatim (already in whichever language the sender typed it), so
  // only the surrounding phrase is translated.
  'push:messages.group.mention.body': {
    en: '{name} mentioned you: {preview}',
    pt: '{name} mencionou-te: {preview}',
  },
  'push:messages.group.mention.photo': {
    en: '{name} mentioned you: Photo',
    pt: '{name} mencionou-te: Foto',
  },
  'push:messages.group.mention.gif': {
    en: '{name} mentioned you: GIF',
    pt: '{name} mencionou-te: GIF',
  },
  'push:messages.group.mention.document': {
    en: '{name} mentioned you: Document',
    pt: '{name} mencionou-te: Documento',
  },
  'push:messages.group.mention.sticker': {
    en: '{name} mentioned you: Sticker',
    pt: '{name} mencionou-te: Sticker',
  },
  // Studio rich cards: a message whose body carries a Studio link. The copy
  // names only the kind and the sender's note. `{note}` is the text without
  // the link, at most 120 characters.
  'push:messages.studio.track': {
    en: 'Shared a track from Studio',
    pt: 'Partilhou uma faixa do Studio',
  },
  'push:messages.studio.trackWithNote': {
    en: 'Shared a track from Studio: {note}',
    pt: 'Partilhou uma faixa do Studio: {note}',
  },
  'push:messages.studio.release': {
    en: 'Shared a release from Studio',
    pt: 'Partilhou um lançamento do Studio',
  },
  'push:messages.studio.releaseWithNote': {
    en: 'Shared a release from Studio: {note}',
    pt: 'Partilhou um lançamento do Studio: {note}',
  },
  'push:messages.studio.playlist': {
    en: 'Shared a playlist from Studio',
    pt: 'Partilhou uma playlist do Studio',
  },
  'push:messages.studio.playlistWithNote': {
    en: 'Shared a playlist from Studio: {note}',
    pt: 'Partilhou uma playlist do Studio: {note}',
  },
  'push:messages.studio.milestone': {
    en: 'Shared a milestone from Studio',
    pt: 'Partilhou um marco do Studio',
  },
  'push:messages.studio.milestoneWithNote': {
    en: 'Shared a milestone from Studio: {note}',
    pt: 'Partilhou um marco do Studio: {note}',
  },
  'push:messages.group.studio.track': {
    en: '{name} shared a track from Studio',
    pt: '{name} partilhou uma faixa do Studio',
  },
  'push:messages.group.studio.trackWithNote': {
    en: '{name} shared a track from Studio: {note}',
    pt: '{name} partilhou uma faixa do Studio: {note}',
  },
  'push:messages.group.studio.release': {
    en: '{name} shared a release from Studio',
    pt: '{name} partilhou um lançamento do Studio',
  },
  'push:messages.group.studio.releaseWithNote': {
    en: '{name} shared a release from Studio: {note}',
    pt: '{name} partilhou um lançamento do Studio: {note}',
  },
  'push:messages.group.studio.playlist': {
    en: '{name} shared a playlist from Studio',
    pt: '{name} partilhou uma playlist do Studio',
  },
  'push:messages.group.studio.playlistWithNote': {
    en: '{name} shared a playlist from Studio: {note}',
    pt: '{name} partilhou uma playlist do Studio: {note}',
  },
  'push:messages.group.studio.milestone': {
    en: '{name} shared a milestone from Studio',
    pt: '{name} partilhou um marco do Studio',
  },
  'push:messages.group.studio.milestoneWithNote': {
    en: '{name} shared a milestone from Studio: {note}',
    pt: '{name} partilhou um marco do Studio: {note}',
  },
  'push:messages.group.mention.studio.track': {
    en: '{name} mentioned you and shared a track from Studio',
    pt: '{name} mencionou-te e partilhou uma faixa do Studio',
  },
  'push:messages.group.mention.studio.trackWithNote': {
    en: '{name} mentioned you and shared a track from Studio: {note}',
    pt: '{name} mencionou-te e partilhou uma faixa do Studio: {note}',
  },
  'push:messages.group.mention.studio.release': {
    en: '{name} mentioned you and shared a release from Studio',
    pt: '{name} mencionou-te e partilhou um lançamento do Studio',
  },
  'push:messages.group.mention.studio.releaseWithNote': {
    en: '{name} mentioned you and shared a release from Studio: {note}',
    pt: '{name} mencionou-te e partilhou um lançamento do Studio: {note}',
  },
  'push:messages.group.mention.studio.playlist': {
    en: '{name} mentioned you and shared a playlist from Studio',
    pt: '{name} mencionou-te e partilhou uma playlist do Studio',
  },
  'push:messages.group.mention.studio.playlistWithNote': {
    en: '{name} mentioned you and shared a playlist from Studio: {note}',
    pt: '{name} mencionou-te e partilhou uma playlist do Studio: {note}',
  },
  'push:messages.group.mention.studio.milestone': {
    en: '{name} mentioned you and shared a milestone from Studio',
    pt: '{name} mencionou-te e partilhou um marco do Studio',
  },
  'push:messages.group.mention.studio.milestoneWithNote': {
    en: '{name} mentioned you and shared a milestone from Studio: {note}',
    pt: '{name} mencionou-te e partilhou um marco do Studio: {note}',
  },
  // Cinema film shares. The film's title never appears; `{note}` is the text
  // without the link, at most 120 characters.
  'push:messages.cinema.film': {
    en: 'Shared a film from Cinema',
    pt: 'Partilhou um filme do Cinema',
  },
  'push:messages.cinema.filmWithNote': {
    en: 'Shared a film from Cinema: {note}',
    pt: 'Partilhou um filme do Cinema: {note}',
  },
  'push:messages.group.cinema.film': {
    en: '{name} shared a film from Cinema',
    pt: '{name} partilhou um filme do Cinema',
  },
  'push:messages.group.cinema.filmWithNote': {
    en: '{name} shared a film from Cinema: {note}',
    pt: '{name} partilhou um filme do Cinema: {note}',
  },
  'push:messages.group.mention.cinema.film': {
    en: '{name} mentioned you and shared a film from Cinema',
    pt: '{name} mencionou-te e partilhou um filme do Cinema',
  },
  'push:messages.group.mention.cinema.filmWithNote': {
    en: '{name} mentioned you and shared a film from Cinema: {note}',
    pt: '{name} mencionou-te e partilhou um filme do Cinema: {note}',
  },
  // SEC-121: a Studio preview link carries a bearer token, so the push names
  // the share and the sender's note only.
  'push:messages.studio.preview': {
    en: 'Shared a preview from Studio',
    pt: 'Partilhou uma pré-visualização do Studio',
  },
  'push:messages.studio.previewWithNote': {
    en: 'Shared a preview from Studio: {note}',
    pt: 'Partilhou uma pré-visualização do Studio: {note}',
  },
  'push:messages.group.studio.preview': {
    en: '{name} shared a preview from Studio',
    pt: '{name} partilhou uma pré-visualização do Studio',
  },
  'push:messages.group.studio.previewWithNote': {
    en: '{name} shared a preview from Studio: {note}',
    pt: '{name} partilhou uma pré-visualização do Studio: {note}',
  },
  'push:messages.group.mention.studio.preview': {
    en: '{name} mentioned you and shared a preview from Studio',
    pt: '{name} mencionou-te e partilhou uma pré-visualização do Studio',
  },
  'push:messages.group.mention.studio.previewWithNote': {
    en: '{name} mentioned you and shared a preview from Studio: {note}',
    pt: '{name} mencionou-te e partilhou uma pré-visualização do Studio: {note}',
  },
  // Pulse Live, sent by the quiz show itself (`quizshow/quizshow.contract.ts`).
  'push:quizshow.starting.title': {
    en: 'Pulse Live is starting',
    pt: 'O Pulse Live está a começar',
  },
  'push:quizshow.starting.body': {
    en: '{event} live game is starting, join with code {code}',
    pt: 'O jogo ao vivo de {event} está a começar, entra com o código {code}',
  },
  // The generic copy (`push/generic-push-copy.ts`): a hidden-preview push, the
  // new sign-in alert and the test push. The server renders these through
  // `GENERIC_PUSH_COPY`, never through `RICH_PUSH_COPY_PT`.
  'push:test.title': {
    en: 'Test notification',
    pt: 'Notificação de teste',
    ptOnServer: null,
  },
  'push:test.body': {
    en: 'This is a test. Your notifications are working.',
    pt: 'Isto é um teste. As tuas notificações estão a funcionar.',
    ptOnServer: null,
  },
  // The title and body a member sees when they have turned on "hide
  // previews" (the frontend's pushPrivacy.ts). Says something arrived without
  // naming who it is from or what it said.
  'push:preview.hidden.title': {
    en: 'QueerPulse',
    pt: 'QueerPulse',
    ptOnServer: null,
  },
  'push:preview.hidden.body': {
    en: 'You have a new notification.',
    pt: 'Tens uma notificação nova.',
    ptOnServer: null,
  },
  // The DM variant. "A message" is the most this can narrow without leaking:
  // it tells the member whether to unlock now, and tells a bystander only that
  // this platform has messages in it.
  'push:preview.hidden.message': {
    en: 'You have a new message.',
    pt: 'Tens uma mensagem nova.',
    ptOnServer: null,
  },
  // ENG-229: the same generic copy for a burst, so hiding previews keeps the
  // count and still names nobody.
  'push:preview.hidden.messages': {
    en: '{count} new messages.',
    pt: '{count} mensagens novas.',
    ptOnServer: null,
  },
  'push:security.newSignIn.body': {
    en: 'A new device signed in to your account.',
    pt: 'Um novo dispositivo iniciou sessão na tua conta.',
    ptOnServer: null,
  },
};
