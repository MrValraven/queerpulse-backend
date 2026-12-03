import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CINEMA_CREDIT_ROLES } from '../cinema/cinema.constants';
import {
  RICH_PUSH_COPY_PT,
  localizeRichPayload,
  rendersIdentically,
} from './rich-push-copy';
import type { PushPayload } from './push.service';

function makePayload(overrides: Partial<PushPayload> = {}): PushPayload {
  return {
    title: 'New connection request',
    body: 'Mariana wants to connect with you.',
    tag: 'notification:1',
    data: { url: '/connections' },
    l10n: {
      titleKey: 'push:connection.request.title',
      bodyKey: 'push:connection.request.body',
      params: { name: 'Mariana' },
    },
    ...overrides,
  };
}

describe('localizeRichPayload (PRD-325)', () => {
  it('renders the title and body from the Portuguese catalog, interpolating the params', () => {
    const localized = localizeRichPayload(makePayload(), RICH_PUSH_COPY_PT);

    expect(localized.title).toBe('Novo pedido de conexão');
    expect(localized.body).toBe('Mariana quer ligar-se a ti.');
  });

  it('keeps the l10n keys and every other field as they were', () => {
    const payload = makePayload({ icon: 'https://images.example/a.jpg' });

    const localized = localizeRichPayload(payload, RICH_PUSH_COPY_PT);

    expect(localized.l10n).toEqual(payload.l10n);
    expect(localized.tag).toBe(payload.tag);
    expect(localized.data).toEqual(payload.data);
    expect(localized.icon).toBe(payload.icon);
  });

  it('keeps the English text for a field whose key is absent or unknown', () => {
    const payload = makePayload({
      title: 'Mariana',
      body: 'are you still coming on Thursday?',
      l10n: { bodyKey: 'push:unknown.key' },
    });

    const localized = localizeRichPayload(payload, RICH_PUSH_COPY_PT);

    expect(localized.title).toBe('Mariana');
    expect(localized.body).toBe('are you still coming on Thursday?');
    expect(rendersIdentically(payload, localized)).toBe(true);
  });

  it('keeps the English title when a title token stays unresolved', () => {
    const payload = makePayload({
      title: 'Casa Rosa',
      body: 'hello',
      l10n: {
        titleKey: 'push:messages.staffTitle',
        params: { name: 'Rui' },
      },
    });

    const localized = localizeRichPayload(payload, RICH_PUSH_COPY_PT);

    expect(localized.title).toBe('Casa Rosa');
  });

  it('localizes an action label that carries a titleKey', () => {
    const payload = makePayload({
      actions: [
        {
          action: 'view',
          title: 'Details',
          titleKey: 'push:event.reminder.actionDetails',
        },
        { action: 'dismiss', title: 'Dismiss' },
      ],
    });

    const localized = localizeRichPayload(payload, RICH_PUSH_COPY_PT);

    expect(localized.actions).toEqual([
      {
        action: 'view',
        title: 'Detalhes',
        titleKey: 'push:event.reminder.actionDetails',
      },
      { action: 'dismiss', title: 'Dismiss' },
    ]);
  });

  it('renders the Studio share copy with the sender and the note (Studio rich cards)', () => {
    const payload = makePayload({
      title: 'Terrace crew',
      body: 'Alex Doe shared a track from Studio: for Saturday',
      l10n: {
        bodyKey: 'push:messages.group.studio.trackWithNote',
        params: { name: 'Alex Doe', note: 'for Saturday' },
      },
    });

    const localized = localizeRichPayload(payload, RICH_PUSH_COPY_PT);

    expect(localized.title).toBe('Terrace crew');
    expect(localized.body).toBe(
      'Alex Doe partilhou uma faixa do Studio: for Saturday',
    );
  });

  it('titles the Studio page preview request like its bell row', () => {
    const payload = makePayload({
      title: 'A Studio page preview request',
      body: 'Night shift: our team would like to play Lisbon lights on the Studio page',
      l10n: {
        titleKey: 'push:studioLandingPreviewRequested.title',
        bodyKey: 'push:studioLandingPreviewRequested.body',
        params: { persona: 'Night shift', track: 'Lisbon lights' },
      },
    });

    const localized = localizeRichPayload(payload, RICH_PUSH_COPY_PT);

    expect(localized.title).toBe('Pedido da página do Studio');
  });

  it('words the approved Studio page preview as approved', () => {
    const payload = makePayload({
      title: 'Approved for the Studio page',
      body: 'Lisbon lights by Night shift is approved for the Studio page',
      l10n: {
        titleKey: 'push:studioLandingPreviewLive.title',
        bodyKey: 'push:studioLandingPreviewLive.body',
        params: { persona: 'Night shift', track: 'Lisbon lights' },
      },
    });

    const localized = localizeRichPayload(payload, RICH_PUSH_COPY_PT);

    expect(localized.title).toBe('Aprovação para a página do Studio');
    expect(localized.body).toBe(
      'Lisbon lights de Night shift está aprovada para a página do Studio',
    );
  });

  it('reports a translated payload as rendering differently', () => {
    const payload = makePayload();

    expect(
      rendersIdentically(
        payload,
        localizeRichPayload(payload, RICH_PUSH_COPY_PT),
      ),
    ).toBe(false);
  });
});

/**
 * Every rich push key a sender sends must have Portuguese copy, or a
 * Portuguese member's iPhone prints the English text. The keys are read from
 * the sender sources themselves, so a new push picks this check up without
 * anyone remembering to list it here. The generic path renders each kind's
 * push from its spec in `src/notifications/kinds/*.kinds.ts`, so those files
 * are read beside the three listeners that build their own payloads.
 */
