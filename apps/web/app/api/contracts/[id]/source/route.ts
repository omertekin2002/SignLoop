import { NextResponse } from "next/server";
import { requireUserId } from "@/lib/api-auth";
import {
  citationMatchesSourcePage,
  getAnalysisForUser,
  getContractSourceForUser,
} from "@/lib/server-db";
import {
  citationForReport,
  JURISDICTION_CITATION,
  NOTICE_CITATION,
  PAYMENT_CITATION,
  RENEWAL_CITATION,
  SOURCE_PAGE_SIZE,
  SourceRevisionSchema,
  TERM_CITATION,
} from "@/lib/source-citations";
import { isListedCitationRef } from "@/lib/listed-citations";
import { isKeyDateCitationRef } from "@/lib/key-date-citations";
import { isProjectDifferenceCitationRef } from "@/lib/project-difference-citations";
import { isUuid } from "@/lib/utils";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const authed = await requireUserId();
  if (authed instanceof NextResponse) return authed;
  const reply = (body: unknown, status = 200) =>
    NextResponse.json(body, {
      status,
      headers: { "Cache-Control": "private, no-store" },
    });
  const { id } = await params;
  if (!isUuid(id)) return reply({ error: "Contract not found" }, 404);
  const query = new URL(req.url).searchParams;
  const offsetValue = query.get("offset") ?? "0";
  const analysisId = query.get("analysisId");
  const flag = query.get("flag");
  const revision = query.get("revision");
  if (
    [...query.keys()].some(
      (key) =>
        !["offset", "revision", "analysisId", "flag"].includes(key) ||
        query.getAll(key).length !== 1,
    ) ||
    !/^\d{1,10}$/.test(offsetValue) ||
    Number(offsetValue) > 2_147_483_646 ||
    (revision !== null && !SourceRevisionSchema.safeParse(revision).success) ||
    (analysisId !== null && !isUuid(analysisId)) ||
    (analysisId === null) !== (flag === null) ||
    // A red flag's index, the governing-law quotation behind the jurisdiction proposal, the clause
    // stating the cancellation notice period, renewal, the payment amount and frequency or the term,
    // or a cancellation penalty, an extra fee, an obligation, an exit right or a key date by its
    // index (`penalty-<n>`, `fee-<n>`, `obligation-<n>`, `exit-right-<n>`, `key-date-<n>`), or a
    // project difference's contract quotation (`project-difference-<n>`).
    (flag !== null &&
      flag !== JURISDICTION_CITATION &&
      flag !== NOTICE_CITATION &&
      flag !== RENEWAL_CITATION &&
      flag !== PAYMENT_CITATION &&
      flag !== TERM_CITATION &&
      !isListedCitationRef(flag) &&
      !isKeyDateCitationRef(flag) &&
      !isProjectDifferenceCitationRef(flag) &&
      !/^\d{1,5}$/.test(flag))
  )
    return reply({ error: "Invalid source request" }, 400);

  const offset = Number(offsetValue);
  // The analysis (for the citation) and the source page are read at once. The page is read without
  // the citation, and the quotation is checked against it here when it lies inside the page, as the
  // source query would check it; only a citation reaching outside the page needs a second read.
  // Errors keep their order: analysis, citation, source, revision, quotation, range.
  const [analysis, source] = await Promise.all([
    analysisId && flag !== null
      ? getAnalysisForUser(authed.userId, id, analysisId)
      : null,
    getContractSourceForUser({
      userId: authed.userId,
      contractId: id,
      offset,
      revision,
      ...(analysisId ? { analysisId } : {}),
    }),
  ]);
  let citation = null;
  if (analysisId && flag !== null) {
    if (!analysis) return reply({ error: "Analysis no longer available" }, 404);
    citation = citationForReport(
      analysis.resultJson,
      id,
      flag === JURISDICTION_CITATION ||
        flag === NOTICE_CITATION ||
        flag === RENEWAL_CITATION ||
        flag === PAYMENT_CITATION ||
        flag === TERM_CITATION
        ? flag
        : isListedCitationRef(flag) ||
            isKeyDateCitationRef(flag) ||
            isProjectDifferenceCitationRef(flag)
          ? flag
          : Number(flag),
    );
    if (!citation || citation.revision !== revision)
      return reply(
        { error: "Verified source quotation unavailable for this finding" },
        422,
      );
  }
  if (!source) return reply({ error: "Source no longer available" }, 404);
  const changed = () =>
    reply(
      {
        error:
          "Source changed. The text used by this analysis is no longer available. Open the current source separately.",
      },
      409,
    );
  if (revision !== null && source.revision !== revision) return changed();
  if (citation) {
    let matches = citationMatchesSourcePage(citation, revision, offset, source);
    if (matches === undefined) {
      const checked = await getContractSourceForUser({
        userId: authed.userId,
        contractId: id,
        offset,
        revision,
        ...(analysisId ? { analysisId } : {}),
        citation,
      });
      if (!checked) return reply({ error: "Source no longer available" }, 404);
      if (checked.revision !== revision) return changed();
      matches = checked.highlightMatches;
    }
    if (!matches)
      return reply(
        {
          error:
            "This quotation could not be verified against the analyzed contract excerpt",
        },
        422,
      );
  }
  if (offset > 0 && offset >= source.totalCharacters)
    return reply({ error: "Source page is out of range" }, 416);
  const end = offset + Array.from(source.text ?? "").length;
  return reply({
    contractId: id,
    revision: source.revision,
    text: source.text ?? "",
    offset,
    totalCharacters: source.totalCharacters,
    nextOffset: end < source.totalCharacters ? end : null,
    previousOffset: offset > 0 ? Math.max(0, offset - SOURCE_PAGE_SIZE) : null,
    extractionWarning: source.extractionWarning,
    highlight:
      citation && citation.start >= offset && citation.end <= end
        ? citation
        : null,
  });
}
