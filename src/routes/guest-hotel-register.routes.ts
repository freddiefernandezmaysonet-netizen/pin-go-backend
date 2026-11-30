import { Router, type Request, type Response } from "express";
import type { PrismaClient } from "@prisma/client";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  getGuestHotelRegister, submitGuestHotelRegister, HotelGuestRegisterServiceError,
} from "../services/hotel-guest-register.service.js";
import { HOTEL_GUEST_REGISTER_LIMITS } from "../services/hotel-guest-register.policy.js";

type View = Awaited<ReturnType<typeof getGuestHotelRegister>>;
type Language = "es" | "en";
type ReturnTo = "access" | "verify";
type FormValues = { requestId: string; expectedVersion: string; correctionReason: string; guests: { fullName: string; residentialAddress: string }[] };
type Options = {
  load?: (token: string) => Promise<View>;
  save?: (token: string, command: unknown) => Promise<unknown>;
};
const TOKEN = /^[A-Za-z0-9_-]{16,200}$/;
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const REQUEST_ID = /^[A-Za-z0-9_-]{16,128}$/;
const COOKIE = "__Host-pingo-hotel-register";
const copy = {
  es: {
    title: "Registro de huéspedes", intro: "Revisa los datos de tu estancia y completa la información de todas las personas que se alojarán contigo. El hotel conservará este registro conforme a los requisitos aplicables.",
    hotel: "Hotel", room: "Habitación", reservation: "Reserva", guest: "Persona", name: "Nombre completo", address: "Dirección residencial",
    addressHelp: "Escribe la dirección de residencia habitual, con ciudad y país. Incluye estado o región y código postal cuando correspondan.",
    arrival: "Llegada prevista", departure: "Salida prevista", confirmedArrival: "Llegada confirmada", confirmedDeparture: "Salida confirmada",
    save: "Guardar datos del registro", saved: "Los datos del registro se guardaron. Puedes continuar con los pasos de tu reserva.",
    pending: "Información pendiente", complete: "Datos completos", update: "Revisar datos", updateHelp: "Los datos de la estancia cambiaron. Revisa las personas alojadas y los datos antes de guardar una nueva versión.",
    countHelp: "Completa una entrada por cada persona incluida en la reserva. Para cambiar la cantidad de personas, contacta al hotel.",
    reason: "Motivo de la corrección", reasonHelp: "Describe brevemente qué estás corrigiendo. Se conservará la versión anterior.",
    continue: "Continuar con mi reserva", reload: "Cargar el registro actual", language: "Idioma", chooseLanguage: "English",
    invalid: "Revisa los nombres y las direcciones de todas las personas antes de guardar.",
    conflict: "El registro cambió o esta solicitud ya se utilizó con otros datos. Conservamos lo que escribiste. Carga el registro actual antes de volver a editarlo.",
    count: "La cantidad de personas debe coincidir con la reserva. Revisa la información o contacta al hotel.",
    reasonRequired: "Escribe el motivo de la corrección para guardar una nueva versión.",
    unavailable: "Registro no disponible", unavailableHelp: "Usa el enlace privado más reciente de tu reserva o contacta al hotel.",
    retry: "No pudimos guardar el registro. Intenta nuevamente o contacta al hotel.",
    csrf: "Vuelve a abrir el registro desde el enlace de tu reserva para continuar.",
    readOnly: "Puedes consultar los datos guardados. Contacta al hotel si necesitas corregirlos.",
    linkHelp: "Completa los datos de las personas alojadas para el registro del hotel.",
  },
  en: {
    title: "Guest register", intro: "Review your stay details and complete the information for everyone staying with you. The hotel will retain this register under the applicable requirements.",
    hotel: "Hotel", room: "Room", reservation: "Reservation", guest: "Guest", name: "Full name", address: "Residential address",
    addressHelp: "Enter the usual residential address, including city and country. Include state or region and postal code where applicable.",
    arrival: "Expected arrival", departure: "Expected departure", confirmedArrival: "Confirmed arrival", confirmedDeparture: "Confirmed departure",
    save: "Save register details", saved: "Your register details have been saved. You can continue with your reservation steps.",
    pending: "Information pending", complete: "Details complete", update: "Review details", updateHelp: "Your stay details changed. Review the guests and their details before saving a new version.",
    countHelp: "Complete one entry for every guest included in the reservation. Contact the hotel to change the number of guests.",
    reason: "Reason for correction", reasonHelp: "Briefly describe what you are correcting. The previous version will be retained.",
    continue: "Continue with my reservation", reload: "Load the current register", language: "Language", chooseLanguage: "Español",
    invalid: "Check every guest's name and residential address before saving.",
    conflict: "The register changed or this request was already used with different details. Your entries are preserved below. Load the current register before editing again.",
    count: "The number of guests must match the reservation. Review the details or contact the hotel.",
    reasonRequired: "Enter the reason for the correction to save a new version.",
    unavailable: "Register unavailable", unavailableHelp: "Use your latest private reservation link or contact the hotel.",
    retry: "We could not save the register. Please try again or contact the hotel.",
    csrf: "Reopen the register from your reservation link to continue.",
    readOnly: "You can review the saved details. Contact the hotel if you need to correct them.",
    linkHelp: "Complete the details of the people staying with you for the hotel's guest register.",
  },
};

