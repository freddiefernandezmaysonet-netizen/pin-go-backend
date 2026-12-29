import assert from "node:assert/strict";
import {test} from "node:test";
import {readSalesVoicePricing,renderSalesVoicePricing,withSalesVoicePricing} from "./sales-voice-pricing.service.js";
import {postOneOpenAILiveAccept} from "./sales-voice-live-admission.service.js";
const env={NODE_ENV:"production",STRIPE_PRICE_PLATFORM_MONTHLY:"price_monthly"};
const price={object:"price",id:"price_monthly",active:true,livemode:true,currency:"usd",
  unit_amount:3999,type:"recurring",tax_behavior:"exclusive",billing_scheme:"per_unit",
  recurring:{interval:"month",interval_count:1,usage_type:"licensed"}};
test("fresh reads reflect configuration on each call and omit raw provider data",async()=>{
  let reads=0;
  const read=async()=>{reads++;return{...price,metadata:{instructions:"INJECTED"},nickname:"INJECTED"};};
  const first=await readSalesVoicePricing(env,read,{now:()=>1000});
  const second=await readSalesVoicePricing(env,read,{now:()=>2000});
  assert.equal(reads,2);assert.equal(first.expiresAt,301000);assert.equal(second.checkedAt,2000);
  const text=renderSalesVoicePricing(first);
  assert.ok(text.includes("VERIFIED USD 39.99"));assert.ok(text.includes("per lock"));
  assert.ok(text.includes("taxes extra"));assert.ok(!text.includes("price_monthly")&&!text.includes("INJECTED"));
  assert.ok(Object.isFrozen(first)&&Object.isFrozen(first.lines));
});
test("all eight configured offers use checkout-compatible units and terms",async()=>{
  const amounts=[3999,39990,5999,4999,7999,6999,8999,7999];
  const keys=["PLATFORM_MONTHLY","PLATFORM_YEARLY","HAAS_ESSENTIAL_12_MONTHLY","HAAS_ESSENTIAL_24_MONTHLY",
    "HAAS_PRO_12_MONTHLY","HAAS_PRO_24_MONTHLY","HAAS_ELITE_12_MONTHLY","HAAS_ELITE_24_MONTHLY"];
  const config=Object.fromEntries(keys.map((k,i)=>["STRIPE_PRICE_"+k,"price_"+i]));
  const snapshot=await readSalesVoicePricing({...config,NODE_ENV:"production"},async id=>{
    const i=Number(id.slice(6));return{...price,id,unit_amount:amounts[i],
      recurring:{...price.recurring,interval:i===1?"year":"month"}};
  });
  assert.equal(snapshot.lines.length,8);assert.ok(snapshot.lines.every(l=>l.includes("VERIFIED")));
  assert.ok(snapshot.lines[1].includes("per year"));assert.ok(snapshot.lines[3].includes("24 meses"));
});
test("invalid, stale checkout configuration or test-mode prices cannot be quoted in production",async()=>{
  const bad=[
    {active:false},{livemode:false},{currency:"eur"},{unit_amount:4099},{unit_amount:null},
    {id:"price_other"},{object:"product"},{tax_behavior:"inclusive"},{billing_scheme:"tiered"},
    {transform_quantity:{divide_by:2}},{type:"one_time"},
    {recurring:{...price.recurring,interval:"year"}},
    {recurring:{...price.recurring,interval_count:2}},
    {recurring:{...price.recurring,usage_type:"metered"}},
  ];
  for(const change of bad){
    const snapshot=await readSalesVoicePricing(env,async()=>({...price,...change}));
    assert.ok(snapshot.lines.every(l=>l.includes("UNAVAILABLE")),JSON.stringify(change));
    assert.ok(!renderSalesVoicePricing(snapshot).includes("USD 39.99"));
  }
});
test("missing configuration and provider failures degrade honestly without inventing amounts",async()=>{
  let reads=0;
  await readSalesVoicePricing({},async()=>{reads++;throw new Error("secret");});
  assert.equal(reads,0);
  const snapshot=await readSalesVoicePricing(env,async()=>{throw new Error("sk-secret");});
  assert.ok(!renderSalesVoicePricing(snapshot).includes("sk-secret"));
  assert.ok(snapshot.lines.every(l=>l.includes("UNAVAILABLE")));
});
test("bounded lookup ignores late success and releases deadline timer",async()=>{
  let finish!:(v:unknown)=>void;
  const snapshot=await readSalesVoicePricing(env,()=>new Promise(resolve=>{finish=resolve;}),{timeoutMs:5});
  finish(price);await Promise.resolve();
  assert.ok(snapshot.lines.every(l=>l.includes("UNAVAILABLE")));
});
test("the admitted accept carries fresh prices once and preserves payload, credentials and deadline",async()=>{
  let reads=0,accepts=0;
  await postOneOpenAILiveAccept({sessionId:"live_price_fixture",apiKey:"sk-fixture",explicitlyEnabled:true,
    transport:withSalesVoicePricing(async(_url,request)=>{
      accepts++;const body=JSON.parse(request.body);
      assert.ok(body.session.delegation.responses.instructions.includes("VERIFIED USD 39.99"));
      assert.equal(body.session.input.length,2);assert.equal(body.session.tools,undefined);
      assert.ok(body.session.input[1].content[0].text.includes("VERIFIED USD 39.99"));
      assert.equal(request.headers.Authorization,"Bearer sk-fixture");assert.equal(request.signal.aborted,false);
      return{status:200};
    },env,async()=>{reads++;return price;})});
  assert.equal(reads,1);assert.equal(accepts,1);
});
test("invalid endpoints and aborted requests never read prices or accept",async()=>{
  let reads=0,accepts=0;
  const transport=withSalesVoicePricing(async()=>{accepts++;return{status:200};},env,async()=>{reads++;return price;});
  const controller=new AbortController();
  const request={method:"POST",headers:{},body:JSON.stringify({session:{type:"live",instructions:"fixture"}}),signal:controller.signal};
  await assert.rejects(transport("https://apiXopenaiXcom/v1/live/sessions/live_fixture/accept",request));
  controller.abort();
  await assert.rejects(transport("https://api.openai.com/v1/live/sessions/live_fixture/accept",request));
  assert.equal(reads,0);assert.equal(accepts,0);
});
test("abort during pricing prevents any late accept",async()=>{
  const controller=new AbortController();let accepts=0;
  const transport=withSalesVoicePricing(async()=>{accepts++;return{status:200};},env,async()=>{
    controller.abort();return price;
  });
  await assert.rejects(transport("https://api.openai.com/v1/live/sessions/live_fixture/accept",{
    method:"POST",headers:{},body:JSON.stringify({session:{type:"live",instructions:"fixture"}}),signal:controller.signal,
  }));
  assert.equal(accepts,0);
});

