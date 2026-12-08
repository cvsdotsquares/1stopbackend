/**
 * Canonical booking journey / view-history timeline (additive; legacy tables unchanged).
 */
const { getCurrentMysqlDateTime } = require('../../utils/dateFormat');
const { getTypeOfBookLabel } = require('../../utils/typeOfBook');

const JOURNEY_ACTIONS = {
  BOOKING_CREATED: 'Booking Created',
  CONFIRMATION_EMAIL_RESENT: 'Confirmation Email Re-sent',
  REMINDER_EMAIL_SENT: 'Reminder Email Sent',
  BOOKING_PLACED_ON_HOLD: 'Booking Placed On Hold',
  BOOKING_REINSTATED: 'Booking Reinstated',
  BOOKING_MOVED: 'Booking Moved',
  BOOKING_CANCELLED: 'Booking Cancelled',
  RESULT_UPDATED: 'Result Updated',
  BOOKING_NOTE: 'Booking Note',
  PAYMENT_UPDATE: 'Payment Update',
};

const USER_TYPES = new Set(['customer', 'admin', 'instructor', 'system']);

const TBC_DATE = '0000-00-00';
const INVALID_EVENT_DATES = new Set([TBC_DATE, '1111-11-11']);

let journeyTableAvailableCache = null;

function trim(value) {
  return value == null ? '' : String(value).trim();
}

function httpError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function toMysqlDateKey(value) {
  if (!value) return '';
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
  }
  const raw = trim(value);
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10);
  return '';
}

function formatOrdinalDay(day) {
  const n = Number(day);
  if (!Number.isFinite(n)) return String(day);
  const suffix =
    n % 10 === 1 && n !== 11
      ? 'st'
      : n % 10 === 2 && n !== 12
        ? 'nd'
        : n % 10 === 3 && n !== 13
          ? 'rd'
          : 'th';
  return `${n}${suffix}`;
}

function formatCourseDateLine(eventDate, locationName, startTime) {
  const key = toMysqlDateKey(eventDate);
  if (!key || INVALID_EVENT_DATES.has(key)) {
    return locationName ? `@ ${locationName}` : '';
  }
  const d = new Date(`${key}T12:00:00`);
  if (Number.isNaN(d.getTime())) return '';
  const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ];
  const line1 = `${weekdays[d.getDay()]} ${formatOrdinalDay(d.getDate())} ${months[d.getMonth()]} ${d.getFullYear()}`;
  const loc = trim(locationName) || 'Location TBC';
  const time = startTime ? String(startTime).slice(0, 5) : '';
  const line2 = time ? `@ ${loc} (${time})` : `@ ${loc}`;
  return `${line1}<br/> ${line2}`;
}

