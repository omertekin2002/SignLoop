import { isSubstantiveText } from "@/lib/substantive-text";
import { isRecord } from "@/lib/utils";

/** The longest party name that can be confirmed, in code points (migration 027's CHECK). */
export const MAX_PARTY_LENGTH = 200;

const partyLength = (value: string) => Array.from(value).length;

/**
 * The parties a person can say they are, from one analysis's `parties`: each entry trimmed, kept
 * only when it names someone (not a placeholder such as "Unknown") and fits MAX_PARTY_LENGTH, once
 * each, in the analysis's order. The API checks a confirmation against this list and the contract
 * page draws its buttons from it, so the two always agree.
 */
export function partyChoices(parties: unknown): string[] {
  if (!Array.isArray(parties)) return [];
  const choices: string[] = [];
  for (const entry of parties) {
    if (typeof entry !== "string") continue;
    const party = entry.trim();
    if (
      party &&
      isSubstantiveText(party) &&
      partyLength(party) <= MAX_PARTY_LENGTH &&
      !choices.includes(party)
    ) {
      choices.push(party);
    }
  }
  return choices;
}

/**
 * The confirmed party when the latest analysis still lists it among `partyChoices`, else null: the
 * same guard as the "You are" line, and the party the Obligations section and briefs group by.
 */
export function listedConfirmedParty(
  confirmed: unknown,
  latestParties: unknown,
): string | null {
  return typeof confirmed === "string" && partyChoices(latestParties).includes(confirmed)
    ? confirmed
    : null;
}

/**
 * The choices with `first` moved to the front when it is one of them: a revised draft lists the
 * party confirmed on its earlier draft first, and still waits for the person's click.
 */
export function orderPartyChoices(choices: string[], first: string | null | undefined): string[] {
  const preferred = typeof first === "string" ? first.trim() : "";
  if (!preferred || !choices.includes(preferred)) return choices;
  return [preferred, ...choices.filter((choice) => choice !== preferred)];
}

/** A body naming only `party`, so a malformed party gets the party's own error message. */
export function isPartyBody(body: unknown): body is { party: unknown } {
  return isRecord(body) && Object.keys(body).join() === "party";
}

/**
 * The party half of PATCH /api/contracts/[id]: exactly `{ "party": string | null }`. A string is
 * trimmed and must be 1 to MAX_PARTY_LENGTH characters; whether it is one of the latest
 * analysis's parties is checked against the database. Returns null for any other shape.
 */
export function parsePartyUpdate(body: unknown): { party: string | null } | null {
  if (!isPartyBody(body)) return null;
  const { party } = body;
  if (party === null) return { party: null };
  if (typeof party !== "string") return null;
  const trimmed = party.trim();
  if (!trimmed || partyLength(trimmed) > MAX_PARTY_LENGTH) return null;
  return { party: trimmed };
}
