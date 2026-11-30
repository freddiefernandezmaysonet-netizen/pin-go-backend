import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import express from "express";
import bodyParser from "body-parser";
import { buildGuestHotelRegisterRouter } from "../src/routes/guest-hotel-register.routes.ts";
import { buildHotelGuestRegisterFormBodyParser, withHotelGuestRegisterFormCors } from "../src/middleware/hotel-guest-register-form.ts";
import { planHotelGuestRegisterRevision } from "../src/services/hotel-guest-register.policy.ts";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const token = "hotel-guest-browser-fixture-0001";
const scope = { organizationId: "org-synthetic", hotelId: "hotel-synthetic", reservationId: "reservation-synthetic" };
let history = [], writes = 0;
const currentStay = { arrival: { localDate: "2026-12-01", basis: "SCHEDULED" }, departure: { localDate: "2026-12-03", basis: "SCHEDULED" }, timezone: "America/Puerto_Rico", occupantCount: 2 };
const view = () => ({ ...scope, stayId: "binding-synthetic", hotelName: "Hotel Brisa · Ejemplo", roomLabel: "101",
  reservationReference: "PG-SYNTHETIC", preferredLanguage: "es", guestName: "Persona de prueba",
  documentVersion: history.length, configVersion: 1, currentStay, latestSnapshot: history.at(-1) ?? null,
  needsUpdate: false, state: history.length ? "COMPLETE" : "PENDING", canSubmit: true });
const app = express();
app.use(withHotelGuestRegisterFormCors((req, res, next) => {
  if (req.get("origin") === "null") return res.status(403).send("Normal CORS");
  next();
}));
app.use(buildHotelGuestRegisterFormBodyParser());
app.use(express.json());
app.use(bodyParser.urlencoded({ extended: true }));
app.use(buildGuestHotelRegisterRouter({}, {
  load: async value => { assert.equal(value, token); return view(); },
  save: async (value, command) => {
    assert.equal(value, token);
    const plan = planHotelGuestRegisterRevision({ scope, stay: { ...currentStay, organizationId: scope.organizationId,
      reservationId: scope.reservationId, hotelBinding: scope, jurisdictionCode: "US-PR" }, command, history,
      actor: { kind: "GUEST", reference: scope.reservationId }, recordedAt: "2026-11-30T20:00:00.000Z" });
    assert.equal(plan.outcome, "APPEND"); history = plan.history; writes++;
    return { ...view(), replayed: false };
  },
}));
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = `http://127.0.0.1:${server.address().port}`;
const pageErrors = [], externalRequests = [];
let browser;
try {
  browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on("pageerror", error => pageErrors.push(error.message));
  await page.route("**/*", route => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    externalRequests.push(route.request().url()); return route.abort();
  });
  for (const language of ["es", "en"]) {
    await page.goto(`${origin}/guest/hotel-register/${token}?lang=${language}`);
    await page.getByRole("heading", { name: language === "es" ? "Registro de huéspedes" : "Guest register", exact: true }).waitFor();
    assert.equal(await page.locator('input[name^="fullName_"]').count(), 2);
    assert.equal(await page.locator('textarea[name^="residentialAddress_"]').count(), 2);
    for (const width of [1280, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `Form fits ${language} at ${width}px`);
      if (process.env.HOTEL_REGISTER_SCREENSHOT_DIR) {
        await mkdir(process.env.HOTEL_REGISTER_SCREENSHOT_DIR, { recursive: true });
        await page.screenshot({ path: resolve(process.env.HOTEL_REGISTER_SCREENSHOT_DIR, `guest-register-${language}-${width}.png`), fullPage: true });
      }
    }
  }
  await page.setViewportSize({ width: 390, height: 900 });
  await page.locator("#fullName_0").fill("Persona Uno");
  await page.locator("#residentialAddress_0").fill("Calle de ejemplo 123\nSan Juan, Puerto Rico 00901");
  await page.locator("#fullName_1").fill("Persona Dos");
  await page.locator("#residentialAddress_1").fill("Calle de ejemplo 123\nSan Juan, Puerto Rico 00901");
  await page.getByRole("button", { name: "Save register details", exact: true }).click();
  await page.getByRole("status").waitFor();
  assert.match(await page.getByRole("status").innerText(), /have been saved/);
  assert.equal(writes, 1); assert.equal(history.length, 1);
  assert.equal(await page.locator("#correctionReason").count(), 1);
  assert.deepEqual(pageErrors, []); assert.deepEqual(externalRequests, []);
  console.log(JSON.stringify({ result: "PASS", languages: ["es", "en"], widths: [1280, 390, 320],
    browserFormSaves: writes, csrfCookie: "real browser", externalRequests: 0, providers: 0 }));
} finally {
  await browser?.close(); server.closeAllConnections();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
