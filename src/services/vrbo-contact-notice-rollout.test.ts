import assert from "node:assert/strict";
import test from "node:test";
import { vrboContactNoticeMode } from "./vrbo-contact-notice-rollout";

const env = { VRBO_CONTACT_NOTICE_PILOT_MODE: "TEST_BOOKING", VRBO_CONTACT_NOTICE_PILOT_TEST_BOOKING_ID: "verified-fixture", VRBO_CONTACT_NOTICE_PILOT_PROPERTY_ID: "serena-fixture", VRBO_CONTACT_NOTICE_PILOT_START_UTC: "2026-12-08T16:00:00Z" };
const target = { externalId: "verified-fixture", propertyId: "serena-fixture", source: "Vrbo", createdAt: new Date(env.VRBO_CONTACT_NOTICE_PILOT_START_UTC) };
test("pilot disabled by default and limited to one property and Vrbo", () => {
  assert.equal(vrboContactNoticeMode(target, {}), "LEGACY");
  assert.equal(vrboContactNoticeMode({ ...target, propertyId: "different" }, env), "LEGACY");
  assert.equal(vrboContactNoticeMode({ ...target, source: "Airbnb" }, env), "LEGACY");
  assert.equal(vrboContactNoticeMode(target, {...env, VRBO_CONTACT_NOTICE_PILOT_START_UTC: "tomorrow"}), "PANEL_ONLY");
  assert.equal(vrboContactNoticeMode(target, env), "PILOT");
  assert.equal(vrboContactNoticeMode({...target, source: "HomeAway"}, env), "PILOT");
});
test("old or unverified reservation timestamps never send pilot email", () => {
  assert.equal(vrboContactNoticeMode({...target, createdAt: new Date(target.createdAt.getTime()-1)}, env), "HISTORICAL_PILOT");
  assert.equal(vrboContactNoticeMode({propertyId:target.propertyId,source:target.source}, env), "HISTORICAL_PILOT");
});

test("configured pilot stays panel-only on missing or bad configuration, or on a different booking", () => {
  assert.equal(vrboContactNoticeMode(target, {...env, VRBO_CONTACT_NOTICE_PILOT_MODE:"PANEL_ONLY"}), "PANEL_ONLY");
  assert.equal(vrboContactNoticeMode(target, {VRBO_CONTACT_NOTICE_PILOT_PROPERTY_ID: target.propertyId}), "PANEL_ONLY");
  assert.equal(vrboContactNoticeMode(target, {...env, VRBO_CONTACT_NOTICE_PILOT_START_UTC:"2026-02-30T00:00:00Z"}), "PANEL_ONLY");
  assert.equal(vrboContactNoticeMode({...target, externalId:"other"}, env), "PANEL_ONLY");
});
