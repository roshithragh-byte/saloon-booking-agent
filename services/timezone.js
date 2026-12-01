/**
 * Asia/Kolkata (IST, UTC+05:30) date utilities.
 * Always computes salon calendar dates in IST regardless of server timezone (e.g. UTC on Cloud Run).
 */
"use strict";

const IST_OFFSET_MS = 330 * 60 * 1000; // +05:30
const DAY_MS = 24 * 60 * 60 * 1000;
const DAYS_OF_WEEK = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function getIstDateParts(addDays = 0, nowMs = Date.now()) {
  const shifted = new Date(nowMs + IST_OFFSET_MS + addDays * DAY_MS);
  const year = shifted.getUTCFullYear();
  const monthIndex = shifted.getUTCMonth();
  const day = shifted.getUTCDate();
  const dayOfWeek = shifted.getUTCDay();
  const iso = `${year}-${String(monthIndex + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

  return {
    iso,
    year,
    month: monthIndex + 1,
    day,
    dayOfWeek,
    dayName: DAYS_OF_WEEK[dayOfWeek],
    monthName: MONTHS[monthIndex]
  };
}

function getIstDateIso(addDays = 0, nowMs = Date.now()) {
  return getIstDateParts(addDays, nowMs).iso;
}

function getIstTodayIso(nowMs = Date.now()) {
  return getIstDateIso(0, nowMs);
}

module.exports = {
  IST_OFFSET_MS,
  getIstDateParts,
  getIstDateIso,
  getIstTodayIso
};