describe('RICH_PUSH_COPY_PT coverage of the push listeners (PRD-325)', () => {
  const KINDS_DIRECTORY = join(__dirname, '..', 'notifications', 'kinds');
  const LISTINGS_KINDS_PATH = join(KINDS_DIRECTORY, 'listings.kinds.ts');
  const SENDER_SOURCES = [
    join(__dirname, 'push-notification.listener.ts'),
    join(__dirname, 'push.listener.ts'),
    join(__dirname, '..', 'events', 'event-reminders.service.ts'),
    ...readdirSync(KINDS_DIRECTORY)
      .filter((fileName) => /\.kinds\.ts$/.test(fileName))
      .map((fileName) => join(KINDS_DIRECTORY, fileName)),
  ];
  // A key a sender uses. A kind's `copy` entry (`'push:x': {`) only declares
  // its text. A book club variant is declared there and only the service
  // worker ever picks it, so the lookahead leaves declarations out.
  const QUOTED_PUSH_KEY = /'(push:[A-Za-z0-9_.]+)'(?!\s*:\s*\{)/g;
  // A key, so `push:` is followed straight by its name. Prose such as
  // "`push: null`" in a doc comment has a space there and is left out.
  const TEMPLATED_PUSH_KEY = /`push:[^`\s][^`]*`/g;
  const HOUSING_DECISION_TITLE_TEMPLATE =
    '`push:housing.decision.${copyVariant}.title`';
  const HOUSING_DECISION_BODY_TEMPLATE =
    '`push:housing.decision.${copyVariant}.body`';
  const GROUP_LISTING_TITLE_TEMPLATE =
    '`push:groupListing.${copyVariant}.title`';
  const GROUP_LISTING_BODY_TEMPLATE = '`push:groupListing.${copyVariant}.body`';
  const CINEMA_CREDITED_BODY_TEMPLATE = '`push:cinemaCredited.body.${role}`';

  const sources = SENDER_SOURCES.map((path) => readFileSync(path, 'utf8'));
  const listingsKindsSource = readFileSync(LISTINGS_KINDS_PATH, 'utf8');

  /** The text of `listingsKindsSource` from `startMarker` to the next `}`
   *  that closes a top-level block. */
  function listingsBlock(startMarker: string): string {
    const start = listingsKindsSource.indexOf(startMarker);
    if (start === -1) return '';
    const end = listingsKindsSource.indexOf('\n}', start);
    return listingsKindsSource.slice(start, end);
  }

  /** The housing decision kind builds its keys from
   *  `HOUSING_DECISION_COPY_VARIANTS`, so its values are read and expanded. */
  function housingDecisionKeys(): string[] {
    const variantTable = listingsBlock('const HOUSING_DECISION_COPY_VARIANTS');
    const copyVariants = [...variantTable.matchAll(/: '(\w+)'/g)].map(
      (match) => match[1] ?? '',
    );
    return copyVariants.flatMap((copyVariant) => [
      `push:housing.decision.${copyVariant}.title`,
      `push:housing.decision.${copyVariant}.body`,
    ]);
  }

  /** The group listing kind builds its keys from what
   *  `groupListingCopyVariant` returns, so those values are read and expanded. */
  function groupListingKeys(): string[] {
    const variantFunction = listingsBlock('function groupListingCopyVariant(');
    const copyVariants = [...variantFunction.matchAll(/return '(\w+)'/g)].map(
      (match) => match[1] ?? '',
    );
    return copyVariants.flatMap((copyVariant) => [
      `push:groupListing.${copyVariant}.title`,
      `push:groupListing.${copyVariant}.body`,
    ]);
  }

  /** The cinema credit kind sends one body per credit role it accepts. */
  function cinemaCreditedKeys(): string[] {
    return CINEMA_CREDIT_ROLES.map(
      (role) => `push:cinemaCredited.body.${role}`,
    );
  }

  it('reads the listener sources (a scan that matched nothing would pass vacuously)', () => {
    const quotedKeys = new Set(
      sources.flatMap((source) =>
        [...source.matchAll(QUOTED_PUSH_KEY)].map((match) => match[1]),
      ),
    );
    expect(quotedKeys.size).toBeGreaterThan(80);
    expect(housingDecisionKeys()).toHaveLength(8);
    expect(groupListingKeys()).toHaveLength(8);
  });

  it('only builds keys from a template in the places this check expands', () => {
    const templatedKeys = sources.flatMap((source) =>
      [...source.matchAll(TEMPLATED_PUSH_KEY)].map((match) => match[0]),
    );
    // A new templated key needs its own expansion above; add it there and
    // to this list together.
    expect(templatedKeys.sort()).toEqual(
      [
        HOUSING_DECISION_BODY_TEMPLATE,
        HOUSING_DECISION_TITLE_TEMPLATE,
        GROUP_LISTING_BODY_TEMPLATE,
        GROUP_LISTING_TITLE_TEMPLATE,
        CINEMA_CREDITED_BODY_TEMPLATE,
      ].sort(),
    );
  });

  it('has Portuguese copy for every rich push key a listener sends', () => {
    const listenerKeys = new Set([
      ...sources.flatMap((source) =>
        [...source.matchAll(QUOTED_PUSH_KEY)].map((match) => match[1] ?? ''),
      ),
      ...housingDecisionKeys(),
      ...groupListingKeys(),
      ...cinemaCreditedKeys(),
    ]);

    const missingKeys = [...listenerKeys].filter(
      (key) => RICH_PUSH_COPY_PT[key] === undefined,
    );

    expect(missingKeys).toEqual([]);
  });
});
