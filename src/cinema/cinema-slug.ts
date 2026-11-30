import { slugify } from '../common/slug.util';
import { CINEMA_LIMITS, CINEMA_SLUG_PATTERN } from './cinema.constants';

/** The slug a title or collection starts from: ASCII folded, lowercase,
 *  at most 80 characters, `fallback` when nothing usable remains. */
export function cinemaSlugBase(text: string, fallback: string): string {
  return slugify(text, fallback);
}

/** `base` when free, else `base-2`, `base-3` and so on, trimming the base so
 *  the result stays within the 80 character limit. */
export async function allocateCinemaSlug(
  base: string,
  isTaken: (candidate: string) => Promise<boolean>,
): Promise<string> {
  if (!(await isTaken(base))) {
    return base;
  }
  for (let attempt = 2; ; attempt += 1) {
    const suffix = `-${attempt}`;
    const trimmedBase = base
      .slice(0, CINEMA_LIMITS.slugMaxLength - suffix.length)
      .replace(/-+$/, '');
    const candidate = `${trimmedBase}${suffix}`;
    if (!(await isTaken(candidate))) {
      return candidate;
    }
  }
}

export function isCinemaSlug(value: string): boolean {
  return (
    value.length >= 1 &&
    value.length <= CINEMA_LIMITS.slugMaxLength &&
    CINEMA_SLUG_PATTERN.test(value)
  );
}
