"use client";

import { RefWords } from "@/components/chat-artifacts";
import { useContext, useId, useState, type FormEvent } from "react";
import { useMessage } from "@assistant-ui/react";
import {
  Ban,
  CircleAlert,
  CircleCheck,
  CircleX,
  CornerDownRight,
  MessageCircleQuestion,
} from "lucide-react";
import { TurnActionsContext } from "@/components/chat-turn-activity";
import { ChatApprovalCard } from "@/components/chat-approval-card";
import { Button } from "@/components/ui/button";
import {
  isContractWriteToolName,
  type OutboundTurnApproval,
  type PlanTurnApproval,
  type PythonTurnApproval,
  type TurnApproval,
  type TurnContractApproval,
  type TurnEffect,
} from "@/lib/chat-approval";
import type { TurnView } from "@/lib/chat-turn-view";
import { openQuestion } from "@/lib/chat-turn-events";
import { cn } from "@/lib/utils";

// What a reply and its owner say to each other, inside the reply: messages added while it worked,
// questions, requests for approval, and what came of them. The cards show what the server read from the
// saved operation. A button sends back only which one was answered.

const COARSE = "[@media(pointer:coarse)]:min-h-11";
const CARD =
  "rounded-card border border-border bg-card p-4 text-sm text-card-foreground";
const HEADING =
  "mt-1 rounded-sm text-base font-semibold leading-6 text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const EYEBROW = "text-xs font-medium uppercase tracking-wide text-primary-text";

/** Where **Review** and an answered card move the focus: the heading of an open request. */
export const REQUEST_HEADING = "[data-open-request] h3";

/** Messages the owner added, and questions that are settled, above the answer that used them. */
export function TurnExchange({ view }: { view: TurnView }) {
  const settled = view.questions.filter(
    (item) => !item.blocking || item.answer !== undefined,
  );
  if (!view.steers.length && !settled.length) return null;
  const live = view.status === "working" || view.status === "verifying" || view.status === "waiting" || view.status === "needs_input";
  return (
    <ul
      aria-label="What was said while SignLoop worked"
      className="my-1 space-y-2 border-l border-border pl-3 text-sm"
    >
      {settled.map((question) => (
        <li key={question.id} className="[overflow-wrap:anywhere]">
          <p className="text-subtle-foreground">{question.text}</p>
          {question.answer === undefined ? null : (
            <p className="whitespace-pre-wrap text-foreground">
              <span className="font-medium">You: </span>
              {question.answer}
            </p>
          )}
        </li>
      ))}
      {view.steers.map((steer) => (
        <li key={steer.id} className="[overflow-wrap:anywhere]">
          <p className="whitespace-pre-wrap text-foreground">
            <span className="font-medium">You: </span>
            {steer.text}
          </p>
          {steer.refs?.length ? <RefWords refs={steer.refs} /> : null}
          <p className="text-xs text-muted-foreground">
            {steer.state === "applied"
              ? "Read by SignLoop"
              : live
                ? "Waiting for the next step"
                : "Not read before the reply ended"}
          </p>
        </li>
      ))}
    </ul>
  );
}

const DESTINATIONS = {
  record_decision: "The contract's Before you sign checklist",
  save_notes: "The contract's notes",
  set_party: "The contract's confirmed party",
  set_jurisdiction: "The contract's confirmed jurisdiction",
} as const;

const localTime = (iso: string) => new Date(iso).toLocaleString();

type CardProps<T extends TurnApproval> = {
  approval: T;
  position: { index: number; total: number };
  busy: "approve" | "deny" | null;
  disabled: boolean;
  decide: (approved: boolean) => void;
};

function answered(approved: boolean) {
  return approved
    ? "Approved. It is done once you answer the other requests."
    : "Declined. It won't be done.";
}

function ContractCard({
  approval,
  position,
  busy,
  disabled,
  decide,
}: CardProps<TurnContractApproval>) {
  return (
    <ChatApprovalCard
      request={{
        approvalId: approval.operationId,
        tool: approval.tool,
        input: approval.input,
        contractTitle: approval.contractTitle,
        ...(approval.decision ? { decision: approval.decision } : {}),
      }}
      unchanged={approval.unchanged}
      context={[
        ...(approval.replaces
          ? [{ label: "Replaces", value: approval.replaces }]
          : []),
        {
          label: "Saved to",
          value: `${DESTINATIONS[approval.tool]} in SignLoop. Nothing is signed or sent to anyone.`,
        },
        { label: "Expires", value: localTime(approval.expiresAt) },
      ]}
      decisionNote={
        approval.decision ? answered(approval.decision.approved) : undefined
      }
      position={position}
      busyDecision={busy}
      disabled={disabled}
      actionClassName={COARSE}
      onApprove={() => decide(true)}
      onDeny={() => decide(false)}
    />
  );
}

