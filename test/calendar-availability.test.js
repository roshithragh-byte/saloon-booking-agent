"use strict";

const test = require('node:test');
const assert = require('node:assert/strict');
const calendarService = require('../services/calendar');
const bookingStore = require('../services/booking-store');
const Conversation = require('../services/conversation');
const GraphApi = require('../services/graph-api');

const SENDER_PHONE_ID = '1438030339393992';

function stubGraphApi(t) {
  const sent = [];
  const origText = GraphApi.sendTextMessage;
  const origButtons = GraphApi.sendInteractiveButtons;
  const origList = GraphApi.sendInteractiveList;

  GraphApi.sendTextMessage = async (msgId, sId, to, text) => {
    const rec = { type: 'text', to, text };
    sent.push(rec);
    return { success: true };
  };
  GraphApi.sendInteractiveButtons = async (msgId, sId, to, text, buttons, header) => {
    const rec = { type: 'buttons', to, text, buttons, header };
    sent.push(rec);
    return { success: true };
  };
  GraphApi.sendInteractiveList = async (msgId, sId, to, text, btn, sections, header) => {
    const rec = { type: 'list', to, text, btn, sections, header };
    sent.push(rec);
    return { success: true };
  };

  t.after(() => {
    GraphApi.sendTextMessage = origText;
    GraphApi.sendInteractiveButtons = origButtons;
    GraphApi.sendInteractiveList = origList;
  });

  return sent;
}

test('calendar auth failure (invalid_grant) surfaces CALENDAR_AUTH_ERROR and does not say "All slots are booked"', async (t) => {
  const sent = stubGraphApi(t);
  const origAuth = calendarService.isAuthorized;
  const origGetCal = calendarService.getCalendar;
  const origLastErr = calendarService.lastAuthError;

  calendarService.isAuthorized = () => true;
  calendarService.getCalendar = () => ({
    freebusy: {
      query: async () => {
        throw new Error('invalid_grant');
      }
    }
  });

  t.after(() => {
    calendarService.isAuthorized = origAuth;
    calendarService.getCalendar = origGetCal;
    calendarService.lastAuthError = origLastErr;
  });

  // Direct calendar check
  const direct = await calendarService.getAvailableSlots('2026-12-03', 45);
  assert.equal(direct.available, false);
  assert.equal(direct.errorCode, 'CALENDAR_AUTH_ERROR');
  assert.equal(direct.error, 'invalid_grant');
  assert.deepEqual(direct.slots, []);
  assert.equal(calendarService.getAuthStatus().healthy, false);
  assert.equal(calendarService.getAuthStatus().lastError, 'invalid_grant');

  // End-to-end conversation: selecting date on broken calendar must NOT claim all slots are booked
  const phone = '919900112201';
  await Conversation.handleMessage(SENDER_PHONE_ID, {
    id: 'wamid_auth_err_1',
    from: phone,
    _contactName: 'Roshith',
    type: 'interactive',
    interactive: {
      type: 'list_reply',
      list_reply: { id: 'date_2026-12-03', title: 'Thu, 3 Dec' }
    }
  });

  const last = sent[sent.length - 1];
  assert.equal(last.type, 'text');
  assert.doesNotMatch(last.text, /All slots are booked/i);
  assert.match(last.text, /calendar is temporarily unavailable/i);
});

