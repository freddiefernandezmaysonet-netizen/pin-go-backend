import assert from "node:assert/strict";
import test from "node:test";
import type { Resend } from "resend";
import { sendGuestPreCheckinEmail } from "../lib/mailer.js";
import { RESEND_QA_RECIPIENT, RESEND_QA_SENDER, resolveCanaryResendTestMode } from "./guest-journey-canary-resend-test-mode.js";
import { CANARY_EMAIL_TAG } from "./guest-journey-canary-receipt-scope.js";

const marker = "gjfirst_"+"a".repeat(64);
const flags = {GUEST_JOURNEY_CANARY_RESEND_TEST_MODE:"1",GUEST_JOURNEY_CANARY_EXECUTE:"1",
  GUEST_JOURNEY_CANARY_EMAIL_CALLBACK_ENABLED:"1",MESSAGE_DELIVERY_ACCOUNT_BINDING_ENABLED:"1",
  GUEST_JOURNEY_CANARY_EMAIL:RESEND_QA_RECIPIENT,GUEST_JOURNEY_CANARY_RESEND_TEST_API_KEY:"re_qa_fixture_only",
  GUEST_JOURNEY_CANARY_RESEND_TEST_ACCOUNT_KEY:"apms_qa_resend",MESSAGE_DELIVERY_RESEND_ACCOUNT_KEY:"apms_qa_resend",
  RESEND_API_KEY:"re_ordinary_fixture"};

test("separate Resend QA mode fails closed for real recipients, missing secret, shared API key, namespace and disabled callbacks",()=>{
  assert.equal(resolveCanaryResendTestMode({...flags,GUEST_JOURNEY_CANARY_RESEND_TEST_MODE:"0"},marker,RESEND_QA_RECIPIENT),null);
  assert.equal(resolveCanaryResendTestMode(flags,undefined,"guest@example.test"),null,"ordinary path unchanged");
  assert.equal(resolveCanaryResendTestMode(flags,marker,RESEND_QA_RECIPIENT)?.accountKey,"apms_qa_resend");
  assert.throws(()=>resolveCanaryResendTestMode(flags,marker,"guest@example.test"),/CONFIGURATION_INVALID/);
  assert.throws(()=>resolveCanaryResendTestMode(flags,"arbitrary-id",RESEND_QA_RECIPIENT),/CONFIGURATION_INVALID/);
  for(const overrides of [
    {GUEST_JOURNEY_CANARY_RESEND_TEST_API_KEY:""},{GUEST_JOURNEY_CANARY_RESEND_TEST_API_KEY:flags.RESEND_API_KEY},
    {GUEST_JOURNEY_CANARY_RESEND_TEST_ACCOUNT_KEY:"wrong-account"},{MESSAGE_DELIVERY_RESEND_ACCOUNT_KEY:"wrong-account"},
    {GUEST_JOURNEY_CANARY_EMAIL_CALLBACK_ENABLED:"0"},{GUEST_JOURNEY_CANARY_EXECUTE:"0"},
    {MESSAGE_DELIVERY_ACCOUNT_BINDING_ENABLED:"0"},{GUEST_JOURNEY_CANARY_EMAIL:"guest@example.test"},
  ]) assert.throws(()=>resolveCanaryResendTestMode({...flags,...overrides},marker,RESEND_QA_RECIPIENT),/CONFIGURATION_INVALID/);
});

test("real precheckin mailer uses only isolated injected test transport, safe sender and canonical tag without real provider call", async()=>{
  const original = {...process.env}; Object.assign(process.env,flags);
  const input = {canaryMessageLogId:marker,to:RESEND_QA_RECIPIENT,replyTo:"ordinary@example.test",reservationNumber:"QA",
    guestName:"QA",propertyName:"APMS QA",checkIn:new Date(),propertyTimeZone:"America/Puerto_Rico",preferredLanguage:"es"};
  let created=0,sends=0;
  const makeClient=(key:string):Pick<Resend,"emails">=>{
    created++;assert.equal(key,flags.GUEST_JOURNEY_CANARY_RESEND_TEST_API_KEY);
    return {emails:{send:async(payload:Record<string,unknown>)=>{
      sends++;assert.equal(payload.from,RESEND_QA_SENDER);assert.equal(payload.to,RESEND_QA_RECIPIENT);
      assert.deepEqual(payload.tags,[{name:CANARY_EMAIL_TAG,value:marker}]);assert.equal(payload.replyTo,undefined);
      assert.match(String(payload.html),/APMS QA/);return {data:{id:"qa-provider-id"},error:null};
    }}} as unknown as Pick<Resend,"emails">;
  };
  try {
    const result=await sendGuestPreCheckinEmail(input,makeClient);
    assert.equal(result.mode,"resend");assert.equal(created,1);assert.equal(sends,1);
    await assert.rejects(sendGuestPreCheckinEmail({...input,to:"guest@example.test"},makeClient),/CONFIGURATION_INVALID/);
    process.env.GUEST_JOURNEY_CANARY_RESEND_TEST_API_KEY="";
    await assert.rejects(sendGuestPreCheckinEmail(input,makeClient),/CONFIGURATION_INVALID/);
    assert.equal(created,1);assert.equal(sends,1);
  } finally {
    for(const k of Object.keys(process.env))if(!(k in original))delete process.env[k];
    Object.assign(process.env,original);
  }
});