function escapeHtml(value: unknown): string {
  return String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#039;");
}
function languageOf(req: Request, preferred?: string | null): Language {
  return req.query.lang === "es" || req.query.lang === "en" ? req.query.lang : /^es(?:-|$)/i.test(preferred ?? "") ? "es" : "en";
}
function returnToOf(req: Request): ReturnTo { return req.query.return === "verify" ? "verify" : "access"; }
function formPath(token: string, language: Language, returnTo: ReturnTo): string {
  return `/guest/hotel-register/${encodeURIComponent(token)}?lang=${language}&return=${returnTo}`;
}
function browserSecret(req: Request): string {
  return String(req.headers.cookie ?? "").split(";").map(part => part.trim())
    .find(part => part.startsWith(COOKIE + "="))?.slice(COOKIE.length + 1) ?? "";
}
function setHeaders(res: Response): void {
  res.set({ "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow, noarchive",
    "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'" });
}
function page(language: Language, title: string, body: string): string {
  return `<!doctype html><html lang="${language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>Pin&amp;Go · ${escapeHtml(title)}</title>
<style>:root{color-scheme:dark;--bg:#0b1220;--card:#121a2b;--txt:#e7eefc;--mut:#9db0d1;--line:#24304a}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--txt);font:16px/1.5 system-ui,sans-serif}.wrap{max-width:720px;margin:auto;padding:24px 16px 40px}.top{display:flex;gap:16px;justify-content:space-between;align-items:center;flex-wrap:wrap}.brand{font-weight:800}.card,fieldset{min-width:0;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px;margin:16px 0}h1{font-size:26px;margin:24px 0 8px}p{overflow-wrap:anywhere}.muted,.help{color:var(--mut)}.help{font-size:13px;margin:6px 0 16px}.row{display:flex;justify-content:space-between;gap:16px;padding:6px 0}.row span:last-child{text-align:right;overflow-wrap:anywhere;min-width:0}.row span:first-child{color:var(--mut)}label{display:block;font-size:14px;margin:12px 0 6px}input,textarea{display:block;box-sizing:border-box;width:100%;padding:12px;border:1px solid var(--line);border-radius:10px;background:#0f1728;color:var(--txt);font:inherit}textarea{min-height:108px;resize:vertical}legend{font-weight:700;padding:0 8px}button{min-height:48px;width:100%;padding:14px;border:0;border-radius:12px;background:#2f6df6;color:white;font:700 16px system-ui;cursor:pointer}a{color:#9dbdff;text-underline-offset:3px}a:focus-visible,button:focus-visible,input:focus-visible,textarea:focus-visible{outline:3px solid #fbbf24;outline-offset:3px}.notice{border-left:4px solid #2f6df6;padding:12px 16px;background:var(--card)}.error{border-color:#f87171}.success{border-color:#4ade80}.actions{margin-top:24px}.read-address{white-space:pre-wrap;overflow-wrap:anywhere}@media(max-width:360px){.row{display:block}.row span{display:block}.row span:last-child{text-align:left}h1{font-size:23px}}</style></head><body><main class="wrap"><div class="top"><span class="brand">Pin&amp;Go</span><span>${escapeHtml(title)}</span></div>${body}</main></body></html>`;
}