test('genuinely full day says "All slots are booked" and resets state so user can type another date', async (t) => {
  const sent = stubGraphApi(t);
  const origAuth = calendarService.isAuthorized;
  const origGetCal = calendarService.getCalendar;
  const origLastErr = calendarService.lastAuthError;

  calendarService.isAuthorized = () => true;
  calendarService.getCalendar = () => ({
    freebusy: {
      query: async ({ requestBody }) => {
        const isDec3 = requestBody.timeMin.startsWith('2026-12-02T18:30');
        return {
          data: {
            calendars: {
              primary: {
                busy: isDec3
                  ? [{ start: '2026-12-03T00:00:00+05:30', end: '2026-12-03T23:59:59+05:30' }]
                  : []
              }
            }
          }
        };
      }
    }
  });

  t.after(() => {
    calendarService.isAuthorized = origAuth;
    calendarService.getCalendar = origGetCal;
    calendarService.lastAuthError = origLastErr;
  });

  const phone = '919900112202';
  // 1. Pick fully-booked 2026-12-03
  await Conversation.handleMessage(SENDER_PHONE_ID, {
    id: 'wamid_full_1',
    from: phone,
    _contactName: 'Roshith',
    type: 'interactive',
    interactive: {
      type: 'list_reply',
      list_reply: { id: 'date_2026-12-03', title: 'Thu, 3 Dec' }
    }
  });

  assert.equal(sent[sent.length - 1].type, 'text');
  assert.match(sent[sent.length - 1].text, /All slots are booked for 2026-12-03/i);

  // 2. User types another date -> must immediately work (state reset to AWAITING_DATE)
  await Conversation.handleMessage(SENDER_PHONE_ID, {
    id: 'wamid_full_2',
    from: phone,
    type: 'text',
    text: { body: '2026-12-04' }
  });

  const next = sent[sent.length - 1];
  assert.equal(next.type, 'list');
  assert.match(next.header, /Step 2: Select Time/i);
  assert.ok(next.sections[0].rows.length > 0);
});

test('selecting a service before time slot prompts for date/time instead of rendering Time: null', async (t) => {
  const sent = stubGraphApi(t);
  const origAuth = calendarService.isAuthorized;
  const origGetCal = calendarService.getCalendar;

  calendarService.isAuthorized = () => true;
  calendarService.getCalendar = () => ({
    freebusy: {
      query: async () => ({ data: { calendars: { primary: { busy: [] } } } })
    }
  });

  t.after(() => {
    calendarService.isAuthorized = origAuth;
    calendarService.getCalendar = origGetCal;
  });

  const phone = '919900112203';
  // 1. User chooses a service directly without picking date or time first
  await Conversation.handleMessage(SENDER_PHONE_ID, {
    id: 'wamid_guard_1',
    from: phone,
    _contactName: 'Roshith',
    type: 'interactive',
    interactive: {
      type: 'list_reply',
      list_reply: { id: 'srv_kids_cut', title: 'Kids Cut & Styling (<12)' }
    }
  });

  let last = sent[sent.length - 1];
  assert.equal(last.type, 'list');
  assert.match(last.header, /Step 2: Select Date/i);
  assert.doesNotMatch(last.text, /Time:\s*null/i);

  // 2. Pick date -> should prompt for time slots
  await Conversation.handleMessage(SENDER_PHONE_ID, {
    id: 'wamid_guard_2',
    from: phone,
    type: 'interactive',
    interactive: {
      type: 'list_reply',
      list_reply: { id: 'date_2026-12-05', title: 'Sat, 5 Dec' }
    }
  });

  last = sent[sent.length - 1];
  assert.equal(last.type, 'list');
  assert.match(last.header, /Step 2: Select Time/i);

  // 3. Pick time -> since service is already chosen, goes straight to Step 4 Confirmation with non-null time
  await Conversation.handleMessage(SENDER_PHONE_ID, {
    id: 'wamid_guard_3',
    from: phone,
    type: 'interactive',
    interactive: {
      type: 'list_reply',
      list_reply: { id: 'slot_10:00_AM', title: '10:00 AM' }
    }
  });

  last = sent[sent.length - 1];
  assert.equal(last.type, 'buttons');
  assert.match(last.header, /Step 4: Review & Confirm/i);
  assert.match(last.text, /10:00 AM \(25 mins\)/);
  assert.doesNotMatch(last.text, /null/);
});

