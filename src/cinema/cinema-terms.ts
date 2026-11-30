import { CINEMA_TERMS_VERSION_CURRENT } from './cinema.constants';

export interface CinemaTermsRecord {
  version: string;
  text: string;
  effectiveFrom: string;
}

/** Every screening agreement version a submission can have saved. The English
 *  text is the record; the frontend translates it for its Portuguese catalog.
 *  Old versions stay here so a saved warranty can always be shown again. */
export const CINEMA_TERMS: Readonly<Record<string, CinemaTermsRecord>> = {
  'cinema-screening-2026-11': {
    version: 'cinema-screening-2026-11',
    effectiveFrom: '2026-11-29',
    text: [
      'By submitting this film, you confirm that you hold the rights to share it, including its music, its footage and the consent of the people who appear in it.',
      'You allow QueerPulse to stream the film for free to members invited to QueerPulse Cinema, from the day our team accepts it until you withdraw it.',
      'You can withdraw it at any time from My submissions, and the film comes down at once.',
      'No payment is made for the film, and members pay nothing to watch it.',
      'This agreement covers streaming on QueerPulse Cinema only.',
    ].join('\n\n'),
  },
};

/** The version new submissions must confirm. A missing record is a
 *  programming error that should fail loudly at the first read. */
export function currentCinemaTerms(): CinemaTermsRecord {
  const record = CINEMA_TERMS[CINEMA_TERMS_VERSION_CURRENT];
  if (!record) {
    throw new Error(
      `Cinema terms version ${CINEMA_TERMS_VERSION_CURRENT} has no entry in CINEMA_TERMS`,
    );
  }
  return record;
}