function toMysqlDateTimeString(value) {
  if (value == null || value === '') return '';
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())} ${pad(value.getHours())}:${pad(value.getMinutes())}:${pad(value.getSeconds())}`;
  }
  const raw = trim(value);
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/.test(raw)) {
    return raw.slice(0, 10) + ' ' + raw.slice(11, 19).replace('T', ' ');
  }
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatHistoryTimestamp(value) {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} @ ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatCurrency(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '£0.00';
  return `£${n.toFixed(2)}`;
}

function escapeHtmlText(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatMultilineNoteHtml(value) {
  const raw = trim(value);
  if (!raw) return '';
  return escapeHtmlText(raw.replace(/\r\n/g, '\n'))
    .split('\n')
    .join('<br/>');
}

/** Notes / charged-refunded fields entered by admins (plain text or textarea newlines). */
function formatJourneyEditableFieldHtml(value) {
  return formatMultilineNoteHtml(value);
}

function looksLikeStoredJourneyHtml(value) {
  return /<\s*\/?[a-z][^>]*>/i.test(trim(value));
}

/** Display/API shape for notes & charged/refunded (upgrade legacy plain newlines). */
function normalizeJourneyEditableFieldForApi(value) {
  const raw = trim(value);
  if (!raw) return '';
  if (looksLikeStoredJourneyHtml(raw)) return raw;
  if (/\r\n|\r|\n/.test(raw)) return formatMultilineNoteHtml(raw);
  return raw;
}

function formatResultUpdateNotes(resultOptionLabel, resultDescription) {
  const parts = [];
  const resultLabel = trim(resultOptionLabel);
  if (resultLabel) {
    parts.push(`Result: ${escapeHtmlText(resultLabel)}`);
  }
  const descHtml = formatMultilineNoteHtml(resultDescription);
  if (descHtml) parts.push(descHtml);
  if (!parts.length) return 'Course result updated';
  return parts.join('<br/>');
}

function paymentTypeSuffix(typeOfBookCode) {
  const label = trim(getTypeOfBookLabel(typeOfBookCode));
  return label ? ` by ${label}` : '';
}

function formatPaymentChargedRefunded(courseCost, paymentReceived, typeOfBookCode) {
  const cost = Number(courseCost);
  const paid = Number(paymentReceived);
  if (!Number.isFinite(cost) || !Number.isFinite(paid)) return '';
  const byType = paymentTypeSuffix(typeOfBookCode);
  const outstanding = Math.max(0, cost - paid);
  if (outstanding <= 0.005) {
    return `${formatCurrency(paid)} - Fully Paid${byType}`;
  }
  return (
    `Paid So Far ${formatCurrency(paid)} / ${formatCurrency(cost)}${byType}` +
    `<br/>${formatCurrency(outstanding)} Balance Outstanding`
  );
}

async function isJourneyTableAvailable(pool) {
  if (journeyTableAvailableCache != null) return journeyTableAvailableCache;
  try {
    const [rows] = await pool.query("SHOW TABLES LIKE 'booking_journey_history'");
    journeyTableAvailableCache = Boolean(rows?.length);
  } catch {
    journeyTableAvailableCache = false;
  }
  return journeyTableAvailableCache;
}

async function loadCourseEventDateHtml(connection, eventId) {
  const id = Number(eventId);
  if (!Number.isFinite(id) || id <= 0) return '';
  const [rows] = await connection.query(
    `SELECT l.location_name,
            DATE_FORMAT(MIN(ced.event_date), '%Y-%m-%d') AS event_date,
            MIN(ced.event_start_time) AS event_start_time
     FROM course_events ce
     LEFT JOIN locations l ON l.id = ce.location_id
     LEFT JOIN course_event_dates ced
       ON ced.course_event_id = ce.id
      AND ced.event_date > '1900-01-01'
      AND ced.event_date NOT IN ('0000-00-00', '1111-11-11')
     WHERE ce.id = ?
     GROUP BY l.location_name`,
    [id]
  );
  const row = rows?.[0];
  if (!row) return '';
  return formatCourseDateLine(
    row.event_date,
    row.location_name,
    row.event_start_time
  );
}

async function loadAdminDisplayName(connection, adminId) {
  const id = Number(adminId);
  if (!Number.isFinite(id) || id <= 0) return 'Admin';
  const [rows] = await connection.query(
    `SELECT CONCAT(admin_fristname, ' ', admin_lastname) AS admin_name
     FROM admin WHERE admin_id = ? LIMIT 1`,
    [id]
  );
  return trim(rows?.[0]?.admin_name) || 'Admin';
}

function mapRowToApi(row) {
  return {
    id: Number(row.id),
    booking_id: Number(row.booking_id),
    created: row.created,
    created_label: formatHistoryTimestamp(row.created),
    user_type: trim(row.user_type) || 'admin',
    user_display_name: trim(row.user_display_name) || 'Admin',
    action: trim(row.action),
    notes: normalizeJourneyEditableFieldForApi(row.notes),
    charged_refunded: normalizeJourneyEditableFieldForApi(row.charged_refunded),
    current_date_html: trim(row.current_date_html),
    new_date_html: trim(row.new_date_html),
    source: trim(row.source) || 'auto',
    editable: true,
  };
}

async function recordBookingJourneyEvent(connection, payload) {
  const bookingId = Number(payload.bookingId);
  if (!Number.isFinite(bookingId) || bookingId <= 0) {
    throw httpError('Invalid booking id for journey history');
  }
  const userType = trim(payload.userType).toLowerCase();
  if (!USER_TYPES.has(userType)) {
    throw httpError('Invalid journey history user type');
  }
  const action = trim(payload.action);
  if (!action) throw httpError('Journey history action is required');

  const now = getCurrentMysqlDateTime();
  const createdAt = toMysqlDateTimeString(payload.createdAt) || now;
  const modifiedAt = toMysqlDateTimeString(payload.modifiedAt) || createdAt;
  let metaJson = null;
  if (payload.meta != null) {
    try {
      metaJson = JSON.stringify(payload.meta);
    } catch {
      metaJson = null;
    }
  }

  const [result] = await connection.query(
    `INSERT INTO booking_journey_history
      (booking_id, user_type, user_display_name, action, notes, charged_refunded,
       current_date_html, new_date_html, meta, source, created, modified)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      bookingId,
      userType,
      trim(payload.userDisplayName) || 'Admin',
      action,
      trim(payload.notes),
      trim(payload.chargedRefunded),
      trim(payload.currentDateHtml),
      trim(payload.newDateHtml),
      metaJson,
      trim(payload.source) || 'auto',
      createdAt,
      modifiedAt,
    ]
  );
  return result.insertId;
}

