import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import type { AuditEntry } from "./audit-types";
import { persistReservationReadinessAudit, readCurrentReservationReadinessAudits } from "./reservation-readiness-audit.service";
import { mapReservationCleaningOperationalItems } from "./reservation-operational-intelligence.mapper";
import { persistCleaningAuditAttention } from "../services/cleaning-reassignment-attention.service";
import { createMissionControlSnapshotFromAuditEntries } from "./mission-control.mapper";

const databaseUrl = process.env.APMS_READINESS_TEST_DATABASE_URL;
if (databaseUrl) {
  const url = new URL(databaseUrl);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      url.pathname !== "/apms_readiness_test") throw Error("Use isolated loopback apms_readiness_test only");
}

test("Mission Control chooses newest complete-flow evidence independently by reservation", () => {
  const mk = (id: string, suffix: string, warning: boolean, at: number): AuditEntry => ({
    engine: "Reservation", decisionId: "reservation-complete-flow:" + id + suffix,
    entityType: "RESERVATION", entityId: id, status: "SUCCESS",
    severity: warning ? "WARNING" : "INFO", reason: "RESERVATION_COMPLETE_FLOW_TEST",
    startedAt: new Date(at), completedAt: new Date(at), durationMs: 0,
    metadata: { reservationId: id, completeFlowStatus: warning ? "READY_WITH_WARNINGS" : "READY" },
  });
  const a0 = mk("A", "", true, 1000);
  const b0 = mk("B", "", true, 2000);
  const a1 = mk("A", ":v2:000000000001", false, 3000);
  const snapshot = createMissionControlSnapshotFromAuditEntries({
    entityId: "property", auditEntries: [a1, a0, b0],
  });
  assert.ok(snapshot.auditTimeline);
  assert.deepEqual(snapshot.auditTimeline.entries.map(row => row.decisionId).sort(),
    [a1.decisionId, b0.decisionId].sort());
});

