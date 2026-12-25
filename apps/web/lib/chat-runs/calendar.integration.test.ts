import { database, db, setupTaskDatabase, taskOwner } from "./test-database";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
vi.mock("./retry-policy", async (original) => ({
  ...(await original<typeof import("./retry-policy")>()),
  inlinePause: () => 5,
}));
import { task } from "./test-worker";
import { syntheticCalendar } from "./test-calendar";
import type { VercelPoolClient } from "@vercel/postgres";
import { acceptRun, getActiveRunId, getRunSnapshot, insertRun } from "./store";
import { submitCommand } from "./commands";
import { getActions } from "./artifacts";
import { taskContext } from "./context";
import { prepareAction } from "./decide";
import { claimOperation, saveStep } from "./operations";
import { calendarProblem } from "./calendar/access";
import { disconnectCalendar } from "./calendar/connection";
import { calendarEventId } from "./calendar/google";
import type { CalendarMode, CalendarSelection } from "./calendar/types";
import { getAccountExportForUser } from "../server-db";

async function start(mode:CalendarMode="invite", options:{send?:boolean; text?:string}={}) {
  const owner=await taskOwner();
  const google=await syntheticCalendar(owner.userId,options.send);
  const text=options.text??google.request(mode);
  const t=await task(text,google.script(mode),{owner,calendar:google.task(mode)});
  return {...t,google,owner};
}

async function proposal() {
  const t=await start();
  await t.advanceMany(6);
  const before=(await t.snapshot())!;
  expect(before,before.message).toMatchObject({
    status:"needs_input",
    approvals:[{kind:"calendar",tool:"send_invitation",cost:0,account:t.google.account,input:t.google.invitation}],
  });
  const operationId=before.approvals![0]!.operationId;
  expect(t.google.inserts).toHaveLength(0);
  expect(t.google.control.lookups).toBe(1);
  expect(JSON.stringify(before)).not.toMatch(/approvalId|binding|signature|synthetic-access-token|synthetic-refresh-token|dispatchKey/i);
  const choose=(approved=true)=>({type:"approval" as const,approved,operationId});
  return {...t,operationId,before,choose,check:{type:"reconcile" as const,operationId}};
}