async function loadJourneyHistory(pool, bookingId) {
  const available = await isJourneyTableAvailable(pool);
  if (!available) return [];
  const [rows] = await pool.query(
    `SELECT * FROM booking_journey_history
     WHERE booking_id = ?
     ORDER BY created DESC, id DESC`,
    [bookingId]
  );
  return (rows || []).map(mapRowToApi);
}

async function reassignJourneyBookingId(connection, oldBookingId, newBookingId) {
  const oldId = Number(oldBookingId);
  const newId = Number(newBookingId);
  if (!Number.isFinite(oldId) || !Number.isFinite(newId) || oldId === newId) return;
  const available = await isJourneyTableAvailable(connection);
  if (!available) return;
  const now = getCurrentMysqlDateTime();
  await connection.query(
    `UPDATE booking_journey_history
     SET booking_id = ?, modified = ?
     WHERE booking_id = ?`,
    [newId, now, oldId]
  );
}

async function updateJourneyEntryEditableFields(
  pool,
  bookingId,
  entryId,
  { notes, charged_refunded: chargedRefunded }
) {
  const available = await isJourneyTableAvailable(pool);
  if (!available) throw httpError('Booking journey history is not available', 503);

  const id = Number(entryId);
  const bid = Number(bookingId);
  if (!Number.isFinite(id) || id <= 0 || !Number.isFinite(bid) || bid <= 0) {
    throw httpError('Invalid journey history entry');
  }

  const now = getCurrentMysqlDateTime();
  const [result] = await pool.query(
    `UPDATE booking_journey_history
     SET notes = ?, charged_refunded = ?, modified = ?
     WHERE id = ? AND booking_id = ?`,
    [
      formatJourneyEditableFieldHtml(notes),
      formatJourneyEditableFieldHtml(chargedRefunded),
      now,
      id,
      bid,
    ]
  );
  if (!result.affectedRows) throw httpError('History entry not found', 404);
  const [rows] = await pool.query(
    `SELECT * FROM booking_journey_history WHERE id = ? LIMIT 1`,
    [id]
  );
  return mapRowToApi(rows?.[0] || {});
}

async function createManualBookingNote(pool, bookingId, adminId, { notes, charged_refunded }) {
  const available = await isJourneyTableAvailable(pool);
  if (!available) throw httpError('Booking journey history is not available', 503);

  const bid = Number(bookingId);
  if (!Number.isFinite(bid) || bid <= 0) throw httpError('Invalid booking id');

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const adminName = await loadAdminDisplayName(connection, adminId);
    const insertId = await recordBookingJourneyEvent(connection, {
      bookingId: bid,
      userType: 'admin',
      userDisplayName: adminName,
      action: JOURNEY_ACTIONS.BOOKING_NOTE,
      notes: formatJourneyEditableFieldHtml(notes),
      chargedRefunded: formatJourneyEditableFieldHtml(charged_refunded),
      source: 'manual',
    });
    await connection.commit();
    const [rows] = await connection.query(
      `SELECT * FROM booking_journey_history WHERE id = ? LIMIT 1`,
      [insertId]
    );
    return mapRowToApi(rows?.[0] || {});
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }
}

function deriveHistoryDisplayStatus(booking) {
  if (Number(booking?.on_hold) === 1) {
    return { key: 'on_hold', label: 'On Hold' };
  }
  const status = Number(booking?.status);
  if (status !== 1) {
    return { key: 'cancelled', label: 'Cancelled' };
  }
  return { key: 'confirmed', label: 'Confirmed' };
}