test('confirmation distinguishes calendar outage from real slot conflict', async (t) => {
  const sent = stubGraphApi(t);
  const origAuth = calendarService.isAuthorized;
  const origGetCal = calendarService.getCalendar;
  const origLastErr = calendarService.lastAuthError;

  let mode = 'open';
  calendarService.isAuthorized = () => true;
  calendarService.getCalendar = () => ({
    freebusy: {
      query: async () => {
        if (mode === 'auth_error') throw new Error('invalid_grant');
        return { data: { calendars: { primary: { busy: [] } } } };
      }
    }
  });

  t.after(() => {
    calendarService.isAuthorized = origAuth;
    calendarService.getCalendar = origGetCal;
    calendarService.lastAuthError = origLastErr;
  });

  const phone = '919900112204';
  await Conversation.handleMessage(SENDER_PHONE_ID, {
    id: 'wamid_conf_1',
    from: phone,
    _contactName: 'Roshith',
    type: 'interactive',
    interactive: { type: 'list_reply', list_reply: { id: 'date_2026-12-06', title: 'Sun, 6 Dec' } }
  });
  await Conversation.handleMessage(SENDER_PHONE_ID, {
    id: 'wamid_conf_2',
    from: phone,
    type: 'interactive',
    interactive: { type: 'list_reply', list_reply: { id: 'slot_11:30_AM', title: '11:30 AM' } }
  });
  await Conversation.handleMessage(SENDER_PHONE_ID, {
    id: 'wamid_conf_3',
    from: phone,
    type: 'interactive',
    interactive: { type: 'list_reply', list_reply: { id: 'srv_mens_classic', title: "Men's Classic Cut" } }
  });

  // Calendar token expires right before Confirm tap
  mode = 'auth_error';
  await Conversation.handleMessage(SENDER_PHONE_ID, {
    id: 'wamid_conf_4',
    from: phone,
    type: 'interactive',
    interactive: { type: 'button_reply', button_reply: { id: 'btn_confirm_booking', title: 'Confirm Booking ✅' } }
  });

  const last = sent[sent.length - 1];
  assert.equal(last.type, 'text');
  assert.doesNotMatch(last.text, /was just booked/i);
  assert.match(last.text, /calendar is temporarily unavailable/i);
});

test('service account credentials initialize cleanly from GOOGLE_SERVICE_ACCOUNT_JSON and GOOGLE_CALENDAR_ID', () => {
  const origSa = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  const origCalId = process.env.GOOGLE_CALENDAR_ID;

  try {
    const fakeSa = {
      client_email: 'salon-bot@example.iam.gserviceaccount.com',
      private_key: '-----BEGIN PRIVATE KEY-----\\nFAKEKEY\\n-----END PRIVATE KEY-----\\n'
    };
    process.env.GOOGLE_SERVICE_ACCOUNT_JSON = Buffer.from(JSON.stringify(fakeSa)).toString('base64');
    process.env.GOOGLE_CALENDAR_ID = 'salon@example.com';

    calendarService.initClient();

    assert.equal(calendarService.isAuthorized(), true);
    const status = calendarService.getAuthStatus();
    assert.equal(status.mode, 'service_account');
    assert.equal(status.calendarId, 'salon@example.com');
    assert.equal(status.healthy, true);
  } finally {
    if (origSa === undefined) delete process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
    else process.env.GOOGLE_SERVICE_ACCOUNT_JSON = origSa;
    if (origCalId === undefined) delete process.env.GOOGLE_CALENDAR_ID;
    else process.env.GOOGLE_CALENDAR_ID = origCalId;
    calendarService.initClient();
  }
});