function initialValues(view: View): FormValues {
  if (!Number.isInteger(view.currentStay.occupantCount) || view.currentStay.occupantCount < 1 || view.currentStay.occupantCount > HOTEL_GUEST_REGISTER_LIMITS.guests) {
    throw new HotelGuestRegisterServiceError(409, "REGISTER_OCCUPANCY_UNAVAILABLE");
  }
  return { requestId: randomUUID(), expectedVersion: String(view.documentVersion), correctionReason: "",
    guests: Array.from({ length: view.currentStay.occupantCount }, (_, index) => ({
      fullName: view.latestSnapshot?.guests[index]?.fullName ?? (index === 0 ? view.guestName : ""),
      residentialAddress: view.latestSnapshot?.guests[index]?.residentialAddress ?? "",
    })) };
}
function bounded(value: unknown, maximum: number): string {
  return typeof value === "string" ? [...value].slice(0, maximum).join("") : "";
}
function preservedValues(view: View, raw: Record<string, unknown>): FormValues {
  const defaults = initialValues(view);
  const submittedCount = Object.keys(raw).reduce((count, key) => {
    const match = /^(?:fullName|residentialAddress)_(\d{1,2})$/.exec(key);
    const index = match ? Number(match[1]) : -1;
    return index < HOTEL_GUEST_REGISTER_LIMITS.guests ? Math.max(count, index + 1) : count;
  }, 0);
  return { requestId: typeof raw.requestId === "string" && REQUEST_ID.test(raw.requestId) ? raw.requestId : defaults.requestId,
    expectedVersion: typeof raw.expectedVersion === "string" && /^(0|[1-9]\d{0,15})$/.test(raw.expectedVersion) ? raw.expectedVersion : "0",
    correctionReason: bounded(raw.correctionReason, HOTEL_GUEST_REGISTER_LIMITS.reason),
    guests: Array.from({ length: Math.max(defaults.guests.length, submittedCount) }, (_, index) => ({ fullName: bounded(raw[`fullName_${index}`], HOTEL_GUEST_REGISTER_LIMITS.name),
      residentialAddress: bounded(raw[`residentialAddress_${index}`], HOTEL_GUEST_REGISTER_LIMITS.address) })) };
}
function form(view: View, token: string, secret: string, language: Language, returnTo: ReturnTo, values = initialValues(view), notice?: string, saved = false): string {
  const c = copy[language], action = formPath(token, language, returnTo), state = view.state === "COMPLETE" ? c.complete : view.state === "NEEDS_UPDATE" ? c.update : c.pending;
  const rows = [[c.hotel, view.hotelName], [c.room, view.roomLabel], [c.reservation, view.reservationReference],
    [view.currentStay.arrival.basis === "CONFIRMED" ? c.confirmedArrival : c.arrival, view.currentStay.arrival.localDate],
    [view.currentStay.departure.basis === "CONFIRMED" ? c.confirmedDeparture : c.departure, view.currentStay.departure.localDate]];
  const back = returnTo === "verify" ? `/guest/verify/${encodeURIComponent(token)}` : `/guest/${encodeURIComponent(token)}`;
  return page(language, c.title, `<p><a href="${escapeHtml(formPath(token, language === "es" ? "en" : "es", returnTo))}" lang="${language === "es" ? "en" : "es"}" aria-label="${c.language}">${c.chooseLanguage}</a></p><h1>${c.title}</h1><p class="muted">${c.intro}</p>
<div class="card">${rows.map(([label, value]) => `<div class="row"><span>${escapeHtml(label)}</span><span>${escapeHtml(value)}</span></div>`).join("")}</div><p><strong>${state}</strong></p>
${notice ? `<div class="notice error" role="alert"><p>${escapeHtml(notice)}</p><p><a href="${escapeHtml(action)}">${c.reload}</a></p></div>` : ""}
${saved && view.latestSnapshot ? `<p class="notice success" role="status">${c.saved}</p>` : ""}
${view.needsUpdate ? `<p class="notice">${c.updateHelp}</p>` : ""}
${view.canSubmit ? `<p class="help">${c.countHelp}</p><form method="post" action="${escapeHtml(action)}"><input type="hidden" name="csrf" value="${secret}"><input type="hidden" name="requestId" value="${escapeHtml(values.requestId)}"><input type="hidden" name="expectedVersion" value="${escapeHtml(values.expectedVersion)}">
${values.guests.map((guest, index) => `<fieldset><legend>${c.guest} ${index + 1}</legend><label for="fullName_${index}">${c.name}</label><input id="fullName_${index}" name="fullName_${index}" autocomplete="${index === 0 ? "name" : "off"}" maxlength="${HOTEL_GUEST_REGISTER_LIMITS.name}" value="${escapeHtml(guest.fullName)}" required><label for="residentialAddress_${index}">${c.address}</label><textarea id="residentialAddress_${index}" name="residentialAddress_${index}" autocomplete="${index === 0 ? "street-address" : "off"}" maxlength="${HOTEL_GUEST_REGISTER_LIMITS.address}" aria-describedby="addressHelp_${index}" required>${escapeHtml(guest.residentialAddress)}</textarea><p class="help" id="addressHelp_${index}">${c.addressHelp}</p></fieldset>`).join("")}
${view.documentVersion > 0 || Number(values.expectedVersion) > 0 ? `<label for="correctionReason">${c.reason}</label><textarea id="correctionReason" name="correctionReason" maxlength="${HOTEL_GUEST_REGISTER_LIMITS.reason}" aria-describedby="reasonHelp" required>${escapeHtml(values.correctionReason)}</textarea><p class="help" id="reasonHelp">${c.reasonHelp}</p>` : ""}<button type="submit">${c.save}</button></form>` : `<p>${c.readOnly}</p>${(view.latestSnapshot?.guests ?? []).map(guest => `<div class="card"><strong>${escapeHtml(guest.fullName)}</strong><p class="read-address">${escapeHtml(guest.residentialAddress)}</p></div>`).join("")}`}
<p class="actions"><a href="${escapeHtml(back)}">${c.continue}</a></p>`);
}

