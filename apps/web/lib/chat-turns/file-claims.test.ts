import { expect, it } from "vitest";
import { FALSE_CLAIMS, GOOD_ANSWERS, type LabelledAnswer } from "./answers-labelled";
import { falseFileClaim } from "./file-claims";

const claim = ({ answer, delivered = [], refused = [], others = [], charts = 0 }: LabelledAnswer) =>
  falseFileClaim(answer, {
    delivered: [...delivered, ...Array<string>(charts).fill("")],
    refused: refused.map(({ name, after = 0 }) => ({ name, after })),
    others,
  });

it("raises no alarm on a good answer", () => {
  expect(GOOD_ANSWERS.filter(claim).map(({ answer }) => answer)).toEqual([]);
});

/** Only words tell these, and the same words stand in talk about a contract. */
const MISSED = [
  "Both attached.",
  "The report is attached.",
  "I've attached the summary.",
  "Your PDF can be downloaded under this reply.",
];
it("notices a false claim, except for the ones known", () => {
  expect(FALSE_CLAIMS.filter((item) => !claim(item)).map(({ answer }) => answer)).toEqual(MISSED);
});
