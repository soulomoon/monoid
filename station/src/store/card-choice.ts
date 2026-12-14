// Which closing option of an options card a person chose, as the store keeps it (closeCard) and the card's part is told
// (routes/marks.ts). A card whose options carry ids is chosen by id when one is given, and only by it: a wrong id closes
// nothing, never falling back to a label that happens to match. Without an id (or on a card from before ids) the
// option's own label decides. What is kept is the card's own label, never the words a device showed it in.
// (historical `git show 487d755fb9:pion/station-main/packages/station_whole/src/whole_api_ops.pion` `marks.thread.closed-card` matched the same)
import type { Json } from "./rows.ts";

const isOption = (o: Json): boolean => o !== null && typeof o === "object" && !Array.isArray(o);
const idOf = (o: Json): string => (isOption(o) && typeof o.id === "string" ? o.id.trim() : "");
const labelOf = (o: Json): string => (isOption(o) && typeof o.label === "string" ? o.label.trim() : "");

export function matchCloseCardOption(card: Json, option: string, optionId?: string): { label: string; id?: string } | null {
  if (card === null || typeof card !== "object" || Array.isArray(card) || card.type !== "options" || card.multiple === true || !Array.isArray(card.options)) return null;
  const choices: Json[] = card.options;
  const wantId = typeof optionId === "string" ? optionId.trim() : "";
  const wantLabel = option.trim();
  const closing = (o: Json): boolean => isOption(o) && o.action === "close" && labelOf(o) !== "";
  const hasIds = choices.some((o) => closing(o) && idOf(o) !== "");
  const matched = wantId !== "" && hasIds
    ? choices.find((o) => closing(o) && idOf(o) === wantId)
    : choices.find((o) => closing(o) && labelOf(o) === wantLabel);
  if (matched === undefined) return null;
  const id = idOf(matched);
  return { label: labelOf(matched), ...(id !== "" ? { id } : {}) };
}

/// Whether a press chose a card's confirm option: by its id when one is given, else by its label (`confirmLabel`).
export function choiceConfirms(option: string, confirmLabel: string, optionId?: string): boolean {
  return typeof optionId === "string" && optionId.trim() !== "" ? optionId.trim() === "confirm" : option.trim() === confirmLabel;
}