const REQUESTS: Record<
  OutboundTurnApproval["tool"],
  { heading: string; label: string; approve: string; deny: string }
> = {
  search_web: { heading: "Send this search?", label: "Search", approve: "Send", deny: "Don't send" },
  read_url: { heading: "Open this page?", label: "Address", approve: "Open", deny: "Don't open" },
  http_get: { heading: "Open this address?", label: "Address", approve: "Open", deny: "Don't open" },
  download_to_workspace: { heading: "Download this file?", label: "Address", approve: "Download", deny: "Don't download" },
  generate_image: { heading: "Request this image?", label: "Description", approve: "Send", deny: "Don't send" },
};
const REASONS: Record<OutboundTurnApproval["reason"], string> = {
  private:
    "This chat holds your private documents, and this request could carry something from them. Read it before it leaves SignLoop.",
  address:
    "SignLoop put this address together itself. Opening it tells that site everything the address contains.",
};

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="grid min-w-0 grid-cols-1 gap-1 sm:grid-cols-[10rem_minmax(0,1fr)] sm:gap-3">
      <dt className="text-[13px] font-medium text-subtle-foreground">{label}</dt>
      <dd className="whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]">
        {value}
      </dd>
    </div>
  );
}

function OutboundCard({
  approval,
  position,
  busy,
  disabled,
  decide,
}: CardProps<OutboundTurnApproval>) {
  const headingId = useId();
  const words = REQUESTS[approval.tool];
  const place =
    position.total > 1 ? `request ${position.index} of ${position.total}` : null;
  const isAddress = approval.tool !== "search_web" && approval.tool !== "generate_image";
  const suffix = place ? <span className="sr-only">, {place}</span> : null;
  return (
    <section aria-labelledby={headingId} className={CARD}>
      <p className={EYEBROW}>
        {approval.decision ? "Answer recorded" : "Approval required"}
      </p>
      <h3 id={headingId} tabIndex={-1} className={HEADING}>
        {words.heading}
        {suffix}
      </h3>
      <p className="mt-2 text-subtle-foreground">{REASONS[approval.reason]}</p>
      <dl className="mt-3 space-y-2.5 border-t border-border pt-3">
        <Row label={words.label} value={approval.text} />
        <Row label={isAddress ? "Site" : "Sent to"} value={approval.destination} />
        {approval.tool === "read_url" ? (
          <Row label="Opened by" value="SignLoop's page reading service" />
        ) : null}
        <Row label="Expires" value={localTime(approval.expiresAt)} />
      </dl>
      {approval.decision ? (
        <p className="mt-4 border-t border-border pt-3 text-muted-foreground">
          {answered(approval.decision.approved)}
        </p>
      ) : (
        <div className="mt-4 flex flex-wrap gap-2 border-t border-border pt-3">
          <Button type="button" size="sm" className={COARSE} disabled={disabled} onClick={() => decide(true)}>
            {busy === "approve" ? "Sending your answer…" : words.approve}
            {suffix}
          </Button>
          <Button type="button" variant="outline" size="sm" className={COARSE} disabled={disabled} onClick={() => decide(false)}>
            {busy === "deny" ? "Sending your answer…" : words.deny}
            {suffix}
          </Button>
        </div>
      )}
    </section>
  );
}