async function recordHoldJourneyEvent(connection, {
  bookingId,
  adminId,
  notes,
  chargedRefunded,
  eventId,
}) {
  const available = await isJourneyTableAvailable(connection);
  if (!available) return;
  const adminName = await loadAdminDisplayName(connection, adminId);
  const currentDateHtml = await loadCourseEventDateHtml(connection, eventId);
  await recordBookingJourneyEvent(connection, {
    bookingId,
    userType: 'admin',
    userDisplayName: adminName,
    action: JOURNEY_ACTIONS.BOOKING_PLACED_ON_HOLD,
    notes: formatJourneyEditableFieldHtml(notes),
    chargedRefunded: formatJourneyEditableFieldHtml(chargedRefunded),
    currentDateHtml,
    meta: { course_event_id: Number(eventId) },
  });
}

async function recordMoveJourneyEvent(connection, {
  bookingId,
  adminId,
  notes,
  chargedRefunded,
  fromEventId,
  toEventId,
}) {
  const available = await isJourneyTableAvailable(connection);
  if (!available) return;
  const adminName = await loadAdminDisplayName(connection, adminId);
  const fromId = Number(fromEventId);
  const toId = Number(toEventId);
  const currentDateHtml = await loadCourseEventDateHtml(connection, fromId);
  const newDateHtml = await loadCourseEventDateHtml(connection, toId);
  await recordBookingJourneyEvent(connection, {
    bookingId,
    userType: 'admin',
    userDisplayName: adminName,
    action: JOURNEY_ACTIONS.BOOKING_MOVED,
    notes: formatJourneyEditableFieldHtml(notes),
    chargedRefunded: formatJourneyEditableFieldHtml(chargedRefunded),
    currentDateHtml,
    newDateHtml,
    meta: { from_event_id: fromId, to_event_id: toId },
  });
}

async function recordPaymentUpdateJourneyEvent(connection, {
  bookingId,
  adminId,
  courseCost,
  paymentReceived,
  typeOfBook,
}) {
  const available = await isJourneyTableAvailable(connection);
  if (!available) return;
  const adminName = await loadAdminDisplayName(connection, adminId);
  let typeCode = typeOfBook;
  if (typeCode == null || typeCode === '') {
    const [rows] = await connection.query(
      'SELECT type_of_book FROM bookings WHERE id = ? LIMIT 1',
      [Number(bookingId)]
    );
    typeCode = rows?.[0]?.type_of_book;
  }
  await recordBookingJourneyEvent(connection, {
    bookingId,
    userType: 'admin',
    userDisplayName: adminName,
    action: JOURNEY_ACTIONS.PAYMENT_UPDATE,
    chargedRefunded: formatPaymentChargedRefunded(
      courseCost,
      paymentReceived,
      typeCode
    ),
  });
}

async function loadBookingSnapshotForJourney(connection, bookingId) {
  const [rows] = await connection.query(
    `SELECT bookings.id,
            bookings.course_event_id,
            bookings.total_amount,
            bookings.payment_due,
            bookings.admin_payment_received,
            bookings.booking_made_by,
            bookings.booking_made_by_id,
            bookings.type_of_book,
            bookings.created AS booking_created,
            booking_attendees.email
     FROM bookings
     JOIN booking_attendees ON booking_attendees.booking_id = bookings.id
     WHERE bookings.id = ?
     ORDER BY booking_attendees.\`primary\` DESC
     LIMIT 1`,
    [bookingId]
  );
  return rows?.[0] || null;
}

async function recordReminderEmailSentJourneyEvent(connection, {
  bookingId,
  customerEmail,
}) {
  const available = await isJourneyTableAvailable(connection);
  if (!available) return;

  const id = Number(bookingId);
  if (!Number.isFinite(id) || id <= 0) return;

  const email = trim(customerEmail);
  const notes = email
    ? `Booking reminder email sent to ${email}`
    : 'Booking reminder email sent';

  await recordBookingJourneyEvent(connection, {
    bookingId: id,
    userType: 'system',
    userDisplayName: 'System',
    action: JOURNEY_ACTIONS.REMINDER_EMAIL_SENT,
    notes,
    meta: { customer_email: email },
  });
}