test('stop command aborts mid-flow booking at any stage and clears draft', async (t) => {
  const sent = stubGraphApi(t);
  const origAuth = calendarService.isAuthorized;
  const origGetCal = calendarService.getCalendar;

  calendarService.isAuthorized = () => true;
  calendarService.getCalendar = () => ({
    freebusy: {
      query: async () => ({ data: { calendars: { primary: { busy: [] } } } })
    }
  });

  t.after(() => {
    calendarService.isAuthorized = origAuth;
    calendarService.getCalendar = origGetCal;
  });

  // 1. Mid-booking text "stop" during Step 2 / Step 3 / Step 4 clears draft and blocks stale confirm
  const phone = '919900112205';
  await Conversation.handleMessage(SENDER_PHONE_ID, {
    id: 'wamid_stop_1',
    from: phone,
    _contactName: 'Roshith',
    type: 'interactive',
    interactive: { type: 'list_reply', list_reply: { id: 'date_2026-12-06', title: 'Sun, 6 Dec' } }
  });
  await Conversation.handleMessage(SENDER_PHONE_ID, {
    id: 'wamid_stop_2',
    from: phone,
    type: 'interactive',
    interactive: { type: 'list_reply', list_reply: { id: 'slot_10:00_AM', title: '10:00 AM' } }
  });
  await Conversation.handleMessage(SENDER_PHONE_ID, {
    id: 'wamid_stop_3',
    from: phone,
    type: 'text',
    text: { body: 'Stop!' }
  });

  let last = sent[sent.length - 1];
  assert.equal(last.type, 'text');
  assert.match(last.text, /stopped and cleared your current booking/i);

  // Sending stop again when already IDLE gives idle message
  await Conversation.handleMessage(SENDER_PHONE_ID, {
    id: 'wamid_stop_4',
    from: phone,
    type: 'text',
    text: { body: 'cancel' }
  });
  last = sent[sent.length - 1];
  assert.match(last.text, /No booking is currently in progress/i);

  // Tapping an old Confirm button after stopping must NOT book anything
  await Conversation.handleMessage(SENDER_PHONE_ID, {
    id: 'wamid_stop_5',
    from: phone,
    type: 'interactive',
    interactive: { type: 'button_reply', button_reply: { id: 'btn_confirm_booking', title: 'Confirm Booking ✅' } }
  });
  last = sent[sent.length - 1];
  assert.match(last.text, /incomplete/i);

  // 2. Step 4 Confirmation card includes Cancel button and clicking it aborts cleanly
  const phone2 = '919900112206';
  await Conversation.handleMessage(SENDER_PHONE_ID, {
    id: 'wamid_stop_b1',
    from: phone2,
    _contactName: 'Roshith',
    type: 'interactive',
    interactive: { type: 'list_reply', list_reply: { id: 'date_2026-12-06', title: 'Sun, 6 Dec' } }
  });
  await Conversation.handleMessage(SENDER_PHONE_ID, {
    id: 'wamid_stop_b2',
    from: phone2,
    type: 'interactive',
    interactive: { type: 'list_reply', list_reply: { id: 'slot_11:30_AM', title: '11:30 AM' } }
  });
  await Conversation.handleMessage(SENDER_PHONE_ID, {
    id: 'wamid_stop_b3',
    from: phone2,
    type: 'interactive',
    interactive: { type: 'list_reply', list_reply: { id: 'srv_mens_classic', title: "Men's Classic Cut" } }
  });

  last = sent[sent.length - 1];
  assert.equal(last.type, 'buttons');
  assert.ok(last.buttons.some(b => b.id === 'btn_cancel_booking'), 'Confirmation card should include Cancel button');

  await Conversation.handleMessage(SENDER_PHONE_ID, {
    id: 'wamid_stop_b4',
    from: phone2,
    type: 'interactive',
    interactive: { type: 'button_reply', button_reply: { id: 'btn_cancel_booking', title: 'Cancel ❌' } }
  });
  last = sent[sent.length - 1];
  assert.equal(last.type, 'text');
  assert.match(last.text, /stopped and cleared your current booking/i);

  // 3. Typing "stop" while asked for Full Name does NOT save "stop" as customer name
  const phone3 = '919900112207';
  await Conversation.handleMessage(SENDER_PHONE_ID, {
    id: 'wamid_stop_n1',
    from: phone3,
    type: 'text',
    text: { body: 'Hi' }
  });
  await Conversation.handleMessage(SENDER_PHONE_ID, {
    id: 'wamid_stop_n2',
    from: phone3,
    type: 'text',
    text: { body: 'stop' }
  });
  const cust = await bookingStore.getOrCreateCustomer(phone3);
  assert.notEqual(cust.name.toLowerCase(), 'stop');
});

test('IST timezone helpers return Asia/Kolkata calendar dates across UTC midnight boundary', () => {
  const { getIstDateParts, getIstTodayIso, getIstDateIso } = require('../services/timezone');

  // 2026-12-01T18:45:00Z == 2026-12-02T00:15:00+05:30 (IST is already Dec 2, UTC is still Dec 1)
  const utcMs = Date.parse('2026-12-01T18:45:00.000Z');
  assert.equal(getIstTodayIso(utcMs), '2026-12-02');
  assert.equal(getIstDateIso(1, utcMs), '2026-12-03');

  const todayParts = getIstDateParts(0, utcMs);
  assert.equal(todayParts.dayName, 'Wed');
  assert.equal(todayParts.day, 2);
  assert.equal(todayParts.monthName, 'Dec');

  const tomorrowParts = getIstDateParts(1, utcMs);
  assert.equal(tomorrowParts.iso, '2026-12-03');
  assert.equal(tomorrowParts.dayName, 'Thu');
  assert.equal(tomorrowParts.day, 3);
});
