// For forms (DESIGN §9.3): what a refused write says, and "a" or "an" before a type. The forms,
// the entity page's list and where a new entity goes core works out (api/form.ts,
// api/entities.ts), through the source.

import { ApiError } from "@thek42/sapwood-core";

/** A message for a write the API refused, or null when it isn't one of those. */
export function refusal(e: unknown): string | null {
  return e instanceof ApiError ? e.message : null;
}

/** "a Weapon", "an Enemy": by the first letter, which is right for type names nearly always. */
export const aOrAn = (word: string): string => `${/^[aeiou]/i.test(word) ? "an" : "a"} ${word}`;