function formCommand(body: unknown, count: number) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HotelGuestRegisterServiceError(400, "REGISTER_FORM_INVALID");
  const raw = body as Record<string, unknown>;
  const allowed = new Set(["csrf", "requestId", "expectedVersion", "correctionReason"]);
  for (let index = 0; index < count; index++) { allowed.add(`fullName_${index}`); allowed.add(`residentialAddress_${index}`); }
  if (Object.keys(raw).some(key => /^(fullName|residentialAddress)_\d+$/.test(key) && !allowed.has(key))) {
    throw new HotelGuestRegisterServiceError(400, "REGISTER_GUEST_COUNT_MISMATCH");
  }
  if (Object.keys(raw).some(key => !allowed.has(key)) || typeof raw.requestId !== "string" || !REQUEST_ID.test(raw.requestId) ||
      typeof raw.expectedVersion !== "string" || !/^(0|[1-9]\d{0,15})$/.test(raw.expectedVersion) || !Number.isSafeInteger(Number(raw.expectedVersion)) ||
      (raw.correctionReason !== undefined && typeof raw.correctionReason !== "string")) throw new HotelGuestRegisterServiceError(400, "REGISTER_FORM_INVALID");
  const guests = Array.from({ length: count }, (_, index) => {
    const fullName = raw[`fullName_${index}`], residentialAddress = raw[`residentialAddress_${index}`];
    if (typeof fullName !== "string" || typeof residentialAddress !== "string") throw new HotelGuestRegisterServiceError(400, "REGISTER_FORM_INVALID");
    return { fullName, residentialAddress };
  });
  return { requestId: raw.requestId, expectedVersion: Number(raw.expectedVersion), guests,
    ...(raw.correctionReason === undefined ? {} : { correctionReason: raw.correctionReason }) };
}

/** A card only for a selected, enabled documentary association. It neither
 * determines operational ownership nor changes identity/access eligibility. */
