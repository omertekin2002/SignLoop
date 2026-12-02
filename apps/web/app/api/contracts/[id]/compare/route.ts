import { NextResponse } from "next/server";
import { requireUserId } from "@/lib/api-auth";
import { compareDrafts, type DraftComparisonSide } from "@/lib/draft-comparison";
import {
  getAnalysisForUser,
  getContractWithLatestAnalysisForUser,
} from "@/lib/server-db";
import { isUuid } from "@/lib/utils";

/**
 * One owner-scoped side: the contract's current text and extraction warning and its latest stored
 * analysis, or null when the contract is unknown, another user's, has no text or no analysis.
 */
async function loadSide(
  userId: string,
  contractId: string,
): Promise<DraftComparisonSide | null> {
  const contract = await getContractWithLatestAnalysisForUser(userId, contractId);
  if (!contract?.latestAnalysis || !contract.text || !/\S/.test(contract.text)) {
    return null;
  }
  const analysis = await getAnalysisForUser(
    userId,
    contractId,
    contract.latestAnalysis.id,
  );
  if (!analysis) return null;
  return {
    contractId: contract.id,
    text: contract.text,
    extractionWarning: contract.extractionWarning,
    // Not ANALYZED means the text changed after the latest analysis: the page's own stale rule.
    status: contract.status,
    analysis: {
      id: analysis.id,
      createdAt: analysis.createdAt,
      resultJson: analysis.resultJson,
    },
  };
}

/**
 * What changed between an earlier draft (`?earlier=<id>`) and this one, from each contract's latest
 * stored analysis (`compareDrafts`). Read-only: it writes nothing, spends no quota and calls no
 * model. A side whose analysis read an earlier version of its text, or whose contract isn't
 * `ANALYZED`, is reported `stale` and makes the comparison `partial`. A missing, foreign, text-less or unanalysed contract on either side is the same 404, so
 * the answer never says whether another user's id exists; the same id twice or a malformed query
 * is a 400.
 */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const authed = await requireUserId();
  if (authed instanceof NextResponse) return authed;
  const { userId } = authed;
  const reply = (body: unknown, status = 200) =>
    NextResponse.json(body, {
      status,
      headers: { "Cache-Control": "private, no-store" },
    });
  const notFound = () => reply({ error: "Contract not found" }, 404);

  const { id } = await params;
  if (!isUuid(id)) return notFound();

  const query = new URL(req.url).searchParams;
  const earlierId = query.get("earlier");
  if (
    [...query.keys()].some(
      (key) => key !== "earlier" || query.getAll(key).length !== 1,
    ) ||
    !isUuid(earlierId)
  ) {
    return reply(
      { error: "Send ?earlier=<id> naming one earlier draft by its contract id." },
      400,
    );
  }
  if (earlierId.toLowerCase() === id.toLowerCase()) {
    return reply({ error: "Choose a different contract to compare with." }, 400);
  }

  const [earlier, later] = await Promise.all([
    loadSide(userId, earlierId),
    loadSide(userId, id),
  ]);
  if (!earlier || !later) return notFound();

  return reply(compareDrafts(earlier, later));
}
