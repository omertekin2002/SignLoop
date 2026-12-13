import { after, NextResponse } from "next/server";
import { parseJsonBody, requireUserId } from "@/lib/api-auth";
import { isPartyBody, MAX_PARTY_LENGTH, parsePartyUpdate } from "@/lib/contract-party";
import { parseJurisdictionUpdate } from "@/lib/regional-comparisons";
import {
  deleteContractForUser,
  getContractByIdForUser,
  setContractJurisdictionForUser,
  setContractPartyForUser,
} from "@/lib/server-db";
import { flushStorageDeletions } from "@/lib/storage-cleanup";
import { isUuid } from "@/lib/utils";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const authed = await requireUserId();
  if (authed instanceof NextResponse) return authed;
  const { userId } = authed;

  const { id } = await params;
  if (!isUuid(id)) {
    return NextResponse.json({ error: "Contract not found" }, { status: 404 });
  }
  const contract = await getContractByIdForUser(
    userId,
    id,
    Number(new URL(req.url).searchParams.get("analysisOffset") ?? 0),
  );
  if (!contract) {
    return NextResponse.json({ error: "Contract not found" }, { status: 404 });
  }

  // The detail UI renders analysis metadata and never consumes the extracted source text.
  // Keep that potentially large, confidential payload server-side for the analysis route.
  return NextResponse.json(contract);
}

/**
 * Confirm, change, or clear one thing the owner says about the contract. The body carries exactly
 * one of:
 * - `{ "jurisdiction": string | null }`: analyses run afterwards receive it as their region;
 *   existing reports are left as they are.
 * - `{ "party": string | null }`: the party the owner is, exactly one of the latest analysis's
 *   parties (409 otherwise, or with no analysis). Nothing else reads it in this slice.
 */
export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const authed = await requireUserId();
  if (authed instanceof NextResponse) return authed;
  const { userId } = authed;

  const { id } = await params;
  if (!isUuid(id)) {
    return NextResponse.json({ error: "Contract not found" }, { status: 404 });
  }
  const body = await parseJsonBody<unknown>(req);
  const partyUpdate = parsePartyUpdate(body);
  if (partyUpdate) {
    const saved = await setContractPartyForUser({
      userId,
      contractId: id,
      party: partyUpdate.party,
    });
    if (saved.status === "not_found") {
      return NextResponse.json({ error: "Contract not found" }, { status: 404 });
    }
    if (saved.status === "not_listed") {
      return NextResponse.json(
        {
          error:
            "Pick one of the parties the latest analysis names. Run an analysis first if there is none.",
        },
        { status: 409 },
      );
    }
    if (saved.status === "conflict") {
      return NextResponse.json(
        { error: "The confirmed party changed in another tab. Refresh and try again." },
        { status: 409 },
      );
    }
    const { status: _status, ...party } = saved;
    return NextResponse.json(party);
  }
  if (isPartyBody(body)) {
    return NextResponse.json(
      {
        error: `Send { "party": name } with a party of at most ${MAX_PARTY_LENGTH} characters, or null to clear it.`,
      },
      { status: 400 },
    );
  }

  const update = parseJurisdictionUpdate(body);
  if (!update) {
    return NextResponse.json(
      {
        error:
          'Send { "jurisdiction": name } with a jurisdiction of at most 100 characters, or null to clear it.',
      },
      { status: 400 },
    );
  }

  const saved = await setContractJurisdictionForUser({
    userId,
    contractId: id,
    jurisdiction: update.jurisdiction,
  });
  if (!saved) {
    return NextResponse.json({ error: "Contract not found" }, { status: 404 });
  }
  return NextResponse.json(saved);
}

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const authed = await requireUserId();
  if (authed instanceof NextResponse) return authed;
  const { userId } = authed;

  const { id } = await params;
  if (!isUuid(id)) {
    return NextResponse.json({ error: "Contract not found" }, { status: 404 });
  }

  const result = await deleteContractForUser({ userId, contractId: id });

  if (!result.deleted) {
    return NextResponse.json({ error: "Contract not found" }, { status: 404 });
  }

  after(() => flushStorageDeletions().then(() => {}));
  return NextResponse.json({ success: true });
}