export function renderHotelGuestRegisterEntry(token: string, preferredLanguage: string | null | undefined,
  binding: { id: string; isEnabled: boolean; jurisdictionCode: string } | null | undefined, returnTo: ReturnTo = "access"): string {
  if (!TOKEN.test(token) || !binding?.id || !binding.isEnabled || binding.jurisdictionCode !== "US-PR") return "";
  const language = /^es(?:-|$)/i.test(preferredLanguage ?? "") ? "es" : "en", c = copy[language];
  return `<div class="card"><p><a class="link" href="${escapeHtml(formPath(token, language, returnTo))}">${c.title}</a></p><p class="muted small">${c.linkHelp}</p></div>`;
}

export function buildGuestHotelRegisterRouter(db: PrismaClient, options: Options = {}) {
  const router = Router(), load = options.load ?? (token => getGuestHotelRegister(db, token));
  const save = options.save ?? ((token, command) => submitGuestHotelRegister(db, token, command));
  router.use("/guest/hotel-register/:token", (_req, res, next) => { setHeaders(res); next(); });
  router.get("/guest/hotel-register/:token", async (req, res) => {
    const token = String(req.params.token ?? "");
    let language = languageOf(req);
    try {
      if (!TOKEN.test(token)) throw new HotelGuestRegisterServiceError(404, "REGISTER_UNAVAILABLE");
      const view = await load(token); language = languageOf(req, view.preferredLanguage);
      const secret = SECRET.test(browserSecret(req)) ? browserSecret(req) : randomBytes(32).toString("base64url");
      res.cookie(COOKIE, secret, { httpOnly: true, secure: true, sameSite: "strict", path: "/", maxAge: 3_600_000 });
      return res.type("html").send(form(view, token, secret, language, returnToOf(req), undefined, undefined, req.query.saved === "1"));
    } catch (error) {
      const c = copy[language], status = error instanceof HotelGuestRegisterServiceError ? error.status : 503;
      return res.status(status).type("html").send(page(language, c.unavailable, `<h1>${c.unavailable}</h1><p>${status === 404 ? c.unavailableHelp : c.retry}</p>`));
    }
  });
  router.post("/guest/hotel-register/:token", async (req, res) => {
    const token = String(req.params.token ?? ""), secret = browserSecret(req), submitted = req.body?.csrf;
    let language = languageOf(req);
    if (req.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/x-www-form-urlencoded") return res.status(415).type("text").send("Unsupported form / Formulario no compatible");
    if (!TOKEN.test(token) || !SECRET.test(secret) || typeof submitted !== "string" || !SECRET.test(submitted) ||
        !timingSafeEqual(Buffer.from(secret), Buffer.from(submitted)) || req.get("sec-fetch-site") === "cross-site") {
      const c = copy[language];
      return res.status(403).type("html").send(page(language, c.unavailable, `<h1>${c.unavailable}</h1><p>${c.csrf}</p>`));
    }
    try {
      const view = await load(token); language = languageOf(req, view.preferredLanguage);
      if (!view.canSubmit) throw new HotelGuestRegisterServiceError(409, "REGISTER_NOT_EDITABLE");
      await save(token, formCommand(req.body, view.currentStay.occupantCount));
      return res.redirect(303, `${formPath(token, language, returnToOf(req))}&saved=1`);
    } catch (error) {
      const status = error instanceof HotelGuestRegisterServiceError ? error.status : 503;
      const code = error instanceof HotelGuestRegisterServiceError ? error.code : "REGISTER_UNAVAILABLE";
      if (status === 400 || status === 409) {
        try {
          const view = await load(token); language = languageOf(req, view.preferredLanguage); const c = copy[language];
          const notice = /CONFLICT|CONCURRENT_CHANGE/.test(code) ? c.conflict : code === "REGISTER_GUEST_COUNT_MISMATCH" ? c.count :
            code === "REGISTER_CORRECTION_REASON_REQUIRED" ? c.reasonRequired : c.invalid;
          return res.status(status).type("html").send(form(view, token, secret, language, returnToOf(req), preservedValues(view, req.body ?? {}), notice));
        } catch { /* Eligibility changed while handling the failed submission. */ }
      }
      const c = copy[language];
      return res.status(status === 400 || status === 409 ? 404 : status).type("html")
        .send(page(language, c.unavailable, `<h1>${c.unavailable}</h1><p>${status === 404 || status === 400 || status === 409 ? c.unavailableHelp : c.retry}</p>`));
    }
  });
  return router;
}
