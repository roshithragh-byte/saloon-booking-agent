/**
 * Google Calendar Integration Service for Salon Bookings
 * Enforces fail-closed availability and explicit Asia/Kolkata timezone handling
 */
"use strict";

const fs = require('fs');
const path = require('path');
const { google } = require('googleapis');
const salonConfig = require('../data/salon-config.json');

const CREDENTIALS_PATH = path.join(__dirname, '..', 'oauth-credentials.json');
const TOKEN_PATH = path.join(__dirname, '..', 'token.json');
const SERVICE_ACCOUNT_PATH = path.join(__dirname, '..', 'service-account.json');
const SCOPES = ['https://www.googleapis.com/auth/calendar'];
const TIMEZONE_OFFSET_STR = "+05:30"; // Asia/Kolkata

function parseJsonOrBase64(raw, label) {
  if (!raw) return null;
  const trimmed = raw.trim();
  try {
    return JSON.parse(trimmed);
  } catch (e) {
    try {
      const decoded = Buffer.from(trimmed, 'base64').toString('utf8');
      return JSON.parse(decoded);
    } catch (e2) {
      console.error(`Failed to parse ${label} environment variable:`, e.message);
      return null;
    }
  }
}

class GoogleCalendarService {
  constructor() {
    this.serviceAccountAuth = null;
    this.oAuth2Client = null;
    this.authMode = null;
    this.hasToken = false;
    this.lastAuthError = null;
    this.initClient();
  }

  getCalendarId() {
    return (process.env.GOOGLE_CALENDAR_ID || 'primary').trim() || 'primary';
  }

  isAuthError(err) {
    if (!err) return false;
    const msg = String(err.message || '').toLowerCase();
    const apiErr = String(err.response?.data?.error || '').toLowerCase();
    const apiDesc = String(err.response?.data?.error_description || '').toLowerCase();
    const combined = `${msg} ${apiErr} ${apiDesc}`;
    return (
      combined.includes('invalid_grant') ||
      combined.includes('invalid_client') ||
      combined.includes('unauthorized_client') ||
      combined.includes('token has been expired or revoked') ||
      combined.includes('invalid credentials') ||
      combined.includes('calendar_not_authorized') ||
      err.code === 401 ||
      err.status === 401
    );
  }

