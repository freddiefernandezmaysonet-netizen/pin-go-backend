import assert from "node:assert/strict";
import test from "node:test";
import { PrismaClient } from "@prisma/client";
import { reconcileOtaOperationalDeliveryAttention, otaOperationalIssueKey } from "../../src/channex-messaging/ota-operational-attention.service.js";

const dburl = new URL(process.env.DATABASE_URL ?? "");
assert.equal(dburl.hostname,"127.0.0.1");
assert.equal(dburl.pathname,"/pingo_ota_revision");
assert.equal(process.env.NODE_ENV,"test");
const db=new PrismaClient();
const now=new Date("2026-10-03T18:00:00Z");
const input={organizationId:"qa_warning_org",propertyId:"qa_warning_prop",reservationId:"qa_warning_res",reservationNumber:"PG-QA-WARNING",type:"GUEST_APP_ACTIVATION" as const,ok:false,now};
const legacy={...input,error:"OTA_OPERATIONAL_GUEST_APP_LEGACY_ACCEPTED_UNVERSIONED"};
test("native warning recovery preserves history and cannot double-resolve or assert delivery",async()=>{
 try {
  assert.equal(await reconcileOtaOperationalDeliveryAttention(db,legacy),"UNCHANGED");
  const key=otaOperationalIssueKey(input);
  assert.equal(await db.operationalIssue.count({where:{operationalKey:key}}),0);
  assert.equal(await reconcileOtaOperationalDeliveryAttention(db,{...input,error:"OTA_OPERATIONAL_GUEST_APP_LINK_UNAVAILABLE"}),"CREATED");
  const first=await db.operationalIssue.findUniqueOrThrow({where:{operationalKey:key}});
  assert.equal(first.actionRequired,true);
  const outcomes=await Promise.all(Array.from({length:8},()=>reconcileOtaOperationalDeliveryAttention(db,legacy)));
  assert.equal(outcomes.filter(x=>x==="RESOLVED").length,1);
  assert.equal(outcomes.filter(x=>x==="UNCHANGED").length,7);
  const last=await db.operationalIssue.findUniqueOrThrow({where:{operationalKey:key},include:{transitions:true}});
  assert.equal(last.id,first.id);assert.equal(last.workflowState,"RESOLVED");
  assert.equal(last.resolutionCode,"OTA_GUEST_APP_LINK_RESTORED_LEGACY_UNVERIFIED");
  assert.equal(last.actionRequired,false);assert.equal((last.metadata as any).currentLinkAcceptanceVerified,false);
  assert.equal(last.transitions.length,2);
  assert.equal(await reconcileOtaOperationalDeliveryAttention(db,{...input,error:"OTA_OPERATIONAL_SEND_OUTCOME_UNKNOWN"}),"REOPENED");
  assert.equal(await reconcileOtaOperationalDeliveryAttention(db,legacy),"UNCHANGED");
  const unknown=await db.operationalIssue.findUniqueOrThrow({where:{operationalKey:key}});
  assert.equal(unknown.workflowState,"ACTION_REQUIRED");
  assert.equal((unknown.metadata as any).errorCode,"OTA_OPERATIONAL_SEND_OUTCOME_UNKNOWN");
  assert.equal(await reconcileOtaOperationalDeliveryAttention(db,{...input,ok:true}),"RESOLVED");
  const confirmed=await db.operationalIssue.findUniqueOrThrow({where:{operationalKey:key}});
  assert.equal(confirmed.resolutionCode,"OTA_CHANNEX_PROVIDER_ACCEPTED");
  console.log("NATIVE_WARNING_PROOF",JSON.stringify({concurrentResolutions:1,repeatedNoops:7,history:2,unknownPreserved:true,currentReceiptControl:true}));
 } finally {await db.$disconnect();}
});