async function recordConfirmationEmailResentJourneyEvent(connection, {
  bookingId,
  adminId = 0,
  customerEmail,
  forwardEmail,
}) {
  const available = await isJourneyTableAvailable(connection);
  if (!available) return;

  const adminNumeric = Number(adminId);
  const isAdmin = Number.isFinite(adminNumeric) && adminNumeric > 0;
  const userType = isAdmin ? 'admin' : 'customer';
  const userDisplayName = isAdmin
    ? await loadAdminDisplayName(connection, adminId)
    : 'Customer';

  const cust = trim(customerEmail);
  const fwd = trim(forwardEmail);
  let notes = 'Booking confirmation email was re-sent';
  if (fwd) {
    notes = `Booking confirmation email forwarded to ${fwd}`;
  } else if (cust) {
    notes = `Booking confirmation email was re-sent to ${cust}`;
  }

  await recordBookingJourneyEvent(connection, {
    bookingId,
    userType,
    userDisplayName,
    action: JOURNEY_ACTIONS.CONFIRMATION_EMAIL_RESENT,
    notes,
    meta: {
      customer_email: cust,
      forward_email: fwd,
    },
  });
}

async function recordBookingCreatedJourneyEvent(connection, bookingId) {
  const available = await isJourneyTableAvailable(connection);
  if (!available) return;

  const snapshot = await loadBookingSnapshotForJourney(connection, bookingId);
  if (!snapshot) return;

  const madeBy = trim(snapshot.booking_made_by).toLowerCase();
  const isAdmin = madeBy === 'admin';
  const userType = isAdmin ? 'admin' : 'customer';
  let userDisplayName = 'Customer';
  if (isAdmin) {
    userDisplayName = await loadAdminDisplayName(
      connection,
      snapshot.booking_made_by_id
    );
  }

  const courseCost = Number(snapshot.total_amount) || 0;
  const paymentReceived =
    Number(snapshot.admin_payment_received) ||
    Math.max(0, courseCost - Number(snapshot.payment_due || 0));

  const email = trim(snapshot.email);
  const notes = email ? `Email sent to ${email}` : '';
  const currentDateHtml = await loadCourseEventDateHtml(
    connection,
    snapshot.course_event_id
  );

  const bookingCreatedAt = toMysqlDateTimeString(snapshot.booking_created);

  await recordBookingJourneyEvent(connection, {
    bookingId,
    userType,
    userDisplayName,
    action: JOURNEY_ACTIONS.BOOKING_CREATED,
    notes,
    chargedRefunded: formatPaymentChargedRefunded(
      courseCost,
      paymentReceived,
      snapshot.type_of_book
    ),
    currentDateHtml,
    createdAt: bookingCreatedAt || undefined,
    modifiedAt: bookingCreatedAt || undefined,
    meta: { course_event_id: Number(snapshot.course_event_id) },
  });
}

/**
 * Correct "Booking Created" journey rows backfilled with NOW() instead of bookings.created.
 */
async function alignBookingCreatedJourneyTimestamp(connection, bookingId, bookingCreated) {
  const bookingAt = toMysqlDateTimeString(bookingCreated);
  if (!bookingAt) return false;

  const [rows] = await connection.query(
    `SELECT id, created FROM booking_journey_history
     WHERE booking_id = ? AND action = ?
     ORDER BY id ASC
     LIMIT 1`,
    [Number(bookingId), JOURNEY_ACTIONS.BOOKING_CREATED]
  );
  const row = rows?.[0];
  if (!row) return false;

  const journeyAt = toMysqlDateTimeString(row.created);
  if (!journeyAt) return false;

  const bookingMs = new Date(bookingAt.replace(' ', 'T')).getTime();
  const journeyMs = new Date(journeyAt.replace(' ', 'T')).getTime();
  if (!Number.isFinite(bookingMs) || !Number.isFinite(journeyMs)) return false;

  const driftMs = journeyMs - bookingMs;
  if (driftMs <= 5 * 60 * 1000) return false;

  await connection.query(
    `UPDATE booking_journey_history SET created = ?, modified = ? WHERE id = ?`,
    [bookingAt, bookingAt, row.id]
  );
  return true;
}