test("verified monthly price survives another offer timing out, and late success cannot alter snapshot",async()=>{
  let finish!:(value:unknown)=>void;const reports:unknown[]=[];
  const snapshot=await readSalesVoicePricing({...env,STRIPE_PRICE_PLATFORM_YEARLY:"price_yearly"},async id=>{
    if(id==="price_monthly")return price;
    return new Promise(resolve=>{finish=resolve;});
  },{timeoutMs:5,report:entry=>reports.push(entry)});
  assert.ok(snapshot.lines[0].includes("VERIFIED USD 39.99"));assert.ok(snapshot.lines[1].includes("UNAVAILABLE"));
  finish({...price,id:"price_yearly",unit_amount:39990,recurring:{...price.recurring,interval:"year"}});
  await Promise.resolve();
  assert.ok(snapshot.lines[1].includes("UNAVAILABLE"));assert.equal(reports.length,1);
  assert.deepEqual(reports[0],{monthly:"VERIFIED",yearly:"TIMEOUT",verified:1,unavailable:7});
});
test("managed commercial backend receives validated prices and only the three commercial read tools",async()=>{
  await postOneOpenAILiveAccept({sessionId:"live_backend_fixture",apiKey:"sk-fixture",explicitlyEnabled:true,
    transport:withSalesVoicePricing(async(_url,request)=>{
      const body=JSON.parse(request.body),backend=body.session.delegation;
      assert.equal(body.session.model,"gpt-live-1");assert.equal(body.session.input.length,2);
      assert.equal(backend.type,"responses");assert.equal(backend.responses.model,"gpt-6-luna");
      assert.deepEqual(backend.responses.tools.map((t:any)=>t.name),["get_pingo_product_information","get_pingo_current_prices","search_pingo_official_website"]);
      assert.ok(backend.responses.tools.every((t:any)=>t.type==="function"&&t.strict===true));
      assert.equal(backend.responses.tool_choice,"auto");assert.equal(backend.responses.parallel_tool_calls,false);
      assert.equal(backend.responses.max_output_tokens,1024);assert.equal(backend.responses.reasoning.effort,"none");
      assert.ok(backend.responses.instructions.includes("VERIFIED USD 39.99"));
      assert.ok(backend.responses.instructions.includes("Direct Booking"));
      assert.ok(backend.responses.instructions.includes("UNAVAILABLE"));
      assert.ok(body.session.instructions.includes("Delegation policy:"));
      assert.ok(!JSON.stringify(backend).includes("price_monthly"));return{status:200};
    },env,async()=>price)});
});
test("price diagnostics classify invalid and failed data without serializing raw provider fields",async()=>{
  let report:unknown;
  await readSalesVoicePricing(env,async()=>({...price,unit_amount:1,metadata:{secret:"PRIVATE"}}),
    {report:entry=>{report=entry;}});
  assert.deepEqual(report,{monthly:"INVALID",yearly:"MISSING",verified:0,unavailable:8});
  await readSalesVoicePricing(env,async()=>{throw Error("sk-PRIVATE");},{report:entry=>{report=entry;}});
  assert.deepEqual(report,{monthly:"FAILED",yearly:"MISSING",verified:0,unavailable:8});
  assert.ok(!JSON.stringify(report).includes("PRIVATE"));
});
test("unverified prices cannot leak into the speaking model's direct price context",async()=>{
  await postOneOpenAILiveAccept({sessionId:"live_unavailable_fixture",apiKey:"sk-fixture",explicitlyEnabled:true,
    transport:withSalesVoicePricing(async(_url,request)=>{
      const session=JSON.parse(request.body).session;
      const facts=session.input[1].content[0].text;
      assert.ok(facts.includes("Plataforma mensual / Monthly platform: UNAVAILABLE"));
      assert.ok(!facts.includes("39.99")&&!facts.includes("PRIVATE"));
      assert.ok(session.instructions.includes("UNAVAILABLE"));
      assert.ok(session.instructions.includes("no anuncies una consulta"));
      return{status:200};
    },env,async()=>({...price,active:false,metadata:{secret:"PRIVATE"}}))});
});