/** The answer counts for every cell of the reply, so the card says so before it is given. */
function PythonCard({ approval, busy, disabled, decide }: CardProps<PythonTurnApproval>) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className={CARD}>
      <p className={EYEBROW}>Approval required</p>
      <h3 id={headingId} tabIndex={-1} className={HEADING}>
        Run Python in this reply?
      </h3>
      <p className="mt-2 text-subtle-foreground">
        SignLoop wrote this code and wants to run it in this chat’s private workspace, which has no
        internet access. If you allow it, this reply may run more cells without asking again.
      </p>
      <dl className="mt-3 space-y-2.5 border-t border-border pt-3">
        {approval.description ? <Row label="What it does" value={approval.description} /> : null}
        <Row label="Expires" value={localTime(approval.expiresAt)} />
      </dl>
      <pre
        // It scrolls inside its own box, so the keyboard must reach it.
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
        tabIndex={0}
        role="region"
        aria-label="The code"
        className="mt-3 max-h-64 overflow-auto whitespace-pre-wrap rounded-button border border-border bg-muted px-3 py-2 font-mono text-xs leading-5 text-foreground [overflow-wrap:anywhere] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {approval.code}
      </pre>
      <div className="mt-4 flex flex-wrap gap-2 border-t border-border pt-3">
        <Button type="button" size="sm" className={COARSE} disabled={disabled} onClick={() => decide(true)}>
          {busy === "approve" ? "Sending your answer…" : "Run it"}
        </Button>
        <Button type="button" variant="outline" size="sm" className={COARSE} disabled={disabled} onClick={() => decide(false)}>
          {busy === "deny" ? "Sending your answer…" : "Don't run"}
        </Button>
      </div>
    </section>
  );
}

function PlanCard({
  approval,
  busy,
  disabled,
  decide,
  change,
}: Omit<CardProps<PlanTurnApproval>, "position"> & { change: () => void }) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className={CARD}>
      <p className={EYEBROW}>Before long work</p>
      <h3 id={headingId} tabIndex={-1} className={HEADING}>
        Start this plan?
      </h3>
      <ol className="mt-3 list-decimal space-y-1 border-t border-border pl-5 pt-3 marker:text-muted-foreground">
        {approval.items.map((item, index) => (
          <li key={index} className="[overflow-wrap:anywhere]">
            {item}
          </li>
        ))}
      </ol>
      <div className="mt-4 flex flex-wrap gap-2 border-t border-border pt-3">
        <Button type="button" size="sm" className={COARSE} disabled={disabled} onClick={() => decide(true)}>
          {busy === "approve" ? "Starting…" : "Start"}
        </Button>
        <Button type="button" variant="outline" size="sm" className={COARSE} disabled={disabled} onClick={change}>
          Change plan
        </Button>
      </div>
    </section>
  );
}

function QuestionCard({
  question,
  disabled,
  answer,
}: {
  question: TurnView["questions"][number];
  disabled: boolean;
  answer: (text: string) => void;
}) {
  const headingId = useId();
  const inputId = useId();
  const [text, setText] = useState("");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (text.trim()) answer(text.trim());
  };
  return (
    <section aria-labelledby={headingId} className={CARD}>
      <p className={cn(EYEBROW, "flex items-center gap-1.5")}>
        <MessageCircleQuestion aria-hidden="true" className="size-4" />
        SignLoop asks
      </p>
      <h3 id={headingId} tabIndex={-1} className={cn(HEADING, "whitespace-pre-wrap [overflow-wrap:anywhere]")}>
        {question.text}
      </h3>
      {question.options.length ? (
        <div className="mt-3 flex flex-wrap gap-2">
          {question.options.map((option) => (
            <Button
              key={option}
              type="button"
              variant="outline"
              size="sm"
              disabled={disabled}
              className={cn(COARSE, "h-auto min-h-8 max-w-full whitespace-normal py-1.5 text-left [overflow-wrap:anywhere]")}
              onClick={() => answer(option)}
            >
              {option}
            </Button>
          ))}
        </div>
      ) : null}
      <form onSubmit={submit} className="mt-3 flex flex-wrap items-end gap-2">
        <label htmlFor={inputId} className="sr-only">
          Your answer
        </label>
        <input
          id={inputId}
          value={text}
          onChange={(event) => setText(event.target.value)}
          maxLength={8_000}
          placeholder="Your answer"
          className="h-10 min-w-0 flex-1 basis-48 rounded-button border border-input bg-background px-3 text-base text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:text-sm [@media(pointer:coarse)]:min-h-11"
        />
        <Button type="submit" size="sm" className={cn("h-10", COARSE)} disabled={disabled || !text.trim()}>
          Answer
        </Button>
      </form>
    </section>
  );
}

