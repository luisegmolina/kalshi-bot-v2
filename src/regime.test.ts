import test from "node:test";
import assert from "node:assert/strict";
import {
  getRegime,
  isWeekend,
  getChicagoDayKey,
  getChicagoDayOfWeek,
  getChicagoCalendar,
  regimeLabelES,
  regimeLabelEN,
  parseRegimeFilter,
  REGIME_TIME_ZONE,
} from "./regime.js";

test("régimen: sábado y domingo son fin de semana; lunes–viernes, semana", () => {
  assert.equal(REGIME_TIME_ZONE, "America/Chicago");
  // Fechas reales de la semana del 30-nov-2026 (America/Chicago).
  const cases: Array<[string, "weekday" | "weekend"]> = [
    ["2026-11-22T12:00:00-06:00", "weekend"], // domingo
    ["2026-11-23T12:00:00-06:00", "weekday"], // lunes
    ["2026-11-24T12:00:00-06:00", "weekday"], // martes
    ["2026-11-25T12:00:00-06:00", "weekday"], // miércoles
    ["2026-11-26T12:00:00-06:00", "weekday"], // jueves
    ["2026-11-27T12:00:00-06:00", "weekday"], // viernes
    ["2026-11-28T12:00:00-06:00", "weekend"], // sábado (día del test del walk-forward 01:39)
    ["2026-11-29T12:00:00-06:00", "weekend"], // domingo
    ["2026-11-30T12:00:00-06:00", "weekday"], // lunes
  ];
  for (const [iso, expected] of cases) {
    const ms = Date.parse(iso);
    assert.equal(getRegime(ms), expected, `${iso} debe ser ${expected}`);
    assert.equal(isWeekend(ms), expected === "weekend", `${iso} isWeekend`);
  }
});

test("régimen: el día es el de Chicago, nunca el de UTC", () => {
  // Lunes 30-nov-2026 00:30 UTC = domingo 29-nov 18:30 CST: fin de semana.
  const monday0030Utc = Date.UTC(2026, 10, 30, 0, 30, 0);
  assert.equal(getRegime(monday0030Utc), "weekend");
  assert.equal(getChicagoDayKey(monday0030Utc), "2026-11-29");
  assert.equal(getChicagoDayOfWeek(monday0030Utc), 0, "domingo = 0");
  // Lunes 30-nov 05:30 UTC = domingo 29-nov 23:30 CST: todavía fin de semana.
  assert.equal(getRegime(Date.UTC(2026, 10, 30, 5, 30, 0)), "weekend");
  assert.equal(getChicagoDayKey(Date.UTC(2026, 10, 30, 5, 30, 0)), "2026-11-29");
  // Lunes 30-nov 06:30 UTC = lunes 00:30 CST: ya es día de semana.
  assert.equal(getRegime(Date.UTC(2026, 10, 30, 6, 30, 0)), "weekday");
  assert.equal(getChicagoDayKey(Date.UTC(2026, 10, 30, 6, 30, 0)), "2026-11-30");
  // Lunes 30-nov 07:00 UTC = lunes 01:00 CST: ya es día de semana.
  const monday0700Utc = Date.UTC(2026, 10, 30, 7, 0, 0);
  assert.equal(getRegime(monday0700Utc), "weekday");
  assert.equal(getChicagoDayKey(monday0700Utc), "2026-11-30");
  assert.equal(getChicagoDayOfWeek(monday0700Utc), 1, "lunes = 1");
  // Y al otro lado: sábado 28-nov 05:30 UTC = viernes 27-nov 23:30 CST.
  assert.equal(getRegime(Date.UTC(2026, 10, 28, 5, 30, 0)), "weekday");
  assert.equal(getChicagoDayKey(Date.UTC(2026, 10, 28, 5, 30, 0)), "2026-11-27");
});

test("calendario de Chicago: day_key, hora y minuto en America/Chicago", () => {
  const cal = getChicagoCalendar(Date.UTC(2026, 10, 30, 15, 45, 0));
  assert.equal(cal.day_key, "2026-11-30");
  assert.equal(cal.day_of_week, 1);
  assert.equal(cal.hour, 9, "15:45 UTC = 09:45 CST");
  assert.equal(cal.minute, 45);
  assert.equal(cal.is_weekend, false);
  // Verano (CDT, UTC-5): 15:45 UTC = 10:45 CDT.
  const summer = getChicagoCalendar(Date.UTC(2026, 6, 4, 15, 45, 0));
  assert.equal(summer.day_key, "2026-07-04");
  assert.equal(summer.hour, 10);
  assert.equal(summer.is_weekend, true, "4-jul-2026 es sábado");
});

test("etiquetas de régimen en español e inglés", () => {
  assert.match(regimeLabelES("weekday"), /lunes a viernes/);
  assert.match(regimeLabelES("weekend"), /sábado y domingo/);
  assert.match(regimeLabelES("all"), /mezclado/);
  assert.match(regimeLabelEN("weekday"), /Monday to Friday/);
  assert.match(regimeLabelEN("weekend"), /Saturday and Sunday/);
  assert.match(regimeLabelEN("all"), /mixed/);
});

test("parseRegimeFilter: acepta los tres valores y usa el fallback si no es válido", () => {
  assert.equal(parseRegimeFilter("weekday"), "weekday");
  assert.equal(parseRegimeFilter("weekend"), "weekend");
  assert.equal(parseRegimeFilter("all"), "all");
  assert.equal(parseRegimeFilter(" WEEKDAY "), "weekday", "sin distinción de mayúsculas ni espacios");
  assert.equal(parseRegimeFilter("mezclado"), "weekday", "valor inválido → fallback por defecto");
  assert.equal(parseRegimeFilter(undefined), "weekday");
  assert.equal(parseRegimeFilter("nope", "all"), "all", "fallback explícito");
});
