import { NextResponse } from "next/server";
import { parseJsonBody, parsePaginationParams, requireUserId } from "@/lib/api-auth";
import { createContractForUser, listContractsByUserId } from "@/lib/server-db";
import {
  CONTRACT_ADDED_FILTERS,
  CONTRACT_DECISION_FILTERS,
  CONTRACT_STATUS_FILTERS,
  isContractAddedFilter,
  isContractDecisionFilter,
  isContractStatusFilter,
  MAX_CONTRACT_SEARCH_LENGTH,
} from "@/lib/contract-search";
import { EarlierDraftNotFoundError, ProjectNotFoundError } from "@/lib/errors";
import { isUuid } from "@/lib/utils";

export async function GET(req: Request) {
  const authed = await requireUserId();
  if (authed instanceof NextResponse) return authed;
  const { userId } = authed;

  const { searchParams } = new URL(req.url);
  // A blank search is no search; a title search spans every contract, standalone or in a project.
  const search = searchParams.get("q")?.trim() || null;
  if (search && [...search].length > MAX_CONTRACT_SEARCH_LENGTH) {
    return NextResponse.json(
      { error: `Search must be at most ${MAX_CONTRACT_SEARCH_LENGTH} characters` },
      { status: 400 },
    );
  }

  // Filters are fixed presets; anything else is refused here, so only known values reach the SQL.
  const status = searchParams.get("status");
  if (status !== null && !isContractStatusFilter(status)) {
    return NextResponse.json(
      { error: `Status must be one of: ${Object.keys(CONTRACT_STATUS_FILTERS).join(", ")}` },
      { status: 400 },
    );
  }
  const added = searchParams.get("added");
  if (added !== null && !isContractAddedFilter(added)) {
    return NextResponse.json(
      { error: `Added must be one of: ${Object.keys(CONTRACT_ADDED_FILTERS).join(", ")}` },
      { status: 400 },
    );
  }
  const decisions = searchParams.get("decisions");
  if (decisions !== null && !isContractDecisionFilter(decisions)) {
    return NextResponse.json(
      { error: `Decisions must be one of: ${Object.keys(CONTRACT_DECISION_FILTERS).join(", ")}` },
      { status: 400 },
    );
  }

  const result = await listContractsByUserId(
    userId,
    parsePaginationParams(req),
    searchParams.get("standalone") === "true",
    search,
    { status, added, decisions },
  );
  return NextResponse.json(result);
}

export async function POST(req: Request) {
  const authed = await requireUserId();
  if (authed instanceof NextResponse) return authed;
  const { userId } = authed;

  const body = await parseJsonBody<{
    title?: string;
    projectId?: string | null;
    revisionOf?: string | null;
  }>(req);
  if (!body) {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const title = typeof body.title === "string" && body.title.trim() ? body.title.trim() : "Untitled Contract";

  // Validate projectId is a UUID (or absent) before it reaches the uuid-typed query, which would
  // otherwise throw 22P02 and surface as an unhandled 500.
  const projectId = body.projectId ?? null;
  if (projectId !== null && !isUuid(projectId)) {
    return NextResponse.json({ error: "Invalid project id" }, { status: 400 });
  }

  // The owner's earlier draft this contract revises. It is set only here, at creation; the project
  // is still the caller's projectId, never taken from the earlier draft.
  const revisionOf = body.revisionOf ?? null;
  if (revisionOf !== null && !isUuid(revisionOf)) {
    return NextResponse.json({ error: "Invalid earlier draft id" }, { status: 400 });
  }

  try {
    const contract = await createContractForUser({
      userId,
      title,
      projectId,
      ...(revisionOf ? { revisionOf } : {}),
    });

    return NextResponse.json(contract, { status: 201 });
  } catch (error: unknown) {
    if (error instanceof ProjectNotFoundError) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    if (error instanceof EarlierDraftNotFoundError) {
      return NextResponse.json({ error: "Earlier draft not found" }, { status: 404 });
    }
    throw error;
  }
}