/** What waits for the owner. Only the chat's newest reply can still be answered. */
export function TurnRequests({ view }: { view: TurnView }) {
  const actions = useContext(TurnActionsContext);
  const isLast = useMessage((state) => state.isLast);
  if (!actions?.answer || !isLast || view.status !== "needs_input") return null;
  const { request, answer, decide, changePlan } = actions;
  const question = openQuestion(view);
  const { approvals } = view;
  if (!question && !approvals.length) return null;
  const open = approvals.filter((item) => !item.decision);
  const disabled = Boolean(request?.busy);
  const busyOn = (id: string) =>
    request?.busy && request.id === id
      ? request.approved
        ? ("approve" as const)
        : ("deny" as const)
      : null;
  // Only for changes the owner has in full in front of them.
  const all = open.length > 1 && open.every(({ kind }) => kind === "contract");
  return (
    <div role="group" aria-label="Waiting for you" className="mt-2 space-y-3">
      {question ? (
        <div data-open-request={question.id}>
          <QuestionCard
            key={question.id}
            question={question}
            disabled={disabled}
            answer={(text) => answer(view.runId, question.id, text)}
          />
        </div>
      ) : null}
      {approvals.length ? (
        <ol className="space-y-3">
          {approvals.map((approval, index) => {
            const shared = {
              position: { index: index + 1, total: approvals.length },
              busy: busyOn(approval.operationId),
              disabled,
              decide: (approved: boolean) =>
                decide(view.runId, [approval], approved),
            };
            return (
              <li
                key={approval.operationId}
                {...(approval.decision
                  ? {}
                  : { "data-open-request": approval.operationId })}
              >
                {approval.kind === "plan" ? (
                  <PlanCard {...shared} approval={approval} change={changePlan} />
                ) : approval.kind === "python" ? (
                  <PythonCard {...shared} approval={approval} />
                ) : approval.kind === "outbound" &&
                  Object.hasOwn(REQUESTS, approval.tool) ? (
                  <OutboundCard {...shared} approval={approval} />
                ) : approval.kind === "contract" &&
                  isContractWriteToolName(approval.tool) ? (
                  <ContractCard {...shared} approval={approval} />
                ) : (
                  // From a newer release than this page. Never approve what cannot be shown.
                  <p className={CARD}>
                    Reload the page to see this request before you answer it.
                  </p>
                )}
              </li>
            );
          })}
        </ol>
      ) : null}
      {all ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={COARSE}
          disabled={disabled}
          onClick={() => decide(view.runId, open, true)}
        >
          Approve all {open.length}
        </Button>
      ) : null}
      {request?.error && request.runId === view.runId ? (
        <p role="alert" className="text-sm text-destructive">
          {request.error}
        </p>
      ) : null}
    </div>
  );
}

const OUTCOMES: Record<
  TurnEffect["state"],
  { icon: typeof CircleCheck; tone: string; label: string }
> = {
  succeeded: { icon: CircleCheck, tone: "text-success", label: "Done" },
  failed: { icon: CircleX, tone: "text-destructive", label: "Not done" },
  denied: { icon: Ban, tone: "text-muted-foreground", label: "Declined" },
  obsolete: { icon: Ban, tone: "text-muted-foreground", label: "Cancelled" },
  unknown: { icon: CircleAlert, tone: "text-highlight", label: "Not certain" },
};

/** What the owner's decisions led to, from the saved receipts, whatever the reply says. */
export function TurnEffects({ view }: { view: TurnView }) {
  const { effects, status } = view;
  if (!effects.length && !view.revised) return null;
  const kept =
    status === "cancelled" && effects.some(({ state }) => state === "succeeded");
  return (
    <div className="mt-2 text-sm">
      {kept ? (
        <p className="text-subtle-foreground">
          Actions already done are not undone:
        </p>
      ) : null}
      {effects.length ? (
        <ul aria-label="What was done" className="mt-1 space-y-1.5">
          {effects.map((effect) => {
            const { icon: Icon, tone, label } =
              OUTCOMES[effect.state] ?? OUTCOMES.unknown;
            return (
              <li key={effect.operationId} className="flex items-start gap-2">
                <Icon aria-hidden="true" className={cn("mt-[3px] size-4 shrink-0", tone)} />
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  <span className="font-medium">{label}</span> · {effect.summary}
                </span>
              </li>
            );
          })}
        </ul>
      ) : null}
      {view.revised ? (
        <p className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
          <CornerDownRight aria-hidden="true" className="size-3.5" />
          Revised after checking what was done
        </p>
      ) : null}
    </div>
  );
}