async function loadItineraryResultLabel(connection, reportValue) {
  const id = Number(reportValue);
  if (!Number.isFinite(id) || id <= 0) return '';
  const [rows] = await connection.query(
    'SELECT `option` FROM itinary_result_options WHERE id = ? LIMIT 1',
    [id]
  );
  return trim(rows?.[0]?.option);
}

async function recordResultUpdatedJourneyEvent(connection, {
  bookingId,
  userType = 'admin',
  userDisplayName,
  reportDay,
  resultOptionLabel,
  resultDescription = '',
}) {
  const available = await isJourneyTableAvailable(connection);
  if (!available) return;

  const bid = Number(bookingId);
  if (!Number.isFinite(bid) || bid <= 0) return;

  const ut = trim(userType).toLowerCase();
  const safeUserType = USER_TYPES.has(ut) ? ut : 'admin';
  const name = trim(userDisplayName) || (safeUserType === 'instructor' ? 'Instructor' : 'Admin');

  const resultLabel = trim(resultOptionLabel);
  const dayKey = toMysqlDateKey(reportDay);
  const notes = formatResultUpdateNotes(resultLabel, resultDescription);

  await recordBookingJourneyEvent(connection, {
    bookingId: bid,
    userType: safeUserType,
    userDisplayName: name,
    action: JOURNEY_ACTIONS.RESULT_UPDATED,
    notes,
    meta: { report_day: dayKey, result: resultLabel },
  });
}

async function recordReinstateJourneyEvent(connection, {
  bookingId,
  adminId,
  notes,
  chargedRefunded,
  fromEventId,
  toEventId,
}) {
  const available = await isJourneyTableAvailable(connection);
  if (!available) return;
  const adminName = await loadAdminDisplayName(connection, adminId);
  const fromId = Number(fromEventId);
  const toId = Number(toEventId);
  const currentDateHtml = await loadCourseEventDateHtml(connection, fromId);
  const newDateHtml = await loadCourseEventDateHtml(connection, toId);
  await recordBookingJourneyEvent(connection, {
    bookingId,
    userType: 'admin',
    userDisplayName: adminName,
    action: JOURNEY_ACTIONS.BOOKING_REINSTATED,
    notes: formatJourneyEditableFieldHtml(notes),
    chargedRefunded: formatJourneyEditableFieldHtml(chargedRefunded),
    currentDateHtml,
    newDateHtml,
    meta: { from_event_id: fromId, to_event_id: toId },
  });
}

async function recordCancelJourneyEvent(connection, {
  bookingId,
  adminId,
  notes,
  chargedRefunded,
  eventId,
}) {
  const available = await isJourneyTableAvailable(connection);
  if (!available) return;
  const adminName = await loadAdminDisplayName(connection, adminId);
  const eventKey = Number(eventId);
  const currentDateHtml = Number.isFinite(eventKey)
    ? await loadCourseEventDateHtml(connection, eventKey)
    : '';
  await recordBookingJourneyEvent(connection, {
    bookingId,
    userType: 'admin',
    userDisplayName: adminName,
    action: JOURNEY_ACTIONS.BOOKING_CANCELLED,
    notes: formatJourneyEditableFieldHtml(notes),
    chargedRefunded: formatJourneyEditableFieldHtml(chargedRefunded),
    currentDateHtml,
    meta: { course_event_id: eventKey },
  });
}

module.exports = {
  JOURNEY_ACTIONS,
  deriveHistoryDisplayStatus,
  formatCourseDateLine,
  formatHistoryTimestamp,
  formatPaymentChargedRefunded,
  isJourneyTableAvailable,
  loadJourneyHistory,
  loadCourseEventDateHtml,
  recordBookingJourneyEvent,
  recordHoldJourneyEvent,
  recordReinstateJourneyEvent,
  recordCancelJourneyEvent,
  recordMoveJourneyEvent,
  recordPaymentUpdateJourneyEvent,
  recordBookingCreatedJourneyEvent,
  alignBookingCreatedJourneyTimestamp,
  recordConfirmationEmailResentJourneyEvent,
  recordResultUpdatedJourneyEvent,
  loadItineraryResultLabel,
  recordReminderEmailSentJourneyEvent,
  reassignJourneyBookingId,
  updateJourneyEntryEditableFields,
  createManualBookingNote,
  normalizeJourneyEditableFieldForApi,
  formatJourneyEditableFieldHtml,
};