test("speaking model receives verified prices directly while the original proactive greeting is preserved",async()=>{
  let originalInput:unknown;
  await postOneOpenAILiveAccept({sessionId:"live_concise_fixture",apiKey:"sk-fixture",explicitlyEnabled:true,
    transport:async(url,request)=>{
      originalInput=JSON.parse(request.body).session.input;
      return withSalesVoicePricing(async(_url,priced)=>{
        const session=JSON.parse(priced.body).session;
        assert.deepEqual(session.input.slice(0,1),originalInput);
        assert.equal(session.input[1].role,"developer");
        const facts=session.input[1].content[0].text;
        assert.ok(facts.includes("VERIFIED USD 39.99"));
        assert.ok(facts.includes("UNAVAILABLE"));
        assert.ok(facts.includes("per lock")&&facts.includes("taxes extra"));
        assert.ok(!facts.includes("price_monthly"));
        assert.ok(facts.includes("sin delegar"));
        assert.ok(session.input[0].content[0].text.includes("Saluda ahora"));
        assert.ok(session.instructions.length<4000);
        assert.ok(!session.instructions.includes("VERIFIED USD"));
        assert.ok(!session.instructions.includes("Conocimiento comercial verificado"));
        assert.ok(session.delegation.responses.instructions.includes("VERIFIED USD 39.99"));
        assert.ok(session.delegation.responses.instructions.includes("Conocimiento comercial verificado"));
        assert.ok(session.instructions.includes("sin esperar"));
        assert.ok(session.instructions.includes("Cambia inmediatamente"));
        assert.ok(session.instructions.includes("Backchannel policy:"));
        assert.ok(session.instructions.includes("Interruption policy:"));
        assert.ok(session.instructions.includes("Delegation policy:"));
        return{status:200};
      },env,async()=>price)(url,request);
    }});
});

test("monthly and annual v2 catalog is verified independently of legacy prices",async()=>{
 const v2={...env,PLATFORM_PRICING_V2_ENABLED:"true",STRIPE_PRICE_PLATFORM_BASIC_MONTHLY:"price_basic_month",STRIPE_PRICE_PLATFORM_BASIC_YEARLY:"price_basic_year"};
 const seen:string[]=[];
 const result=await readSalesVoicePricing(v2,async id=>{seen.push(id);return {...price,id,unit_amount:id==="price_basic_month"?2999:29990,recurring:{...price.recurring,interval:id==="price_basic_month"?"month":"year"}};});
 assert.deepEqual(seen,["price_basic_month","price_basic_year"]);assert.match(result.lines[0],/VERIFIED USD 29.99/);assert.match(result.lines[1],/VERIFIED USD 299.90/);
 const blocked=await readSalesVoicePricing({...v2,STRIPE_PRICE_PLATFORM_BASIC_MONTHLY:undefined},async()=>price);
 assert.match(blocked.lines[0],/UNAVAILABLE/);
});

test("new monthly sales quote verifies separate property price and HaaS inclusion; old fee not advertised",async()=>{const v2={...env,PLATFORM_PRICING_V2_ENABLED:"true",STRIPE_PRICE_PLATFORM_BASIC_MONTHLY:"price_monthly_new",STRIPE_PRICE_PIN_AI_PROPERTY_MONTHLY:"price_ai",PIN_AI_MONTHLY_MEMBERSHIP_NEW_CHECKOUT_ENABLED:"true",PIN_AI_HAAS_INCLUDED_ENABLED:"true"};const snap=await readSalesVoicePricing(v2,async id=>({...price,id,unit_amount:id==="price_ai"?1000:2999}));const text=renderSalesVoicePricing(snap);assert.match(text,/VERIFIED USD 10.00 por mes \/ per month por propiedad activada/);assert.match(text,/Pin AI incluido \/ included/);assert.doesNotMatch(text,/VERIFIED USD 1.00 por reserva/);const bad=await readSalesVoicePricing(v2,async id=>({...price,id,unit_amount:id==="price_ai"?100:2999}));assert.match(renderSalesVoicePricing(bad),/Monthly Pin AI: UNAVAILABLE/);});