test("immutable revisions, independent stays, replay, stale observations and current query", {skip: !databaseUrl}, async t => {
  const db = new PrismaClient({datasources:{db:{url:databaseUrl!}}});
  const org = await db.organization.create({data:{name:"Synthetic audit test "+randomUUID()}});
  t.after(async () => {
    await db.operationalIssue.deleteMany({where:{organizationId:org.id}});
    await db.apmsAuditEntry.deleteMany({where:{organizationId:org.id}});
    const propertyIds=(await db.property.findMany({where:{organizationId:org.id},select:{id:true}})).map(row=>row.id);
    await db.cleaningConfirmation.deleteMany({where:{propertyId:{in:propertyIds}}});
    await db.reservation.deleteMany({where:{property:{organizationId:org.id}}});
    await db.staffMember.deleteMany({where:{organizationId:org.id}});
    await db.property.deleteMany({where:{organizationId:org.id}});
    await db.organization.delete({where:{id:org.id}});
    await db.$disconnect();
  });
  const property = await db.property.create({data:{organizationId:org.id,name:"Synthetic property",status:"ACTIVE"}});
  const staff = await db.staffMember.create({data:{organizationId:org.id,fullName:"Synthetic cleaner",phoneE164:"+15005550007"}});
  const now = Date.now();
  async function stay(offset: number) {
    const r = await db.reservation.create({data:{propertyId:property.id,status:"ACTIVE",guestName:"Synthetic guest",checkIn:new Date(now+offset*86400000),checkOut:new Date(now+(offset+1)*86400000)}});
    const offer = await db.cleaningConfirmation.create({data:{reservationId:r.id,propertyId:property.id,staffMemberId:staff.id,token:randomUUID(),status:"PENDING"}});
    return {r,offer};
  }
  const a=await stay(1), b=await stay(4);
  const state = (x:typeof a,status:"PENDING"|"CONFIRMED",episode:string,at:number):AuditEntry=>({
    engine:"Reservation",decisionId:"reservation-complete-flow:"+x.r.id,entityId:x.r.id,entityType:"RESERVATION",
    status:"SUCCESS",severity:status==="PENDING"?"WARNING":"INFO",reason:"RESERVATION_COMPLETE_FLOW_READY",
    startedAt:new Date(at),completedAt:new Date(at),durationMs:0,
    metadata:{reservationId:x.r.id,organizationId:org.id,propertyId:property.id,completeFlowStatus:episode,cleaningConfirmationStatus:status},
  });
  const write=(x:typeof a,status:"PENDING"|"CONFIRMED",episode:string,at:number, project=true)=>
    persistReservationReadinessAudit(db,state(x,status,episode,at),
      {status:"ACTIVE",confirmationId:x.offer.id,confirmationStatus:status},
      project ? async (tx,row)=>persistCleaningAuditAttention(tx,mapReservationCleaningOperationalItems({
        organizationId:org.id,propertyId:property.id,reservationId:x.r.id,
        cleaningConfirmationId:x.offer.id,cleaningConfirmationStatus:status,staffMemberId:staff.id,
        cleanerAccessReady:status==="CONFIRMED",cleanerAccessAutopilotAttempted:false,
        decisionId:row.decisionId,sourceAuditEntryId:row.id,signalAt:row.completedAt!,
      })) : undefined);
  const a0=await write(a,"PENDING","A",now), b0=await write(b,"PENDING","A",now+1);
  assert.ok(a0&&b0);
  await db.apmsAuditEntry.createMany({data:Array.from({length:30},(_,i)=>({
    organizationId:org.id,propertyId:property.id,entityType:"PROPERTY",entityId:property.id,engine:"Messaging",status:"SUCCESS",
    decisionId:org.id+":history:"+i,completedAt:new Date(now+10+i),
  }))});
  await db.cleaningConfirmation.update({where:{id:a.offer.id},data:{status:"CONFIRMED"}});
  const results=await Promise.all(Array.from({length:4},()=>write(a,"CONFIRMED","B",now+100)));
  assert.ok(results.every(row=>row?.id===results[0]?.id));
  assert.ok(results[0] && results[0].id!==a0.id);
  assert.equal((await db.apmsAuditEntry.findUniqueOrThrow({where:{id:a0.id}})).decisions,a0.decisions);
  const current = await readCurrentReservationReadinessAudits(db,org.id,property.id,new Date(now));
  assert.deepEqual(current.map(row=>row.id).sort(),[results[0].id,b0.id].sort());
  const issue=(x:typeof a)=>db.operationalIssue.findUniqueOrThrow({where:{operationalKey:"CLEANING_CONFIRMATION:"+x.offer.id}});
  assert.equal((await issue(a)).workflowState,"RESOLVED");
  assert.equal((await issue(b)).workflowState,"WAITING");
  assert.equal(await db.operationalIssueTransition.count({where:{operationalKey:"CLEANING_CONFIRMATION:"+a.offer.id}}),2);
  assert.equal(await write(a,"PENDING","A",now+101),null); // stale offer, even with a new clock.
  // Distinct material transitions on B; same final state as a historical episode is not a replay.
  const b1=await write(b,"PENDING","B",now+200,false);
  const b2=await write(b,"PENDING","A",now+201,false);
  assert.ok(b1&&b2&&b2.id!==b0.id);
  assert.equal((await write(b,"PENDING","A",now+202,false))?.id,b2.id);
  assert.equal(await write(b,"PENDING","B",now+200,false),null);
  assert.equal((await readCurrentReservationReadinessAudits(db,"wrong-org",property.id,new Date(now))).length,0);
  await db.reservation.update({where:{id:b.r.id},data:{status:"CANCELLED",cancelledAt:new Date(now+203)}});
  assert.equal(await write(b,"PENDING","A",now+204,false),null);
  assert.equal((await readCurrentReservationReadinessAudits(db,org.id,property.id,new Date(now))).some(row=>row.reservationId===b.r.id),false);
});
