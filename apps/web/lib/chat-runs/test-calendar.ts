// Shared, offline fixture for the task worker and the keyboard/browser suite.
// Real connection ciphertexts and real Google adapter. Never forward fetch.
import { randomBytes, randomUUID } from "node:crypto";
import { vi } from "vitest";
import { db } from "./test-database";
import { getActions } from "./artifacts";
import { sealSecret, subjectDigest, tokenBinding } from "./calendar/credential";
import { GOOGLE_REVOKE, GOOGLE_USERINFO, requestedScopes } from "./calendar/oauth";
import type { CalendarMode, CalendarSelection, CalendarTask } from "./calendar/types";
import type { RunRow } from "./types";

const events="https://www.googleapis.com/calendar/v3/calendars/primary/events";

export async function syntheticCalendar(userId:string, send=true) {
  const key=randomBytes(32);
  vi.stubEnv("GOOGLE_CALENDAR_CLIENT_ID","synthetic-client");
  vi.stubEnv("GOOGLE_CALENDAR_CLIENT_SECRET","synthetic-secret");
  vi.stubEnv("GOOGLE_CALENDAR_ENCRYPTION_KEY", key.toString("base64"));
  vi.stubEnv("GOOGLE_CALENDAR_REDIRECT_URI","https://app.example.test/api/calendar/callback");
  vi.stubEnv("CHAT_TASK_CALENDAR","1");
  vi.stubEnv("CHAT_TASK_CALENDAR_SEND","1");
  vi.stubEnv("CHAT_TASK_APPROVALS","1");
  vi.stubEnv("CHAT_TOOL_APPROVAL_SECRET","synthetic-approval-secret-only-for-integration");

  const account = { id: randomUUID(), email:"owner@example.com", send };
  const subject="100200300";
  const binding={userId,connectionId:account.id,subjectDigest:subjectDigest(key,subject),email:account.email,scope:requestedScopes(send).sort().join(" "),send};
  const access="ya29.synthetic-access-token";
  const refresh="synthetic-refresh-token";
  await db().query(
    `INSERT INTO calendar_connections (user_id,id,email,can_send,subject_digest,scope,refresh_token,access_token,access_expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,clock_timestamp()+interval '1 hour')`,
    [userId,account.id,account.email,send,binding.subjectDigest,binding.scope,
     sealSecret(key,refresh,tokenBinding("refresh",binding)),sealSecret(key,access,tokenBinding("access",binding))],
  );
  // The slot and guests come from the composer's fields, never from the message.
  const date = new Date(Date.now()+14*86_400_000).toISOString().slice(0,10);
  /** The window the fields bind: 10:00 to 10:30 Istanbul time, 14 days ahead. */
  const slot={start:date+"T10:00:00+03:00",end:date+"T10:30:00+03:00",timeZone:"Europe/Istanbul"};
  const guests=(mode:CalendarMode)=>mode==="availability" ? [] : ["guest@example.org"];
  /** What the composer submits, without the connection. */
  const fields=(mode:CalendarMode):Omit<CalendarSelection,"accountId">=>({
    mode, slot:{date,start:"10:00",end:"10:30",timeZone:"Europe/Istanbul"}, guests:guests(mode),
  });
  /** What an accepted task stores. */
  const task=(mode:CalendarMode):CalendarTask=>({account:{...account},mode,window:{...slot},guests:guests(mode)});
  /** The invitation SignLoop composes from the script's draft. Change its title or
   * description before the draft step to draft other text. */
  const invitation={ ...slot, title:"Design review", description:"Review the revised layout.",attendees:guests("draft")};
  /** The message only describes the meeting. */
  const request = (mode:CalendarMode) => mode==="availability" ? "Am I free?" : "Design review. Review the revised layout.";
  const script=(mode:CalendarMode)=> async (i:number,run:RunRow)=>{
    if (i===0 && mode!=="draft") return [{name:"calendar_free_busy", input:{}}];
    if (i===(mode==="draft"?0:1) && mode!=="availability")
      return [{name:"draft_invitation", input:{title:invitation.title,description:invitation.description}}];
    const draft=(await getActions(run)).reverse().find(a=>a.tool==="draft_invitation");
    return [{name:"send_invitation",input:{draftId:draft?.id??randomUUID()}}];
  };

  type Event = {id:string;attendees:{email:string}[];summary:string;description:string};
  const inserts: Event[]=[];
  const reads:string[]=[];
  const calls:string[]=[];
  const unexpected:string[]=[];
  const control={
    busy:false, preflightFailure:false, loseAck:false, hideEvent:false, changeEvent:false,
    reject:false, differentOwner:false, lookups:0, credentials:0, revocations:0,
    /** The next N identity or free/busy calls answer 503 once each. */
    transientUserinfo:0, transientFreeBusy:0,
    /** Read-back as Google shows it with automatic Meet links and a large group still expanding. */
    meet:false,
    onCheck: undefined as (()=>Promise<void>) | undefined,
    onInsert: undefined as (()=>Promise<void>) | undefined,
  };
  vi.stubGlobal("fetch",async (resource:RequestInfo|URL,init?:RequestInit)=>{
    const url=String(resource);
    calls.push(url);
    if (url===GOOGLE_REVOKE && init?.method==="POST"){
      control.revocations++;
      return new Response(null,{status:200});
    }
    if(new Headers(init?.headers).get("authorization")!== "Bearer "+access){
      unexpected.push("unauthorized "+url);
      throw Error("Unexpected authorization");
    }
    if(url===GOOGLE_USERINFO) {
      control.credentials++;
      if(control.transientUserinfo>0){ control.transientUserinfo--; return new Response(null,{status:503}); }
      return Response.json({sub:control.differentOwner?"999999999":subject,email:account.email,email_verified:true});
    }
    if(url==="https://www.googleapis.com/calendar/v3/freeBusy" && init?.method==="POST"){
      control.lookups++;
      if(control.onCheck) await control.onCheck();
      if(control.preflightFailure) return new Response(null,{status:503});
      if(control.transientFreeBusy>0){ control.transientFreeBusy--; return new Response(null,{status:503}); }
      const body=JSON.parse(String(init.body));
      if(JSON.stringify(body.items)!=='[{"id":"primary"}]') unexpected.push("wrong calendar");
      return Response.json({kind:"calendar#freeBusy",timeMin:body.timeMin,timeMax:body.timeMax,
        calendars:{primary:{busy:control.busy?[{start:body.timeMin,end:body.timeMax}]:[]}}});
    }
    if(url===events+"?sendUpdates=all&conferenceDataVersion=0" && init?.method==="POST"){
      const event:Event = JSON.parse(String(init.body));
      inserts.push(event);
      if(control.onInsert) await control.onInsert();
      if(control.reject) return new Response(null,{status:400});
      if(control.loseAck) throw Error("Synthetic lost response");
      return Response.json({id:event.id});
    }
    if(url.startsWith(events+"/") && init?.method==="GET"){
      const id=url.slice(events.length+1);
      reads.push(id);
      const event=inserts.find(e=>e.id===id);
      if(!event || control.hideEvent) return new Response(null,{status:404});
      return Response.json({...event,kind:"calendar#event",
        summary:control.changeEvent?"Different event":event.summary,
        ...(control.meet ? {hangoutLink:"https://meet.google.com/abc-defg-hij",
          conferenceData:{conferenceId:"abc-defg-hij",conferenceSolution:{key:{type:"hangoutsMeet"}}}} : {}),
        organizer:{email:account.email,self:true},attendees:[{email:account.email,organizer:true,self:true,responseStatus:"accepted"},
          ...event.attendees.map((a)=>control.meet?{...a,asyncOperation:"inProgress"}:a)]});
    }
    unexpected.push(url);
    throw Error("No external network is allowed");
  });
  return {control,account,date,slot,fields,task,invitation,request,script,inserts,reads,calls,unexpected};
}
