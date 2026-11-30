import { urlencoded, type Request, type RequestHandler } from "express";

const FORM_PATH = /^\/guest\/hotel-register\/[A-Za-z0-9_-]{16,200}\/?$/;

function isHotelRegisterForm(req: Request): boolean {
  return req.method === "POST" && FORM_PATH.test(req.path) &&
    req.get("content-type")?.split(";")[0]?.trim().toLowerCase() === "application/x-www-form-urlencoded";
}

/** Only this HTML navigation uses the route's secure cookie/CSRF guards. JSON,
 * preflights, other methods and other paths still use the normal CORS policy. */
export function withHotelGuestRegisterFormCors(corsMiddleware: RequestHandler): RequestHandler {
  return (req, res, next) => isHotelRegisterForm(req) ? next() : corsMiddleware(req, res, next);
}

/** Mount before the existing general body parsers. The dedicated bound permits
 * 50 Unicode names/addresses after URL encoding without widening other routes. */
export function buildHotelGuestRegisterFormBodyParser(): RequestHandler {
  const parse = urlencoded({ extended: false, limit: "1mb", parameterLimit: 160 });
  return (req, res, next) => {
    if (!isHotelRegisterForm(req)) return next();
    parse(req, res, error => {
      if (!error) return next();
      const status = (error as { status?: number }).status === 413 ? 413 : 400;
      res.set({ "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow, noarchive" });
      res.status(status).type("text").send("Unable to read this form. / No se pudo leer este formulario.");
    });
  };
}