database("Google Calendar in saved tasks",()=>{
  setupTaskDatabase();
  afterEach(()=>vi.unstubAllGlobals());

  it("writes a private draft without any provider call, external tool or approval",async()=>{
    const t=await start("draft",{send:false});
    await t.drain();
    expect(t.google.calls).toEqual([]);
    expect(t.tools.flat()).toContain("draft_invitation");
    expect(t.tools.flat()).not.toContain("calendar_free_busy");
    expect(t.tools.flat()).not.toContain("send_invitation");
    expect(await t.snapshot()).toMatchObject({status:"completed"});
    const answer=(await t.turn())![1]!.content;
    expect(answer).toContain("Private draft");
    expect(answer).toContain(t.google.invitation.title);
    expect(answer).toContain(t.google.invitation.attendees[0]);
    const data=await getAccountExportForUser(t.userId);
    expect(data).toMatchObject({calendarConnection:{email:t.google.account.email,canSend:false},
      calendarDrafts:[{runId:t.id,invitation:t.google.invitation}]});
    expect(JSON.stringify(data)).not.toMatch(/ya29|synthetic-refresh-token|subject_digest|token_version|nonce_digest|approvalId/);
  });

  // The slot and guests come from the composer's fields. A time, zone or address
  // in the message changes nothing the task binds.
  it("drafts the composer's slot and guests whatever the message names",async()=>{
    const text="Design review on 2027-01-05 at 16:00 America/New_York with carol@example.net. Leave out bob@example.com.";
    const t=await start("draft",{send:false,text});
    expect((await t.load()).input.calendar).toEqual(t.google.task("draft"));
    await t.drain();
    expect(t.google.calls).toEqual([]);
    expect(await getActions(t)).toMatchObject([
      {tool:"draft_invitation",state:"succeeded",input:{title:"Design review",description:"Review the revised layout."},
        result:{invitation:t.google.invitation}},
    ]);
    const answer=(await t.turn())![1]!.content;
    expect(answer).toContain("Guests · `guest@example.org`");
    expect(answer).not.toMatch(/carol|bob@|America\/New_York|2027-01-05|16:00/);
  });

  it("keeps an invite task a private draft for good when its message vetoes sending",async()=>{
    const owner=await taskOwner();
    const g=await syntheticCalendar(owner.userId);
    const t=await task("Design review at 11:00. Don't invite bob@example.com.",g.script("draft"),{owner,calendar:g.task("invite")});
    await t.drain();
    expect(g.calls).toEqual([]);
    expect(t.tools.flat()).not.toContain("calendar_free_busy");
    expect(t.tools.flat()).not.toContain("send_invitation");
    expect(await t.snapshot()).toMatchObject({status:"completed",input:{calendar:g.task("invite")}});
    const answer=(await t.turn())![1]!.content;
    expect(answer).toMatch(/^\*\*Private draft\.\*\*/);
    expect(answer).toContain("Guests · `guest@example.org`");
    expect(answer).not.toContain("bob@example.com");
  });

  it("replays the same composer fields and conflicts on any other window or guests",async()=>{
    const owner=await taskOwner();
    const g=await syntheticCalendar(owner.userId,false);
    const turnId=randomUUID();
    const fields:CalendarSelection={accountId:g.account.id,...g.fields("draft")};
    const input=(calendar:CalendarSelection)=>({text:g.request("draft"),files:[],budgetMinutes:30 as const,calendar});
    const accepted=await acceptRun(owner,turnId,input(fields));
    if (!("id" in accepted)) throw Error("unexpected replay");
    expect(accepted.duplicate).toBe(false);
    const stored=(await getRunSnapshot(owner.userId,accepted.id))!.input;
    expect(stored.calendar).toEqual(g.task("draft"));
    // The same fields, however written, and the stored task itself replay.
    for (const same of [fields, {...fields,accountId:fields.accountId.toUpperCase(),slot:{...fields.slot,timeZone:"europe/istanbul"},
      guests:[" Guest@Example.org","guest@example.org"]}])
      expect(await acceptRun(owner,turnId,input(same))).toEqual({id:accepted.id,duplicate:true});
    expect(await acceptRun(owner,turnId,stored)).toEqual({id:accepted.id,duplicate:true});
    // Any other window or guest list is another task.
    const nextDay=new Date(Date.parse(g.date)+86_400_000).toISOString().slice(0,10);
    for (const other of [
      {...fields,slot:{...fields.slot,end:"10:45"}},
      {...fields,slot:{...fields.slot,start:"09:30"}},
      {...fields,slot:{...fields.slot,date:nextDay}},
      {...fields,slot:{...fields.slot,timeZone:"Europe/London"}},
      {...fields,guests:["other@example.org"]},
      {...fields,guests:["guest@example.org","other@example.org"]},
      {...fields,mode:"availability" as const,guests:[]},
    ]) await expect(acceptRun(owner,turnId,input(other))).rejects.toMatchObject({code:"conflict"});
    await expect(acceptRun(owner,turnId,{...stored,calendar:{...stored.calendar!,guests:["other@example.org"]}}))
      .rejects.toMatchObject({code:"conflict"});
  });

  it("stores only the exact window and guests the composer's fields bind",async()=>{
    const owner=await taskOwner();
    const g=await syntheticCalendar(owner.userId,false);
    const input={text:g.request("draft"),files:[],budgetMinutes:30 as const,calendar:{accountId:g.account.id,...g.fields("draft")}};
    const bound=g.task("draft");
    for (const other of [
      {...bound,window:{...bound.window,start:bound.window.start.replace("+03:00","+02:00")}},
      {...bound,window:{...bound.window,end:g.date+"T10:45:00+03:00"}},
      {...bound,window:{...bound.window,timeZone:"Asia/Istanbul"}},
      {...bound,guests:["other@example.org"]},
      {...bound,guests:[]},
      {...bound,mode:"invite" as const},
      {...bound,account:{...bound.account,id:randomUUID()}},
    ]) await expect(insertRun(db() as unknown as VercelPoolClient,owner.threadId,randomUUID(),input,false,undefined,other))
      .rejects.toMatchObject({code:"invalid"});
    expect(await getActiveRunId(owner)).toBeNull();
  });

  it("names the first problem with composer fields that don't bind, and accepts none of them",async()=>{
    const owner=await taskOwner();
    const g=await syntheticCalendar(owner.userId);
    const fields:CalendarSelection={accountId:g.account.id,...g.fields("invite")};
    expect(await calendarProblem(owner.userId,fields)).toBeNull();
    const yesterday=new Date(Date.now()-86_400_000).toISOString().slice(0,10);
    const cases:[CalendarSelection,{field:string;problem:string}][]=[
      [{...fields,slot:{...fields.slot,date:yesterday}},{field:"start",problem:"Choose a start time in the future."}],
      [{...fields,slot:{...fields.slot,end:"09:00"}},{field:"end",problem:"The end time must be after the start time, on the same day."}],
      [{...fields,slot:{...fields.slot,timeZone:"Mars/Olympus_Mons"}},{field:"timeZone",problem:"Choose a time zone from the list."}],
      [{...fields,guests:["Owner@Example.com"]},{field:"guests",problem:"owner@example.com is your connected account, the organizer. List only the guests."}],
      [{...fields,guests:["a!b@example.com"]},{field:"guests",problem:"a!b@example.com isn't a valid email address."}],
      [{...fields,mode:"availability",guests:["guest@example.org"]},{field:"guests",problem:"Checking availability takes no guests."}],
    ];
    for (const [selection,problem] of cases) {
      expect(await calendarProblem(owner.userId,selection)).toEqual(problem);
      await expect(acceptRun(owner,randomUUID(),{text:g.request("invite"),files:[],budgetMinutes:30,calendar:selection}))
        .rejects.toMatchObject({code:"calendar"});
    }
    expect(await getActiveRunId(owner)).toBeNull();
  });

  it("requires the window and the mode's guest list on every calendar task",async()=>{
    const t=await start("draft",{send:false});
    for (const change of [
      "input_json #- '{calendar,window}'",
      `jsonb_set(input_json,'{calendar,window}','"${t.google.slot.start}"')`,
      "input_json #- '{calendar,guests}'",
      `jsonb_set(input_json,'{calendar,guests}','"guest@example.org"')`,
      `jsonb_set(input_json,'{calendar,guests}','[]')`,
      `jsonb_set(input_json,'{calendar,guests}','["a@example.org","b@example.org","c@example.org","d@example.org","e@example.org","f@example.org"]')`,
      `jsonb_set(input_json,'{calendar,mode}','"availability"')`,
    ]) await expect(db().query(`UPDATE chat_runs SET input_json=${change} WHERE id=$1`,[t.id])).rejects.toMatchObject({code:"23514"});
    expect((await db().query(
      `UPDATE chat_runs SET input_json=jsonb_set(jsonb_set(input_json,'{calendar,mode}','"availability"'),'{calendar,guests}','[]') WHERE id=$1`,
      [t.id])).rowCount).toBe(1);
  });

  it.each([true,false])("looks up only the primary calendar without asking for sending permission (busy %s)",async(busy)=>{
    const t=await start("availability",{send:false});
    t.google.control.busy=busy;
    await t.drain();
    expect(t.google.unexpected).toEqual([]);
    expect(t.google.inserts).toHaveLength(0);
    expect(t.google.control.lookups).toBe(1);
    expect(t.tools[0]!.sort()).toEqual(["ask_owner","calendar_free_busy","update_plan"]);
    expect(await t.snapshot()).toMatchObject({status:"completed"});
    expect((await t.turn())![1]!.content).toContain(busy?"Busy":"Free");
  });

  it.each([false,true])("binds an exact approval, rechecks the slot and verifies the event by id (lost response %s)",async(lost)=>{
    const t=await proposal();
    const g=t.google;
    g.control.loseAck=lost;
    const command={commandId:randomUUID(),expectedVersion:t.before.version,action:t.choose()};
    const receipt=await submitCommand(t.userId,t.id,command);
    expect(await submitCommand(t.userId,t.id,command)).toEqual({...receipt,duplicate:true});
    await expect(t.command(t.choose(false))).rejects.toMatchObject({code:"stale"});
    // Between approval and the claim, pausing would abort the send's checks and spend its reservation.
    await expect(t.command({type:"pause"})).rejects.toMatchObject({code:"unsettled"});
    const fetches=(await t.load()).usage.httpFetches;
    await t.advance();
    // Identity, free/busy, insert and read-back (a lost response is read back the same way).
    expect((await t.load()).usage.httpFetches-fetches).toBe(4);
    // The one invitation is decided: a new direction could never act in this task.
    await expect(t.command({type:"steer",text:"Make it 11:00 to 11:30 instead."})).rejects.toMatchObject({code:"decided"});
    await t.drain();
    expect(g.unexpected).toEqual([]);
    const eventId=calendarEventId(t.operationId);
    expect(g.inserts).toMatchObject([{id:eventId,summary:g.invitation.title,description:g.invitation.description,attendees:[{email:"guest@example.org"}]}]);
    expect(g.reads).toEqual([eventId]);
    expect(g.control).toMatchObject({lookups:2,credentials:2});
    expect(await t.snapshot()).toMatchObject({status:"completed",effects:[{state:"succeeded"}]});
    const answer=(await t.turn())![1]!.content;
    expect(answer).toContain("Event created");
    expect(answer).toContain("Delivery to each inbox is unverified");
    expect(t.reviews).toHaveLength(1);
    expect(JSON.stringify([...t.prompts,...t.reviews])).not.toMatch(/synthetic-access-token|synthetic-refresh-token|synthetic-approval-secret|subject_digest/);
    expect(await acceptRun(t.owner,t.turnId,t.input)).toMatchObject({duplicate:true,id:t.id});
  });

  it("never offers another send, web access, code or other fallback after a denial",async()=>{
    const t=await proposal();
    await t.command(t.choose(false));
    await expect(t.command({type:"steer",text:"Send it to guest@example.org anyway."})).rejects.toMatchObject({code:"decided"});
    await t.drain();
    expect(t.google.inserts).toEqual([]);
    expect(t.tools.flat().filter(n=>n==="send_invitation")).toHaveLength(1);
    expect(t.tools.flat().some(n=>/web|read_url|run_code|http_get|browse_page|create_file/.test(n))).toBe(false);
    expect((await t.snapshot())!.effects).toMatchObject([{state:"denied"}]);
    expect((await t.turn())![1]!.content).toMatch(/declined/);
  });

  it("parks an unresolved event and accepts only read-back of that operation", async()=>{
    const t=await proposal();
    const g=t.google;
    g.control.loseAck=true;
    g.control.hideEvent=true;
    await t.command(t.choose());
    await t.advanceMany(1);
    expect(await t.snapshot()).toMatchObject({status:"needs_input",effects:[{state:"unknown"}]});
    expect(await t.advance()).toMatchObject({state:"sleep"});
    expect(g.reads).toHaveLength(1);
    await expect(t.command({...t.check,operationId:randomUUID()})).rejects.toMatchObject({code:"stale"});
    await expect(t.command({type:"steer",text:"Send again."})).rejects.toMatchObject({code:"unsettled"});
    g.control.hideEvent=false;
    await t.command(t.check);
    await t.drain();
    expect(g.reads).toEqual([calendarEventId(t.operationId),calendarEventId(t.operationId)]);
    expect(g.inserts).toHaveLength(1);
    expect(await t.snapshot()).toMatchObject({status:"completed",effects:[{state:"succeeded"}]});
  });

  it("recovers a worker loss after dispatch and rejects its late receipt",async()=>{
    const t=await proposal();
    await t.command(t.choose());
    const run=await t.load();
    const prepared=prepareAction(run,await taskContext(run),new AbortController().signal);
    const lease=await claimOperation(run,prepared.operation);
    const late=await prepared.execute(lease);
    expect(t.google.inserts).toHaveLength(1);
    const action=(await getActions(run)).at(-1);
    expect(action).toMatchObject({state:"executing",receipt:{status:"unknown",eventId:calendarEventId(t.operationId)}});
    // A claimed send may be in flight: followers are told at once, and the owner
    // can't change direction or pause until it is read back.
    const claimed=(await t.snapshot())!;
    expect(claimed).toMatchObject({message:expect.stringMatching(/^Sending the approved invitation/),
      effects:[{state:"executing",summary:expect.stringMatching(/sending now/)}]});
    expect((await db().query("SELECT message FROM chat_run_events WHERE run_id=$1 AND seq=$2",[t.id,claimed.lastSeq])).rows)
      .toEqual([{message:claimed.message}]);
    await expect(t.command({type:"steer",text:"Make it 11:00 instead."})).rejects.toMatchObject({code:"unsettled"});
    await expect(t.command({type:"pause"})).rejects.toMatchObject({code:"unsettled"});
    await t.restart();
    await t.drain();
    await expect(saveStep(lease,late)).rejects.toMatchObject({code:"stale"});
    expect(t.google.inserts).toHaveLength(1);
    expect(t.google.reads).toHaveLength(2);
    expect(await t.snapshot()).toMatchObject({status:"completed"});
  });

  it.each(["busy","down","identity","disabled","revoked","changed"] as const)("blocks approved work before sending when the connection, time or draft changed (%s)",async(reason)=>{
    const t=await proposal();
    await t.command(t.choose());
    const g=t.google;
    if(reason==="busy")g.control.busy=true;
    if(reason==="down")g.control.preflightFailure=true;
    if(reason==="identity")g.control.differentOwner=true;
    if(reason==="disabled")vi.stubEnv("CHAT_TASK_CALENDAR_SEND","0");
    if(reason==="revoked")expect(await disconnectCalendar(t.userId,g.account.id)).toEqual({revoked:true});
    if(reason==="changed") await db().query(`UPDATE chat_run_actions SET result_json=jsonb_set(result_json,'{invitation,title}','"Other"')
      WHERE run_id=$1 AND tool='draft_invitation'`,[t.id]);
    await t.drain();
    expect(g.inserts).toHaveLength(0);
    expect(g.reads).toHaveLength(0);
    expect((await t.snapshot())!.status).not.toBe("completed");
    expect((await t.turn())![1]!.content).not.toMatch(/Event created/);
  });

  it("reads an uncertain send back outside the fetch budget and settles honestly once its checks run out",async()=>{
    const t=await proposal();
    const g=t.google;
    g.control.loseAck=true;
    g.control.hideEvent=true;
    await t.command(t.choose());
    await t.advanceMany(1);
    expect(await t.snapshot()).toMatchObject({status:"needs_input",effects:[{state:"unknown"}]});
    const fetches=(await t.load()).usage.httpFetches;
    // Each owner check reads the event once and spends none of the run's fetches.
    for (let i=0;i<3;i++){
      await t.command(t.check);
      expect(await t.advance()).toEqual({state:"advance"});
      expect(await t.snapshot()).toMatchObject({status:"needs_input",effects:[{state:"unknown"}]});
    }
    expect((await t.load()).usage.httpFetches).toBe(fetches);
    expect(g.reads).toHaveLength(4);
    // Seven read-backs are used. The owner's check takes the last one; when that still
    // can't confirm the event, the task settles at once with the outcome unknown instead
    // of offering a check that can no longer run. It never hands the send back to the
    // model and never inserts again.
    const action=(await getActions(await t.load())).find(a=>a.tool==="send_invitation")!;
    for (let i=1;i<=4;i++) await db().query(
      `INSERT INTO chat_run_attempts(run_id,generation,action_id,operation,reservation,outcome,finished_at)
       VALUES ($1,$2,$3,'reconcile','{}','failed',now())`,[t.id,-i,action.id]);
    await t.command(t.check);
    const decisions=t.prompts.length;
    await t.drain();
    expect(t.prompts).toHaveLength(decisions);
    expect(g.reads).toHaveLength(5);
    expect(g.inserts).toHaveLength(1);
    const after=(await t.snapshot())!;
    expect(after.status).not.toBe("completed");
    expect(after.effects).toMatchObject([{state:"unknown"}]);
    expect((await t.turn())![1]!.content).toMatch(/couldn't be checked again/);
  });

  it("stops a claimed send when the connection is removed before the request starts",async()=>{
    const t=await proposal();
    const g=t.google;
    await t.command(t.choose());
    // A disconnect that commits between the claim and the request: the connection
    // goes in the same transaction that claims the send, so only the recheck sees it.
    await db().query(`CREATE OR REPLACE FUNCTION test_drop_calendar() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        DELETE FROM calendar_connections WHERE user_id=(SELECT th.user_id FROM chat_runs r
          JOIN chat_threads th ON th.id=r.thread_id WHERE r.id=NEW.run_id);
        RETURN NEW;
      END $$`);
    await db().query(`CREATE TRIGGER test_drop_calendar AFTER INSERT ON chat_run_events FOR EACH ROW
      WHEN (NEW.message LIKE 'Sending the approved invitation%') EXECUTE FUNCTION test_drop_calendar()`);
    try {
      await t.drain();
    } finally {
      await db().query("DROP TRIGGER IF EXISTS test_drop_calendar ON chat_run_events");
      await db().query("DROP FUNCTION IF EXISTS test_drop_calendar()");
    }
    expect(g.inserts).toHaveLength(0);
    expect(g.reads).toHaveLength(0);
    const after=(await t.snapshot())!;
    expect(after.status).not.toBe("completed");
    expect(after.effects).toMatchObject([{state:"failed",summary:expect.stringMatching(/ended before sending\. The invitation was not sent/)}]);
  });

  it("retries a transient Google failure once before the claim, then sends exactly once",async()=>{
    const t=await proposal();
    const g=t.google;
    g.control.transientUserinfo=1;
    g.control.transientFreeBusy=1;
    await t.command(t.choose());
    const before=(await t.load()).usage.httpFetches;
    await t.advance();
    // Identity (refused, then accepted), free/busy (refused, then free), insert and read-back.
    expect((await t.load()).usage.httpFetches-before).toBe(6);
    await t.drain();
    expect(g.unexpected).toEqual([]);
    expect(g.inserts).toHaveLength(1);
    expect(g.control).toMatchObject({lookups:3,credentials:3});
    expect(await t.snapshot()).toMatchObject({status:"completed",effects:[{state:"succeeded"}]});
  });

  it("accepts a Meet link Google adds and a guest group still expanding on read-back",async()=>{
    const t=await proposal();
    t.google.control.meet=true;
    await t.command(t.choose());
    await t.drain();
    expect(t.google.inserts).toHaveLength(1);
    expect(t.google.reads).toHaveLength(1);
    expect(await t.snapshot()).toMatchObject({status:"completed",effects:[{state:"succeeded"}]});
  });

  it("reads the event back instead of settling when the send step times out after the claim",async()=>{
    const t=await proposal();
    const g=t.google;
    await t.command(t.choose());
    // The step's own deadline is the first timer the next advance creates.
    const step=new AbortController();
    const timeout=vi.spyOn(AbortSignal,"timeout").mockImplementationOnce(()=>step.signal);
    g.control.onInsert=async()=>{ step.abort(new DOMException("The operation timed out.","TimeoutError")); };
    try {
      expect(await t.advance()).toEqual({state:"advance"});
    } finally {
      timeout.mockRestore();
      g.control.onInsert=undefined;
    }
    expect(g.inserts).toHaveLength(1);
    expect(g.reads).toHaveLength(0);
    expect((await t.snapshot())!.effects).toMatchObject([{state:"unknown"}]);
    await t.drain();
    expect(g.inserts).toHaveLength(1);
    expect(g.reads).toEqual([calendarEventId(t.operationId)]);
    expect(await t.snapshot()).toMatchObject({status:"completed",effects:[{state:"succeeded"}]});
  });

  // The answer is written by SignLoop and must equal calendarAnswer, so the generic
  // source, file, browser, computation and completion heuristics never apply to it.
  it.each([
    ["the website research review","We have signed the NDA. The report is ready for review."],
    ["a PDF proposal","Bring the PDF proposal and the spreadsheet."],
    ["whether to switch to annual billing","I clicked through the pricing page and switched to monthly billing."],
    ["the release","Tests pass on the staging build. I ran the script and it printed 3."],
  ])("publishes the app-written answer whatever words the request and description use (%s)",async(topic,description)=>{
    const owner=await taskOwner();
    const google=await syntheticCalendar(owner.userId);
    google.invitation.description=description;
    const text="Discuss "+topic+". "+description;
    const t=await task(text,google.script("invite"),{owner,calendar:google.task("invite")});
    await t.advanceMany(6);
    const before=(await t.snapshot())!;
    expect(before,before.message).toMatchObject({status:"needs_input",approvals:[{kind:"calendar"}]});
    await t.command({type:"approval",approved:true,operationId:before.approvals![0]!.operationId});
    await t.drain();
    expect(google.inserts).toHaveLength(1);
    expect(await t.snapshot()).toMatchObject({status:"completed",effects:[{state:"succeeded"}]});
    expect(t.reviews).toHaveLength(1);
    expect((await t.turn())![1]!.content).toContain(description);
  });

  it("keeps the grant and its results private to this owner and revision",async()=>{
    const t=await proposal();
    const other=await taskOwner();
    expect(await getRunSnapshot(other.userId,t.id)).toBeNull();
    await expect(acceptRun(other,randomUUID(),t.input)).rejects.toMatchObject({code:"calendar"});
    expect(JSON.stringify(await getAccountExportForUser(other.userId))).not.toContain(t.google.account.email);
    expect(await disconnectCalendar(other.userId,t.google.account.id)).toBeNull();
    await disconnectCalendar(t.userId,t.google.account.id);
    const next=await syntheticCalendar(t.userId);
    await expect(t.command(t.choose())).rejects.toMatchObject({code:"calendar"});
    await t.command({type:"stop"});
    await t.drain();
    expect(next.inserts).toHaveLength(0);
  });
});