  #persistRefreshedTokens(tokens) {
    if (!tokens || !this.oAuth2Client) return;
    try {
      const current = this.oAuth2Client.credentials || {};
      const merged = { ...current, ...tokens };
      this.oAuth2Client.setCredentials(merged);
      this.hasToken = true;
      this.lastAuthError = null;
      fs.writeFileSync(TOKEN_PATH, JSON.stringify(merged, null, 2));
    } catch (err) {
      console.warn("⚠️ Unable to persist refreshed Google OAuth token to disk:", err.message);
    }
  }

  initClient() {
    this.serviceAccountAuth = null;
    this.oAuth2Client = null;
    this.authMode = null;
    this.hasToken = false;
    this.lastAuthError = null;

    // 1. Prefer Google Service Account (non-expiring server-to-server auth)
    let serviceAccount = null;
    if (process.env.GOOGLE_SERVICE_ACCOUNT_JSON) {
      serviceAccount = parseJsonOrBase64(process.env.GOOGLE_SERVICE_ACCOUNT_JSON, 'GOOGLE_SERVICE_ACCOUNT_JSON');
    } else if (fs.existsSync(SERVICE_ACCOUNT_PATH)) {
      try {
        serviceAccount = JSON.parse(fs.readFileSync(SERVICE_ACCOUNT_PATH, 'utf8'));
      } catch (e) {
        console.error("Failed to parse service-account.json:", e.message);
      }
    }

    if (serviceAccount && serviceAccount.client_email && serviceAccount.private_key) {
      const privateKey = String(serviceAccount.private_key).replace(/\\n/g, '\n');
      this.serviceAccountAuth = new google.auth.JWT({
        email: serviceAccount.client_email,
        key: privateKey,
        scopes: SCOPES,
      });
      this.authMode = 'service_account';
      const calendarId = this.getCalendarId();
      console.log(`✅ Google Calendar Service Account loaded (${serviceAccount.client_email}) for calendar: ${calendarId}`);
      if (calendarId === 'primary') {
        console.warn("⚠️ GOOGLE_CALENDAR_ID is not set; using 'primary' for Service Account. Set GOOGLE_CALENDAR_ID to the shared salon calendar email.");
      }
      return;
    }

    // 2. Fallback to OAuth2 client credentials + token
    let credentials = null;

    if (process.env.GOOGLE_OAUTH_CREDENTIALS) {
      credentials = parseJsonOrBase64(process.env.GOOGLE_OAUTH_CREDENTIALS, 'GOOGLE_OAUTH_CREDENTIALS');
    } else if (fs.existsSync(CREDENTIALS_PATH)) {
      const content = fs.readFileSync(CREDENTIALS_PATH, 'utf8');
      credentials = JSON.parse(content);
    }

    if (!credentials) {
      console.warn("⚠️ Google Calendar credentials not found. Set GOOGLE_SERVICE_ACCOUNT_JSON (recommended) or GOOGLE_OAUTH_CREDENTIALS / oauth-credentials.json.");
      return;
    }

    const { client_secret, client_id, redirect_uris } = credentials.web || credentials.installed;

    this.oAuth2Client = new google.auth.OAuth2(
      client_id,
      client_secret,
      redirect_uris[0]
    );
    this.oAuth2Client.on('tokens', (tokens) => this.#persistRefreshedTokens(tokens));

    let envToken = null;
    if (process.env.GOOGLE_TOKEN) {
      envToken = parseJsonOrBase64(process.env.GOOGLE_TOKEN, 'GOOGLE_TOKEN');
    }

    let fileToken = null;
    if (fs.existsSync(TOKEN_PATH)) {
      try {
        fileToken = JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8'));
      } catch (e) {
        console.error("Failed to parse token.json:", e.message);
      }
    }

    // If both exist, prefer the fresher token so re-authorizing via /auth/google isn't overridden by a stale env var
    let token = envToken || fileToken;
    if (envToken && fileToken && (fileToken.expiry_date || 0) > (envToken.expiry_date || 0)) {
      token = fileToken;
    }

    if (token) {
      this.oAuth2Client.setCredentials(token);
      this.hasToken = true;
      this.authMode = 'oauth2';
      console.log("✅ Google Calendar OAuth token loaded successfully.");
      if (token.refresh_token_expires_in) {
        const days = (token.refresh_token_expires_in / 86400).toFixed(1);
        console.warn(`⚠️ Google OAuth refresh token expires in ${days} days (OAuth app is in Testing mode). Publish the OAuth app in Google Cloud Console or switch to a Service Account.`);
      }
    } else {
      console.warn("⚠️ token not found in env (GOOGLE_TOKEN) or file (token.json). Please visit /auth/google to connect your Google Calendar.");
    }
  }

  generateAuthUrl() {
    if (!this.oAuth2Client) this.initClient();
    if (!this.oAuth2Client) {
      throw new Error("OAuth2 client is not configured (missing oauth-credentials.json or GOOGLE_OAUTH_CREDENTIALS).");
    }
    return this.oAuth2Client.generateAuthUrl({
      access_type: 'offline',
      prompt: 'consent',
      scope: SCOPES,
    });
  }

  async saveTokenFromCode(code) {
    if (!this.oAuth2Client) this.initClient();
    if (!this.oAuth2Client) {
      throw new Error("OAuth2 client is not configured (missing oauth-credentials.json or GOOGLE_OAUTH_CREDENTIALS).");
    }
    const { tokens } = await this.oAuth2Client.getToken(code);
    this.oAuth2Client.setCredentials(tokens);
    this.hasToken = true;
    this.authMode = 'oauth2';
    this.lastAuthError = null;
    try {
      fs.writeFileSync(TOKEN_PATH, JSON.stringify(tokens, null, 2));
      console.log("✅ OAuth token successfully saved to token.json!");
    } catch (err) {
      console.warn("⚠️ OAuth token loaded in memory but could not write token.json:", err.message);
    }
    return tokens;
  }

  isAuthorized() {
    if (this.serviceAccountAuth) return true;
    return Boolean(
      this.oAuth2Client &&
      (this.hasToken || Boolean(process.env.GOOGLE_TOKEN) || fs.existsSync(TOKEN_PATH))
    );
  }

  getAuthStatus() {
    const authorized = this.isAuthorized();
    return {
      authorized,
      healthy: authorized && !this.lastAuthError,
      mode: this.authMode,
      calendarId: this.getCalendarId(),
      lastError: this.lastAuthError,
    };
  }

  getCalendar() {
    if (!this.isAuthorized()) {
      throw new Error("Google Calendar is not authorized. Configure GOOGLE_SERVICE_ACCOUNT_JSON or visit /auth/google first.");
    }
    return google.calendar({ version: 'v3', auth: this.serviceAccountAuth || this.oAuth2Client });
  }

  /**
   * Find busy slots on a given date (YYYY-MM-DD) strictly in Asia/Kolkata timezone
   */
  async getBusySlots(dateStr) {
    if (!this.isAuthorized()) {
      throw new Error("Google Calendar not authorized");
    }

    const calendar = this.getCalendar();
    const timeZone = salonConfig.timezone || 'Asia/Kolkata';
    const calendarId = this.getCalendarId();

    // Explicit ISO with Asia/Kolkata +05:30 timezone boundary
    const timeMin = `${dateStr}T00:00:00${TIMEZONE_OFFSET_STR}`;
    const timeMax = `${dateStr}T23:59:59${TIMEZONE_OFFSET_STR}`;

    const response = await calendar.freebusy.query({
      requestBody: {
        timeMin: new Date(timeMin).toISOString(),
        timeMax: new Date(timeMax).toISOString(),
        timeZone,
        items: [{ id: calendarId }]
      }
    });

    this.lastAuthError = null;
    const calendars = response.data?.calendars || {};
    const busy = calendars[calendarId]?.busy || calendars.primary?.busy || [];
    let crmBusy = [];
    try { crmBusy = await require('./sync-service').getMergedCrmBusy(dateStr); } catch (e) { crmBusy = []; }
    return crmBusy.length ? busy.concat(crmBusy) : busy;
  }

  /**
   * Get available slots for a given date taking into account service duration.
   * Fail-Closed Policy: Returns available: false with errorCode if Calendar is unavailable or auth fails.
   */
  async getAvailableSlots(dateStr, durationMin = 45) {
    const candidateSlots = ["10:00 AM", "11:30 AM", "01:30 PM", "03:00 PM", "04:30 PM", "06:00 PM", "07:00 PM"];
    
    // Fail closed if not connected
    if (!this.isAuthorized()) {
      return { available: false, error: "CALENDAR_NOT_AUTHORIZED", errorCode: "CALENDAR_NOT_AUTHORIZED", slots: [] };
    }

    try {
      const busySlots = await this.getBusySlots(dateStr);
      if (!busySlots || busySlots.length === 0) {
        return { available: true, slots: candidateSlots };
      }

      // Filter slots that overlap with any busy event using the exact service duration
      const validSlots = candidateSlots.filter(slot => {
        const slotTime = this.parseSlotToDate(dateStr, slot);
        const slotEnd = new Date(slotTime.getTime() + durationMin * 60 * 1000);

        const overlaps = busySlots.some(b => {
          const bStart = new Date(b.start);
          const bEnd = new Date(b.end);
          return (slotTime < bEnd && slotEnd > bStart);
        });

        return !overlaps;
      });

      return { available: true, slots: validSlots };
    } catch (err) {
      const authFailed = this.isAuthError(err);
      if (authFailed) {
        this.lastAuthError = err.message;
        console.error(`Fail-Closed: Google Calendar authentication error (${err.message}). Re-authorize via /auth/google (and publish OAuth app) or configure GOOGLE_SERVICE_ACCOUNT_JSON.`);
      } else {
        console.error("Fail-Closed: Error checking calendar busy status:", err.message);
      }
      return {
        available: false,
        error: err.message,
        errorCode: authFailed ? "CALENDAR_AUTH_ERROR" : "CALENDAR_ERROR",
        slots: []
      };
    }
  }

  /**
   * Detailed window availability check distinguishing slot conflicts from calendar/auth errors
   */
  async checkWindowAvailability(dateStr, timeStr, durationMin = 45) {
    if (!this.isAuthorized()) {
      return { available: false, error: "CALENDAR_NOT_AUTHORIZED", errorCode: "CALENDAR_NOT_AUTHORIZED" };
    }
    try {
      const busySlots = await this.getBusySlots(dateStr);
      const slotStart = this.parseSlotToDate(dateStr, timeStr);
      const slotEnd = new Date(slotStart.getTime() + durationMin * 60 * 1000);

      const overlaps = busySlots.some(b => {
        const bStart = new Date(b.start);
        const bEnd = new Date(b.end);
        return (slotStart < bEnd && slotEnd > bStart);
      });

      return overlaps
        ? { available: false, error: null, errorCode: "SLOT_CONFLICT" }
        : { available: true, error: null, errorCode: null };
    } catch (err) {
      const authFailed = this.isAuthError(err);
      if (authFailed) {
        this.lastAuthError = err.message;
        console.error(`Window availability check failed due to Google Calendar auth error (${err.message}).`);
      } else {
        console.error("Window availability check failed:", err.message);
      }
      return {
        available: false,
        error: err.message,
        errorCode: authFailed ? "CALENDAR_AUTH_ERROR" : "CALENDAR_ERROR"
      };
    }
  }

  /**
   * Check if a specific time window [start, start + durationMin] is strictly available
   */
  async isWindowAvailable(dateStr, timeStr, durationMin = 45) {
    const res = await this.checkWindowAvailability(dateStr, timeStr, durationMin);
    return res.available;
  }

  parseSlotToDate(dateStr, slotStr) {
    const [time, modifier] = slotStr.trim().split(/\s+/);
    let [hours, minutes] = time.split(':').map(Number);
    if (modifier && modifier.toUpperCase() === 'PM' && hours < 12) hours += 12;
    if (modifier && modifier.toUpperCase() === 'AM' && hours === 12) hours = 0;

    const dateFormatted = `${dateStr}T${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:00${TIMEZONE_OFFSET_STR}`;
    return new Date(dateFormatted);
  }

  /**
   * Create an event on the Google Calendar with IST timezone
   */
  async createCalendarEvent(booking) {
    const calendar = this.getCalendar();
    const timeZone = salonConfig.timezone || 'Asia/Kolkata';

    const startDateTime = this.parseSlotToDate(booking.date, booking.time);
    const durationMin = booking.durationMin || 45;
    const endDateTime = new Date(startDateTime.getTime() + durationMin * 60 * 1000);

    const event = {
      summary: `✂️ ${booking.serviceName} - ${booking.customerName}`,
      location: salonConfig.address,
      description: [
        `Service: ${booking.serviceName}`,
        `Price: ${booking.price || 'N/A'}`,
        `Assigned Staff: ${booking.staffName || 'Any Available'}`,
        `Customer Name: ${booking.customerName}`,
        `Customer WhatsApp: +${booking.customerPhone}`,
        `Booking ID: ${booking.id || 'N/A'}`
      ].join('\n'),
      start: {
        dateTime: startDateTime.toISOString(),
        timeZone: timeZone,
      },
      end: {
        dateTime: endDateTime.toISOString(),
        timeZone: timeZone,
      },
      reminders: {
        useDefault: false,
        overrides: [
          { method: 'popup', minutes: 60 },
          { method: 'popup', minutes: 15 }
        ]
      }
    };

    const res = await calendar.events.insert({
      calendarId: this.getCalendarId(),
      requestBody: event,
    });

    this.lastAuthError = null;
    console.log("📅 Google Calendar event created successfully:", res.data.htmlLink);
    return res.data;
  }
}

module.exports = new GoogleCalendarService();
