/**
 * F-017 — Edit / view booking (legacy edit_booking.php, view_booking_details.php).
 */
const { isEventFrozen } = require('./courseEventWizardService');
const { sendAdminBookingConfirmationEmail } = require('./adminBookingEmailService');
const {
  canHoldBooking,
  canReinstateBooking,
  getLatestEventDateFromRows,
  isEventDatePassed,
} = require('./adminBookingHoldService');
const { getCurrentMysqlDateTime } = require('../../utils/dateFormat');
const { phpUnserialize } = require('../../utils/phpSerialize');
const { assertAdminCanTakeSpaces } = require('../../utils/courseEventGroup');
const {
  validateDrivingLicenceNumber,
  normalizeDrivingLicence,
} = require('../../utils/drivingLicenceValidation');
const {
  deriveHistoryDisplayStatus,
  loadJourneyHistory,
  isJourneyTableAvailable,
  recordMoveJourneyEvent,
  recordPaymentUpdateJourneyEvent,
  recordBookingCreatedJourneyEvent,
  alignBookingCreatedJourneyTimestamp,
  reassignJourneyBookingId,
  normalizeJourneyEditableFieldForApi,
} = require('./bookingJourneyHistoryService');

const TBC_DATE = '0000-00-00';

const { getTypeOfBookLabel } = require('../../utils/typeOfBook');

function tobLabel(code) {
  return getTypeOfBookLabel(code) || code || '';
}

const VEHICLE_TYPE_LABELS = {
  0: 'Manual',
  1: 'Automatic',
  3: 'I will be using my own vehicle',
};

function trim(value) {
  return value == null ? '' : String(value).trim();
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
  const parsed = new Date(raw);
  if (!Number.isNaN(parsed.getTime())) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}`;
  }
  return '';
}

function titleCase(value) {
  const s = trim(value);
  if (!s) return '';
  return s.replace(/\w\S*/g, (txt) =>
    txt.charAt(0).toUpperCase() + txt.slice(1).toLowerCase()
  );
}

function formatCurrency(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '£0.00';
  return `£${n.toFixed(2)}`;
}

async function loadCourseStartForEvent(pool, courseEventId) {
  const eventId = Number(courseEventId);
  if (!Number.isFinite(eventId) || eventId <= 0) {
    return { course_start_date: '', course_start_label: 'TBC' };
  }
  const [rows] = await pool.query(
    `SELECT MIN(ced.event_date) AS event_date
     FROM course_event_dates ced
     WHERE ced.course_event_id = ?
       AND ced.event_date > '1900-01-01'
       AND ced.event_date NOT IN ('0000-00-00', '1111-11-11')`,
    [eventId]
  );
  const key = toMysqlDateKey(rows?.[0]?.event_date);
  return {
    course_start_date: key || '',
    course_start_label: key ? formatLongDate(key) : 'TBC',
  };
}

function formatLongDate(value) {
  if (!value || value === TBC_DATE || value === 'TBC') return 'TBC';
  const d = new Date(`${String(value).slice(0, 10)}T12:00:00`);
  if (Number.isNaN(d.getTime())) return String(value);
  const weekdays = [
    'Sunday',
    'Monday',
    'Tuesday',
    'Wednesday',
    'Thursday',
    'Friday',
    'Saturday',
  ];
  const months = [
    'January',
    'February',
    'March',
    'April',
    'May',
    'June',
    'July',
    'August',
    'September',
    'October',
    'November',
    'December',
  ];
  const day = d.getDate();
  const suffix =
    day % 10 === 1 && day !== 11
      ? 'st'
      : day % 10 === 2 && day !== 12
        ? 'nd'
        : day % 10 === 3 && day !== 13
          ? 'rd'
          : 'th';
  return `${weekdays[d.getDay()]} ${day}${suffix} ${months[d.getMonth()]} ${d.getFullYear()}`;
}

function formatTimeAmPm(timeRange) {
  if (!timeRange) return '';
  const parts = String(timeRange).split('-');
  const formatOne = (t) => {
    const raw = trim(t);
    if (!raw) return '';
    const num = Number(raw.replace(':', '.'));
    const hourPart = trim(raw).replace(/^0+/, '') || '0';
    if (Number.isNaN(num)) return raw;
    return num > 12 ? `${hourPart}pm` : `${hourPart}am`;
  };
  const one = formatOne(parts[0]);
  const two = parts[1] ? formatOne(parts[1]) : '';
  return two ? `${one} - ${two}` : one;
}

function formatDateTimeLabel(value) {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  const pad = (n) => String(n).padStart(2, '0');
  const weekdays = [
    'Sunday',
    'Monday',
    'Tuesday',
    'Wednesday',
    'Thursday',
    'Friday',
    'Saturday',
  ];
  const months = [
    'January',
    'February',
    'March',
    'April',
    'May',
    'June',
    'July',
    'August',
    'September',
    'October',
    'November',
    'December',
  ];
  return `${weekdays[d.getDay()]} ${months[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatHistoryTimestamp(value) {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} @ ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatDateOfBirthDisplay(value) {
  if (!value || value === '0000-00-00') return '';
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(value.getDate())}/${pad(value.getMonth() + 1)}/${value.getFullYear()}`;
  }
  const raw = trim(String(value));
  if (/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(raw)) return raw;
  const isoMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) return `${isoMatch[3]}/${isoMatch[2]}/${isoMatch[1]}`;
  const parsed = new Date(raw);
  if (!Number.isNaN(parsed.getTime())) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(parsed.getDate())}/${pad(parsed.getMonth() + 1)}/${parsed.getFullYear()}`;
  }
  return raw;
}

function parseDateOfBirth(value) {
  const raw = trim(value);
  if (!raw || raw === '0000-00-00') return '';
  if (raw.includes('/')) {
    const [d, m, y] = raw.split('/');
    if (d && m && y) {
      return `${y.padStart(4, '0')}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
    }
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10);
  const parsed = new Date(raw);
  if (!Number.isNaN(parsed.getTime())) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}`;
  }
  return '';
}

function buildEventDatesMap(dateRows) {
  const dates = {};
  let hasTbc = false;
  for (const row of dateRows || []) {
    const raw = row.event_date;
    if (raw && String(raw).slice(0, 10) !== TBC_DATE) {
      dates[String(raw).slice(0, 10)] =
        `${row.event_start_time || ''} - ${row.event_end_time || ''}`;
    } else {
      hasTbc = true;
    }
  }
  const sorted = Object.fromEntries(
    Object.entries(dates).sort(([a], [b]) => a.localeCompare(b))
  );
  if (hasTbc) sorted.TBC = '';
  return sorted;
}

function formatAddress4(value) {
  const slug = trim(value);
  const map = {
    '1-stop-instruction-ilford': 'Ilford (Fairlop Powerleague)',
    '1-stop-instruction-beckton': 'Beckton (Newham Powerleague)',
    '1-stop-instruction-barnet': 'Barnet',
    '1-stop-instruction-tottenham': 'Tottenham (Frederick Knight Sports Ground)',
  };
  return map[slug] || slug;
}

function buildLocationLines(event) {
  const lines = [];
  if (event.location_name) lines.push(event.location_name);
  if (event.address1) lines.push(event.address1);
  if (event.address2) lines.push(event.address2);
  if (event.address3) lines.push(event.address3);
  const a4 = formatAddress4(event.address4);
  if (a4) lines.push(a4);
  if (event.postcode) lines.push(event.postcode);
  return lines;
}

async function getFranchiseRefConditions(pool, idParam) {
  const [prefixRows] = await pool.query(
    "SELECT inv_prefix FROM franchise WHERE inv_prefix != '' AND inv_prefix != '1SRC'"
  );
  const clauses = [
    'CAST(booking_attendees.booking_id AS CHAR) = ?',
    'CAST(booking_attendees.id AS CHAR) = ?',
    'booking_attendees.booking_ref = ?',
    "booking_attendees.booking_ref = CONCAT('1SRC', ?)",
  ];
  const params = [idParam, idParam, idParam, idParam];
  for (const row of prefixRows || []) {
    const prefix = trim(row.inv_prefix);
    if (prefix) {
      clauses.push('booking_attendees.booking_ref = ?');
      params.push(`${prefix}${idParam}`);
    }
  }
  return { where: `(${clauses.join(' OR ')})`, params };
}

async function resolveBookingAttendee(pool, idParam) {
  const key = trim(idParam);
  if (!key) return null;

  const { where, params } = await getFranchiseRefConditions(pool, key);
  const [rows] = await pool.query(
    `SELECT booking_attendees.*, bookings.course_event_id, bookings.status AS booking_status
     FROM booking_attendees
     LEFT JOIN bookings ON booking_attendees.booking_id = bookings.id
     WHERE ${where}
     ORDER BY booking_attendees.\`primary\` DESC
     LIMIT 1`,
    params
  );
  return rows?.[0] || null;
}

async function findDeletedBookingRedirect(pool, idParam) {
  const key = trim(idParam);
  const [rows] = await pool.query(
    `SELECT booking_id FROM deleted_bookings
     WHERE booking_id = ? OR booking_ref LIKE ?
     ORDER BY id ASC LIMIT 1`,
    [key, `%${key}%`]
  );
  return rows?.[0]?.booking_id || null;
}

function parseDeletedBookingSnapshot(raw) {
  if (raw == null || raw === '') return {};
  if (typeof raw === 'object') return raw;
  try {
    const parsed = phpUnserialize(String(raw));
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {
    // fall through
  }
  try {
    return JSON.parse(String(raw));
  } catch {
    return {};
  }
}

async function loadDeletedBookingArchive(pool, bookingId) {
  const id = Number(bookingId);
  if (!Number.isFinite(id) || id <= 0) return null;
  const [rows] = await pool.query(
    `SELECT id, booking_id, booking_ref, booking_data, created
     FROM deleted_bookings
     WHERE booking_id = ?
     ORDER BY id DESC
     LIMIT 1`,
    [id]
  );
  const row = rows?.[0];
  if (!row) return null;
  const snapshot = parseDeletedBookingSnapshot(row.booking_data) || {};
  return { row, snapshot };
}

async function getDeletedBookingHistory(pool, bookingId) {
  const archive = await loadDeletedBookingArchive(pool, bookingId);
  if (!archive) {
    const err = new Error('Booking not found');
    err.status = 404;
    throw err;
  }

  const { row, snapshot } = archive;
  const booking = snapshot.booking || {};
  const attendee = snapshot.attendee || {};
  const courseInfo = snapshot.course_info || {};

  const resolvedBookingId = Number(row.booking_id) || Number(booking.id) || Number(bookingId);
  const attendeeName =
    `${trim(attendee.first_name)} ${trim(attendee.sur_name)}`.trim() ||
    'Customer';
  const bookingRef =
    trim(attendee.booking_ref) || trim(row.booking_ref) || `1SRC${resolvedBookingId}`;
  const courseAbb = trim(courseInfo.course_abb) || '';
  const courseName = trim(courseInfo.course_name) || courseAbb || 'Course';
  const locationName = trim(courseInfo.location) || trim(courseInfo.location_name) || '';

  const [updateHistory, holdHistory] = await Promise.all([
    loadUpdateHistory(pool, resolvedBookingId),
    loadHoldHistoryRows(pool, resolvedBookingId),
  ]);

  const eventIds = [];
  for (const holdRow of holdHistory) {
    if (holdRow.from_course_event_id) eventIds.push(holdRow.from_course_event_id);
    if (holdRow.to_course_event_id) eventIds.push(holdRow.to_course_event_id);
  }
  const eventLabels = await loadEventHistoryLabels(pool, eventIds);
  const history = mergeBookingHistoryTimeline(
    updateHistory,
    holdHistory,
    eventLabels
  );

  const journeyHistoryEnabled = await isJourneyTableAvailable(pool);
  let journey = [];
  if (journeyHistoryEnabled) {
    journey = await loadJourneyHistory(pool, resolvedBookingId);
  }
  if (!journey.length && history.length) {
    journey = legacyHistoryToJourneyEntries(history);
  }

  const courseEventId =
    Number(booking.course_event_id) || Number(snapshot?.course_event_id) || 0;
  const courseStart = await loadCourseStartForEvent(pool, courseEventId);

  return {
    booking_id: resolvedBookingId,
    booking_ref: bookingRef,
    attendee_name: attendeeName,
    course_name: courseName,
    course_abb: courseAbb,
    course_start_date: courseStart.course_start_date,
    course_start_label: courseStart.course_start_label,
    location_name: locationName,
    on_hold: false,
    is_deleted: true,
    display_status: 'cancelled',
    display_status_label: 'Cancelled',
    journey,
    journey_history_enabled: journeyHistoryEnabled,
    use_journey_timeline: journey.length > 0,
    has_legacy_history: history.length > 0,
    history,
  };
}

async function loadBookingCore(pool, bookingId) {
  const [rows] = await pool.query(
    `SELECT bookings.*,
            bookings.created AS booking_created,
            booking_attendees.id AS attendee_id,
            booking_attendees.booking_ref,
            booking_attendees.first_name,
            booking_attendees.sur_name,
            booking_attendees.contact1,
            booking_attendees.contact2,
            booking_attendees.contact3,
            booking_attendees.date_of_birth,
            booking_attendees.email,
            booking_attendees.vehicle_type,
            booking_attendees.license_type,
            booking_attendees.license_number,
            booking_attendees.theory_number,
            booking_attendees.admin_notes,
            booking_attendees.notes,
            booking_attendees.contact_card_id,
            courses.course_name,
            courses.course_abb,
            courses.cancel_price,
            courses.deposit_days,
            courses.cancel_days,
            courses.dsa_fees,
            locations.location_name,
            locations.address1,
            locations.address2,
            locations.address3,
            locations.address4,
            locations.postcode,
            locations.loc_abb,
            franchise.franchise_name,
            franchise.vat AS franchise_vat,
            course_events.is_deposit,
            course_events.school_one_off_price,
            course_events.school_deposit_price,
            course_events.school_total_price,
            course_events.own_one_off_price,
            course_events.own_deposit_price,
            course_events.own_total_price,
            course_events.vehicle_type_manual,
            course_events.vehicle_type_automatic,
            course_events.vehicle_type_own,
            course_events.manual_lock_done,
            course_events.automatic_lock_done
     FROM bookings
     JOIN course_events ON course_events.id = bookings.course_event_id
     JOIN courses ON courses.id = bookings.course_id
     JOIN locations ON locations.id = course_events.location_id
     JOIN franchise ON franchise.id = course_events.franchise_id
     JOIN booking_attendees ON booking_attendees.booking_id = bookings.id
     WHERE bookings.id = ?
     ORDER BY booking_attendees.\`primary\` DESC
     LIMIT 1`,
    [bookingId]
  );
  return rows?.[0] || null;
}

async function getLicenceTypes(pool) {
  const [rows] = await pool.query(
    'SELECT id, licence_type FROM driving_licence_types WHERE status = 1 ORDER BY id ASC'
  );
  return (rows || []).map((row) => ({
    value: Number(row.id),
    label: row.licence_type,
  }));
}

function getVehicleTypeOptions(event, currentVehicleType, vtypeTrue = true) {
  const options = [];
  const manualAvail =
    Number(event.vehicle_type_manual || 0) -
    Number(event.manual_lock_done || 0);
  const autoAvail =
    Number(event.vehicle_type_automatic || 0) -
    Number(event.automatic_lock_done || 0);
  const current = Number(currentVehicleType);

  if (
    (Number(event.vehicle_type_automatic) > 0 && autoAvail > 0) ||
    (current === 1 && vtypeTrue)
  ) {
    options.push({ value: 1, label: VEHICLE_TYPE_LABELS[1] });
  }
  if (
    (Number(event.vehicle_type_manual) > 0 && manualAvail > 0) ||
    (current === 0 && vtypeTrue)
  ) {
    options.push({ value: 0, label: VEHICLE_TYPE_LABELS[0] });
  }
  if (Number(event.vehicle_type_own) === 1) {
    options.push({ value: 3, label: VEHICLE_TYPE_LABELS[3] });
  }
  return options;
}

async function getMoveToEvents(pool, courseId, currentEventId) {
  const [rows] = await pool.query(
    `SELECT * FROM (
       SELECT locations.location_name,
              course_event_dates.course_event_id,
              MIN(course_event_dates.event_date) AS event_date,
              course_event_dates.event_start_time,
              course_event_dates.event_end_time,
              course_events.booking_limit,
              course_events.bookings_done,
              course_events.current_locks
       FROM course_event_dates
       JOIN course_events ON course_events.id = course_event_dates.course_event_id
       JOIN courses ON courses.id = course_events.course_id
       JOIN locations ON locations.id = course_events.location_id
       WHERE course_events.status = '1'
         AND courses.status IN ('1', '2')
         AND course_event_dates.event_date != '0000-00-00'
         AND course_events.booking_limit > (course_events.bookings_done + course_events.current_locks)
         AND courses.id = ?
       GROUP BY course_event_id
       HAVING MIN(course_event_dates.event_date) >= CURDATE()
       ORDER BY course_event_dates.course_event_id, course_event_dates.event_date
     ) sq
     GROUP BY sq.course_event_id
     ORDER BY sq.event_date ASC, sq.location_name ASC, sq.event_start_time ASC`,
    [courseId]
  );

  const today = getCurrentMysqlDateTime().slice(0, 10);
  const frozenIds = new Set();
  const candidateIds = (rows || [])
    .map((row) => Number(row.course_event_id))
    .filter((id) => Number.isFinite(id) && id > 0);

  if (candidateIds.length) {
    const chunkSize = 500;
    for (let i = 0; i < candidateIds.length; i += chunkSize) {
      const chunk = candidateIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(',');
      const [frozenRows] = await pool.query(
        `SELECT course_event_id FROM freeze WHERE course_event_id IN (${placeholders})`,
        chunk
      );
      for (const frozenRow of frozenRows || []) {
        frozenIds.add(Number(frozenRow.course_event_id));
      }
    }
  }

  const options = [];
  for (const row of rows || []) {
    const eventId = Number(row.course_event_id);
    if (eventId === Number(currentEventId)) continue;
    const eventDate = toMysqlDateKey(row.event_date);
    if (!eventDate || eventDate < today) continue;
    if (frozenIds.has(eventId)) continue;
    const limit = Number(row.booking_limit) || 0;
    const done = Number(row.bookings_done) || 0;
    const locks = Number(row.current_locks) || 0;
    if (limit <= done + locks) continue;

    const start = row.event_start_time
      ? String(row.event_start_time).slice(0, 5)
      : '';
    const end = row.event_end_time
      ? String(row.event_end_time).slice(0, 5)
      : '';
    options.push({
      course_event_id: eventId,
      event_date: eventDate,
      event_date_label: formatLongDate(eventDate),
      location_name: row.location_name || '',
      timings: `${start} - ${end}`.trim(),
      label: `${formatLongDate(eventDate)} — ${row.location_name || ''} — ${start} - ${end}`.trim(),
    });
  }
  options.sort((a, b) => a.event_date.localeCompare(b.event_date));
  return options;
}

async function loadUpdateHistory(pool, bookingId) {
  const [rows] = await pool.query(
    `SELECT booking_update_history.*,
            CONCAT(admin.admin_fristname, ' ', admin.admin_lastname) AS admin_name
     FROM booking_update_history
     LEFT JOIN admin ON admin.admin_id = booking_update_history.updated_by_admin_id
     WHERE booking_update_history.booking_id = ?
     ORDER BY booking_update_history.created DESC`,
    [bookingId]
  );
  return (rows || []).map((row) => ({
    id: row.id,
    type: row.type,
    status: row.status,
    admin_name: trim(row.admin_name) || 'Admin',
    created: row.created,
    created_label: formatHistoryTimestamp(row.created),
  }));
}

function holdActionLabel(action) {
  const key = trim(action).toLowerCase();
  if (key === 'reinstated' || key === 'reinstate') return 'Reinstated';
  if (key === 'held' || key === 'hold') return 'Placed on hold';
  return titleCase(key.replace(/_/g, ' ')) || 'Updated';
}

function historyTypeLabel(type) {
  const key = trim(type).toLowerCase();
  if (!key) return 'Updated';
  if (key === 'held') return 'Placed on hold';
  if (key === 'reinstated' || key === 'reinstate') return 'Reinstated';
  return titleCase(key.replace(/_/g, ' '));
}

function historyTimestamp(value) {
  if (!value) return 0;
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? 0 : ms;
}

function findMatchingHoldEntry(updateRow, holdHistory, usedHoldIds) {
  const updateType = trim(updateRow.type).toLowerCase();
  if (updateType !== 'held' && updateType !== 'reinstated' && updateType !== 'reinstate') {
    return null;
  }
  const updateMs = historyTimestamp(updateRow.created);
  let best = null;
  let bestDelta = Infinity;
  for (const holdRow of holdHistory) {
    if (usedHoldIds.has(holdRow.id)) continue;
    const holdAction = trim(holdRow.action).toLowerCase();
    const typeMatches =
      (updateType === 'held' && (holdAction === 'held' || holdAction === 'hold')) ||
      ((updateType === 'reinstated' || updateType === 'reinstate') &&
        (holdAction === 'reinstated' || holdAction === 'reinstate'));
    if (!typeMatches) continue;
    const delta = Math.abs(historyTimestamp(holdRow.created) - updateMs);
    if (delta <= 120000 && delta < bestDelta) {
      best = holdRow;
      bestDelta = delta;
    }
  }
  return best;
}

async function loadHoldHistoryRows(pool, bookingId) {
  const [rows] = await pool.query(
    `SELECT booking_hold_history.*,
            CONCAT(admin.admin_fristname, ' ', admin.admin_lastname) AS admin_name
     FROM booking_hold_history
     LEFT JOIN admin ON admin.admin_id = booking_hold_history.updated_by_admin_id
     WHERE booking_hold_history.booking_id = ?
     ORDER BY booking_hold_history.created DESC`,
    [bookingId]
  );
  return rows || [];
}

async function loadEventHistoryLabels(pool, eventIds) {
  const ids = [...new Set(eventIds.filter((id) => Number(id) > 0))];
  const map = new Map();
  if (!ids.length) return map;

  const placeholders = ids.map(() => '?').join(',');
  const [rows] = await pool.query(
    `SELECT ce.id AS course_event_id,
            l.location_name,
            DATE_FORMAT(MIN(ced.event_date), '%Y-%m-%d') AS event_date,
            MIN(ced.event_start_time) AS event_start_time
     FROM course_events ce
     LEFT JOIN locations l ON l.id = ce.location_id
     LEFT JOIN course_event_dates ced
       ON ced.course_event_id = ce.id
      AND ced.event_date > '1900-01-01'
      AND ced.event_date NOT IN ('0000-00-00', '1111-11-11')
     WHERE ce.id IN (${placeholders})
     GROUP BY ce.id, l.location_name`,
    ids
  );

  for (const row of rows || []) {
    const eventDate = toMysqlDateKey(row.event_date);
    const dateLabel = eventDate ? formatLongDate(eventDate) : 'TBC';
    const time = row.event_start_time
      ? String(row.event_start_time).slice(0, 5)
      : '';
    const location = trim(row.location_name) || 'Location TBC';
    map.set(
      Number(row.course_event_id),
      time ? `${dateLabel} — ${location} (${time})` : `${dateLabel} — ${location}`
    );
  }
  return map;
}

function eventLabelFromMap(map, eventId) {
  const id = Number(eventId);
  if (!Number.isFinite(id) || id <= 0) return '';
  return map.get(id) || `Event #${id}`;
}

function legacyActionLabel(action, type) {
  const key = trim(type || action).toLowerCase();
  if (key === 'moved' || key === 'move') return 'Booking Moved';
  if (key === 'deleted') return 'Booking Cancelled';
  if (key === 'held' || key === 'hold') return 'Booking Placed On Hold';
  if (key === 'reinstated' || key === 'reinstate') return 'Booking Reinstated';
  if (key === 'price_updated') return 'Payment Update';
  return trim(action) || 'Updated';
}

function escapeHtmlText(value) {
  return trim(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function legacyHistoryToJourneyEntries(legacyRows) {
  return (legacyRows || []).map((row) => {
    const fromLabel = trim(row.from_event_label);
    const toLabel = trim(row.to_event_label);
    return {
      id: -Math.abs(Number(String(row.id).replace(/\D/g, '')) || 0) - 1,
      booking_id: 0,
      created: row.created,
      created_label: row.created_label,
      user_type: 'admin',
      user_display_name: trim(row.admin_name) || 'Admin',
      action: legacyActionLabel(row.action, row.type),
      notes: normalizeJourneyEditableFieldForApi(
        trim(row.notes) || trim(row.status)
      ),
      charged_refunded: '',
      current_date_html: fromLabel ? escapeHtmlText(fromLabel) : '',
      new_date_html: toLabel ? escapeHtmlText(toLabel) : '',
      source: 'legacy',
      editable: false,
    };
  });
}

function mergeBookingHistoryTimeline(updateHistory, holdHistory, eventLabels) {
  const usedHoldIds = new Set();
  const merged = [];

  for (const updateRow of updateHistory) {
    const holdMatch = findMatchingHoldEntry(updateRow, holdHistory, usedHoldIds);
    if (holdMatch) {
      usedHoldIds.add(holdMatch.id);
      const fromId = holdMatch.from_course_event_id;
      const toId = holdMatch.to_course_event_id;
      merged.push({
        id: `hold-${holdMatch.id}`,
        created: holdMatch.created,
        created_label: formatHistoryTimestamp(holdMatch.created),
        action: holdActionLabel(holdMatch.action),
        status: trim(updateRow.status) || holdActionLabel(holdMatch.action),
        type: trim(updateRow.type) || trim(holdMatch.action),
        from_event_label: eventLabelFromMap(eventLabels, fromId),
        to_event_label: eventLabelFromMap(eventLabels, toId),
        notes: trim(holdMatch.notes),
        admin_name: trim(holdMatch.admin_name) || updateRow.admin_name || 'Admin',
      });
      continue;
    }

    const updateType = trim(updateRow.type).toLowerCase();
    if (
      updateType === 'held' ||
      updateType === 'reinstated' ||
      updateType === 'reinstate'
    ) {
      continue;
    }

    merged.push({
      id: `update-${updateRow.id}`,
      created: updateRow.created,
      created_label: updateRow.created_label,
      action: historyTypeLabel(updateRow.type),
      status: trim(updateRow.status),
      type: trim(updateRow.type),
      from_event_label: '',
      to_event_label: '',
      notes: '',
      admin_name: updateRow.admin_name || 'Admin',
    });
  }

  for (const holdRow of holdHistory) {
    if (usedHoldIds.has(holdRow.id)) continue;
    merged.push({
      id: `hold-${holdRow.id}`,
      created: holdRow.created,
      created_label: formatHistoryTimestamp(holdRow.created),
      action: holdActionLabel(holdRow.action),
      status: holdActionLabel(holdRow.action),
      type: trim(holdRow.action),
      from_event_label: eventLabelFromMap(
        eventLabels,
        holdRow.from_course_event_id
      ),
      to_event_label: eventLabelFromMap(eventLabels, holdRow.to_course_event_id),
      notes: trim(holdRow.notes),
      admin_name: trim(holdRow.admin_name) || 'Admin',
    });
  }

  merged.sort(
    (a, b) => historyTimestamp(b.created) - historyTimestamp(a.created)
  );
  return merged;
}

async function getBookingHistory(pool, idParam) {
  const attendee = await resolveBookingAttendee(pool, idParam);
  if (!attendee) {
    const deletedId = await findDeletedBookingRedirect(pool, idParam);
    if (deletedId) {
      return getDeletedBookingHistory(pool, deletedId);
    }
    const err = new Error('Booking not found');
    err.status = 404;
    throw err;
  }

  const booking = await loadBookingCore(pool, attendee.booking_id);
  if (!booking) {
    const err = new Error('Booking not found');
    err.status = 404;
    throw err;
  }

  const bookingId = Number(booking.id);
  const [updateHistory, holdHistory] = await Promise.all([
    loadUpdateHistory(pool, bookingId),
    loadHoldHistoryRows(pool, bookingId),
  ]);

  const eventIds = [];
  for (const row of holdHistory) {
    if (row.from_course_event_id) eventIds.push(row.from_course_event_id);
    if (row.to_course_event_id) eventIds.push(row.to_course_event_id);
  }
  const eventLabels = await loadEventHistoryLabels(pool, eventIds);
  const history = mergeBookingHistoryTimeline(
    updateHistory,
    holdHistory,
    eventLabels
  );

  const attendeeName =
    `${trim(booking.first_name)} ${trim(booking.sur_name)}`.trim() ||
    'Customer';

  const displayStatus = deriveHistoryDisplayStatus(booking);
  const journeyHistoryEnabled = await isJourneyTableAvailable(pool);
  let journey = [];
  if (journeyHistoryEnabled) {
    journey = await loadJourneyHistory(pool, bookingId);
    try {
      const aligned = await alignBookingCreatedJourneyTimestamp(
        pool,
        bookingId,
        booking.booking_created
      );
      if (aligned) {
        journey = await loadJourneyHistory(pool, bookingId);
      }
    } catch (alignErr) {
      console.error('[ADMIN][BOOKINGS][HISTORY-ALIGN-CREATED]', alignErr.message);
    }
    if (
      !journey.length &&
      Number(booking.status) === 1 &&
      Number(booking.on_hold) !== 1
    ) {
      try {
        await recordBookingCreatedJourneyEvent(pool, bookingId);
        journey = await loadJourneyHistory(pool, bookingId);
      } catch (err) {
        console.error('[ADMIN][BOOKINGS][HISTORY-BACKFILL-CREATED]', err.message);
      }
    }
  }
  if (!journey.length && history.length) {
    journey = legacyHistoryToJourneyEntries(history);
  }

  const courseStart = await loadCourseStartForEvent(pool, booking.course_event_id);

  return {
    booking_id: bookingId,
    booking_ref: booking.booking_ref || '',
    attendee_name: attendeeName,
    course_name: booking.course_name || '',
    course_abb: booking.course_abb || '',
    course_start_date: courseStart.course_start_date,
    course_start_label: courseStart.course_start_label,
    location_name: booking.location_name || '',
    on_hold: Number(booking.on_hold) === 1,
    display_status: displayStatus.key,
    display_status_label: displayStatus.label,
    journey,
    journey_history_enabled: journeyHistoryEnabled,
    use_journey_timeline: journey.length > 0,
    has_legacy_history: history.length > 0,
    history,
  };
}

async function loadStudentResult(pool, bookingId) {
  const [rows] = await pool.query(
    `SELECT student_daily_report.*,
            itinary_result_options.option AS result_option
     FROM student_daily_report
     JOIN itinary_result_options ON itinary_result_options.id = student_daily_report.report
     WHERE student_daily_report.booking_id = ?
     LIMIT 1`,
    [bookingId]
  );
  const row = rows?.[0];
  if (!row) {
    return { result: 'Not yet submitted', result_description: '', updated_by: null };
  }

  let updatedBy = null;
  if (Number(row.updated_by) === 0) {
    const [adminRows] = await pool.query(
      `SELECT CONCAT(admin_fristname, ' ', admin_lastname) AS admin_name
       FROM admin WHERE admin_id = ? LIMIT 1`,
      [row.updated_by_id]
    );
    updatedBy = adminRows?.[0]?.admin_name || 'Admin';
  } else {
    const [insRows] = await pool.query(
      `SELECT CONCAT(fname, ' ', lname) AS ins_name FROM itineraries WHERE id = ? LIMIT 1`,
      [row.updated_by]
    );
    updatedBy = insRows?.[0]?.ins_name || 'Instructor';
  }

  return {
    result: row.result_option || '',
    result_description: row.result_description || '',
    updated_by: updatedBy,
  };
}

async function loadPromo(pool, booking) {
  if (Number(booking.is_promo_applied) !== 1 || Number(booking.promo_code_id) <= 0) {
    return null;
  }
  const [rows] = await pool.query(
    'SELECT promo_code, promo_description FROM promos WHERE id = ? LIMIT 1',
    [booking.promo_code_id]
  );
  const promo = rows?.[0];
  if (!promo) return null;
  return {
    promo_code: promo.promo_code,
    promo_description: promo.promo_description,
  };
}

async function resolveBookingMadeBy(pool, booking) {
  if (booking.type_of_book === 'r') return 'Customer on RideTo Site';
  if (booking.type_of_book === 'o') return 'Customer Online';
  if (Number(booking.booking_made_by_id) > 0) {
    const [rows] = await pool.query(
      `SELECT CONCAT(admin_fristname, ' ', admin_lastname) AS admin_name
       FROM admin WHERE admin_id = ? LIMIT 1`,
      [booking.booking_made_by_id]
    );
    return rows?.[0]?.admin_name || 'Admin';
  }
  return 'Admin';
}

function canEditBooking(booking) {
  return Number(booking.status) === 1 && Number(booking.refundable) === 0;
}

function resolveCustomerName(booking) {
  if (!Number(booking.user_id)) {
    return 'Admin';
  }
  const name = `${trim(booking.first_name)} ${trim(booking.sur_name)}`.trim();
  return name || 'Customer';
}

function buildBookingPayload(booking, dates, extras = {}) {
  const paymentReceived =
    Number(booking.total_amount || 0) - Number(booking.payment_due || 0);
  const dateEntries = Object.entries(dates).map(([dateKey, timeRange], index) => ({
    day_number: index + 1,
    date_key: dateKey,
    date_label: dateKey === 'TBC' ? 'TBC' : formatLongDate(dateKey),
    time_label: formatTimeAmPm(timeRange),
    is_tbc: dateKey === 'TBC',
  }));
  const firstDateKey = Object.keys(dates).find((k) => k !== 'TBC') || null;

  return {
    booking_id: Number(booking.id),
    attendee_id: Number(booking.attendee_id),
    booking_ref: booking.booking_ref || '',
    event_id: Number(booking.course_event_id),
    course_id: Number(booking.course_id),
    status: Number(booking.status),
    refundable: Number(booking.refundable),
    can_edit: canEditBooking(booking),
    on_hold: Boolean(extras.on_hold),
    can_hold: Boolean(extras.can_hold),
    can_reinstate: Boolean(extras.can_reinstate),
    type_of_book: booking.type_of_book,
    type_of_book_label: tobLabel(booking.type_of_book),
    customer_name: resolveCustomerName(booking),
    booking_made_by_label: extras.booking_made_by_label || '',
    booking_created: booking.booking_created,
    booking_created_label: formatDateTimeLabel(booking.booking_created),
    course_cost: Number(booking.total_amount) || 0,
    payment_received: paymentReceived,
    payment_due: Number(booking.payment_due) || 0,
    total_fees: Number(booking.total_fees) || 0,
    promo: extras.promo || null,
    update_history: extras.update_history || [],
    student_result: extras.student_result || null,
    event: {
      course_name: booking.course_name || '',
      franchise_name: booking.franchise_name || '',
      location_lines: buildLocationLines(booking),
      date_entries: dateEntries,
      is_multi_day: dateEntries.filter((d) => !d.is_tbc).length > 1,
      first_date_key: firstDateKey,
      school_one_off_price: Number(booking.school_one_off_price) || 0,
      school_deposit_price: Number(booking.school_deposit_price) || 0,
      school_total_price: Number(booking.school_total_price) || 0,
      own_one_off_price: Number(booking.own_one_off_price) || 0,
      own_deposit_price: Number(booking.own_deposit_price) || 0,
      own_total_price: Number(booking.own_total_price) || 0,
    },
    attendee: {
      first_name: booking.first_name || '',
      sur_name: booking.sur_name || '',
      contact1: booking.contact1 || '',
      contact2: booking.contact2 || '',
      date_of_birth: formatDateOfBirthDisplay(booking.date_of_birth),
      email: booking.email || '',
      vehicle_type: booking.vehicle_type,
      vehicle_type_label:
        VEHICLE_TYPE_LABELS[booking.vehicle_type] ||
        VEHICLE_TYPE_LABELS[String(booking.vehicle_type)] ||
        '',
      license_type: booking.license_type,
      license_number: booking.license_number || '',
      theory_number: booking.theory_number || '',
      admin_notes: booking.admin_notes || '',
      notes: booking.notes || '',
    },
    booking_summary: [
      booking.course_abb,
      booking.loc_abb,
      firstDateKey
        ? new Date(`${firstDateKey}T12:00:00`).toLocaleDateString('en-GB')
        : '',
      formatCurrency(paymentReceived),
      tobLabel(booking.type_of_book),
    ]
      .filter(Boolean)
      .join(' '),
  };
}

async function getBookingView(pool, idParam) {
  const attendee = await resolveBookingAttendee(pool, idParam);
  if (!attendee) {
    const deletedId = await findDeletedBookingRedirect(pool, idParam);
    if (deletedId) {
      const err = new Error('Booking was deleted');
      err.status = 404;
      err.code = 'DELETED_BOOKING';
      err.deleted_booking_id = deletedId;
      throw err;
    }
    const err = new Error('Booking/Gift Voucher not found to view');
    err.status = 404;
    throw err;
  }

  const booking = await loadBookingCore(pool, attendee.booking_id);
  if (!booking) {
    const err = new Error('Invalid Booking, Try again');
    err.status = 404;
    throw err;
  }

  const [dateRows] = await pool.query(
    `SELECT event_date, event_start_time, event_end_time
     FROM course_event_dates WHERE course_event_id = ? ORDER BY event_date ASC`,
    [booking.course_event_id]
  );
  const dates = buildEventDatesMap(dateRows);
  const latestEventDate = getLatestEventDateFromRows(dateRows);
  const eventDatePassed = isEventDatePassed(latestEventDate);
  const onHold = Number(booking.on_hold) === 1;

  const [updateHistory, studentResult, promo, bookingMadeBy] = await Promise.all([
    loadUpdateHistory(pool, booking.id),
    loadStudentResult(pool, booking.id),
    loadPromo(pool, booking),
    resolveBookingMadeBy(pool, booking),
  ]);

  return buildBookingPayload(booking, dates, {
    update_history: updateHistory,
    student_result: studentResult,
    promo,
    booking_made_by_label: bookingMadeBy,
    on_hold: onHold,
    can_hold: canHoldBooking(booking, { eventDatePassed }),
    can_reinstate: canReinstateBooking(booking),
  });
}

async function getEditBookingForm(pool, idParam, { newEventId } = {}) {
  const view = await getBookingView(pool, idParam);
  if (!view.can_edit) {
    const err = new Error('This booking cannot be edited');
    err.status = 400;
    throw err;
  }

  const booking = await loadBookingCore(pool, view.booking_id);
  const targetEventId = newEventId
    ? Number(newEventId)
    : Number(booking.course_event_id);

  const [eventRows] = await pool.query(
    `SELECT course_events.*, courses.course_name, courses.cancel_price,
            locations.location_name
     FROM course_events
     JOIN courses ON courses.id = course_events.course_id
     LEFT JOIN locations ON locations.id = course_events.location_id
     WHERE course_events.id = ? LIMIT 1`,
    [targetEventId]
  );
  const targetEvent = eventRows?.[0];
  if (!targetEvent) {
    const err = new Error('Invalid course event');
    err.status = 404;
    throw err;
  }

  const currentVehicleType = Number(booking.vehicle_type);
  const nvTypes = getVehicleTypeOptions(targetEvent, currentVehicleType, true);
  const vtypeTrue = nvTypes.some((o) => o.value === currentVehicleType);

  const [dateRows] = await pool.query(
    `SELECT event_date, event_start_time, event_end_time
     FROM course_event_dates WHERE course_event_id = ? ORDER BY event_date ASC`,
    [targetEventId]
  );
  const dates = buildEventDatesMap(dateRows);
  const dateEntries = Object.entries(dates).map(([dateKey, timeRange], index) => ({
    day_number: index + 1,
    date_key: dateKey,
    date_label: dateKey === 'TBC' ? 'TBC' : formatLongDate(dateKey),
    time_label: formatTimeAmPm(timeRange),
    is_tbc: dateKey === 'TBC',
  }));

  const manualAvail =
    Number(targetEvent.vehicle_type_manual || 0) -
    Number(targetEvent.manual_lock_done || 0);
  const autoAvail =
    Number(targetEvent.vehicle_type_automatic || 0) -
    Number(targetEvent.automatic_lock_done || 0);

  const moveToEvents = await getMoveToEvents(
    pool,
    booking.course_id,
    booking.course_event_id
  );
  const licenceTypes = await getLicenceTypes(pool);
  const licenseBlacklisted = Boolean(
    await checkBlacklisted(pool, booking.license_number)
  );

  return {
    ...view,
    edit: {
      new_event_id: newEventId ? Number(newEventId) : null,
      target_event_id: targetEventId,
      move_to_events: moveToEvents,
      vehicle_type_options: getVehicleTypeOptions(
        targetEvent,
        currentVehicleType,
        vtypeTrue
      ),
      manual_available: manualAvail,
      automatic_available: autoAvail,
      licence_types: licenceTypes,
      cancel_price: Number(targetEvent.cancel_price || booking.cancel_price) || 0,
      booking_spaces: Number(booking.spaces) || 1,
      target_event: {
        course_name: targetEvent.course_name || view.event.course_name,
        location_name: targetEvent.location_name || '',
        location_id: Number(targetEvent.location_id) || 0,
        date_entries: dateEntries,
        is_multi_day: dateEntries.filter((d) => !d.is_tbc).length > 1,
      },
      vehicle_type_warning: !vtypeTrue && newEventId,
      license_blacklisted: licenseBlacklisted,
    },
  };
}

async function checkBlacklisted(pool, licenseNumber) {
  const license = normalizeDrivingLicence(licenseNumber);
  if (!license) return null;
  const [rows] = await pool.query(
    `SELECT * FROM booking_attendees_dropdown
     WHERE id != '' AND is_blacklisted = 1 AND license_number = ?
     LIMIT 1`,
    [license]
  );
  return rows?.[0] || null;
}

async function chkUserByEmail(pool, email) {
  const [rows] = await pool.query(
    'SELECT id FROM users WHERE email = ? LIMIT 1',
    [trim(email)]
  );
  return rows?.[0]?.id || 0;
}

async function insertNewUser(pool, attendee) {
  const [result] = await pool.query(
    `INSERT INTO users (first_name, sur_name, email, contact1, contact2, date_of_birth, created, modified)
     VALUES (?, ?, ?, ?, ?, ?, NOW(), NOW())`,
    [
      titleCase(attendee.first_name),
      titleCase(attendee.sur_name),
      trim(attendee.email),
      trim(attendee.contact1).replace(/\s/g, ''),
      trim(attendee.contact2).replace(/\s/g, ''),
      parseDateOfBirth(attendee.date_of_birth) || null,
    ]
  );
  return result.insertId;
}

async function syncContactCard(pool, attendeeId, body) {
  const [attendeeRows] = await pool.query(
    'SELECT contact_card_id FROM booking_attendees WHERE id = ? LIMIT 1',
    [attendeeId]
  );
  const contactCardId = attendeeRows?.[0]?.contact_card_id;
  if (!contactCardId) return;

  const dob = parseDateOfBirth(body.date_of_birth) || null;
  await pool.query(
    `UPDATE booking_attendees_dropdown
     SET contact1 = ?, contact2 = ?, date_of_birth = ?, email = ?,
         license_number = ?, theory_number = ?, first_name = ?, sur_name = ?
     WHERE id = ?`,
    [
      trim(body.contact1).replace(/\s/g, ''),
      trim(body.contact2).replace(/\s/g, ''),
      dob,
      trim(body.email),
      trim(body.license_number).toUpperCase(),
      trim(body.theory_number),
      titleCase(body.first_name),
      titleCase(body.sur_name),
      contactCardId,
    ]
  );
}

async function lessEditedBooking(pool, eventId, spaces = 1) {
  const [parentRows] = await pool.query(
    'SELECT parent FROM course_events WHERE id = ? LIMIT 1',
    [eventId]
  );
  const parent = parentRows?.[0]?.parent;
  if (parent == null) return;
  await pool.query(
    'UPDATE course_events SET bookings_done = bookings_done - ? WHERE parent = ?',
    [spaces, parent]
  );
}

async function addEditBookingsDone(pool, eventId, spaces = 1) {
  const [parentRows] = await pool.query(
    'SELECT parent FROM course_events WHERE id = ? LIMIT 1',
    [eventId]
  );
  const parent = parentRows?.[0]?.parent;
  if (parent == null) return;
  await pool.query(
    'UPDATE course_events SET bookings_done = bookings_done + ? WHERE parent = ?',
    [spaces, parent]
  );
}

async function saveMoveBooking(pool, book, curEventId) {
  const [insertResult] = await pool.query(
    `INSERT INTO bookings
      (course_id, course_event_id, user_id, booking_made_by_id, booking_made_by,
       type_of_book, spaces, payment_due, total_fees, vatrate, vat, total_amount,
       status, lockid, created, modified, admin_payment_received,
       edited_booking_id, edit_payment_type)
     VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, NOW(), ?, ?, 'none')`,
    [
      book.course_id,
      book.course_event_id,
      book.booking_made_by_id,
      book.booking_made_by,
      book.type_of_book,
      Number(book.spaces) || 1,
      book.payment_due,
      book.total_fees,
      book.vatrate || 0,
      book.vat || 0,
      book.total_amount,
      book.created,
      book.admin_payment_received,
      book.edited_booking_id,
    ]
  );
  const newId = insertResult.insertId;
  const moveSpaces = Number(book.spaces) || 1;
  await addEditBookingsDone(pool, book.course_event_id, moveSpaces);
  await lessEditedBooking(pool, curEventId, moveSpaces);
  await pool.query('UPDATE bookings SET status = 5 WHERE id = ?', [
    book.edited_booking_id,
  ]);
  await pool.query('UPDATE booking_payments SET booking_id = ? WHERE booking_id = ?', [
    newId,
    book.edited_booking_id,
  ]);
  return newId;
}

async function saveEditBooking(pool, bookingId, book) {
  await pool.query(
    `UPDATE bookings
     SET payment_due = ?, total_fees = ?, vatrate = ?, vat = ?, total_amount = ?,
         status = ?, modified = NOW(), admin_payment_received = ?, edit_payment_type = ?
     WHERE id = ?`,
    [
      book.payment_due,
      book.total_fees,
      book.vatrate || 0,
      book.vat || 0,
      book.total_amount,
      book.status,
      book.admin_payment_received,
      book.edit_payment_type || 'admin_adj',
      bookingId,
    ]
  );
}

async function updateBooking(pool, idParam, body, adminId, session) {
  const view = await getBookingView(pool, idParam);
  if (!view.can_edit) {
    const err = new Error('This booking cannot be edited');
    err.status = 400;
    throw err;
  }

  const booking = await loadBookingCore(pool, view.booking_id);
  const attendeeId = Number(body.edit_attendee_id || body.attendee_id || booking.attendee_id);
  const currentVehicleType = Number(booking.vehicle_type);
  const newVehicleType = Number(body.vehicle_type);
  const newEventId = body.new_event_id ? Number(body.new_event_id) : 0;

  const licenceCheck = validateDrivingLicenceNumber(body.license_number, {
    required: false,
  });
  if (!licenceCheck.valid) {
    const err = new Error(licenceCheck.message || 'Driving licence number is not valid');
    err.status = 400;
    throw err;
  }

  const resendModeEarly = Number(body.resend_confirmation) || 0;
  const forwardEmailEarly = trim(body.resend_confirmation_email);
  const resendConfirmationRequested =
    body.resend_confirmation_requested === true ||
    body.resend_confirmation_requested === 'true' ||
    body.resend_confirmation_requested === 1 ||
    body.resend_confirmation_requested === '1';
  const wantsResendConfirmation =
    resendModeEarly > 0 ||
    Boolean(forwardEmailEarly) ||
    resendConfirmationRequested;
  const blacklistResendConfirmed =
    body.blacklist_resend_confirmed === true ||
    body.blacklist_resend_confirmed === 'true' ||
    body.blacklist_resend_confirmed === 1 ||
    body.blacklist_resend_confirmed === '1';

  const blackData = await checkBlacklisted(pool, body.license_number);
  if (blackData && !blacklistResendConfirmed) {
    if (session) {
      session.blacklisted = { status: 1, data: { 0: blackData } };
    }
    const err = new Error(
      wantsResendConfirmation
        ? 'This driving licence is blocked. Confirm to proceed if you still want to resend the booking confirmation.'
        : 'There has been a problem with your booking. Please contact our office for more information.'
    );
    err.status = 400;
    err.code = 'BLACKLISTED';
    throw err;
  }

  const [targetEventRows] = await pool.query(
    'SELECT * FROM course_events WHERE id = ? LIMIT 1',
    [newEventId || booking.course_event_id]
  );
  const targetEvent = targetEventRows?.[0];
  if (!targetEvent) {
    const err = new Error('Invalid course event');
    err.status = 404;
    throw err;
  }

  const manualAvail =
    Number(targetEvent.vehicle_type_manual || 0) -
    Number(targetEvent.manual_lock_done || 0);
  const autoAvail =
    Number(targetEvent.vehicle_type_automatic || 0) -
    Number(targetEvent.automatic_lock_done || 0);

  if (newVehicleType === 0 && manualAvail < 1 && newVehicleType !== currentVehicleType) {
    const err = new Error(
      'Number of desired(Manual) vehicles are not available. Please try another option'
    );
    err.status = 400;
    throw err;
  }
  if (newVehicleType === 1 && autoAvail < 1 && newVehicleType !== currentVehicleType) {
    const err = new Error(
      'Number of desired(Automatic) vehicles are not available. Please try another option'
    );
    err.status = 400;
    throw err;
  }

  const courseCost = Number(body.course_cost ?? booking.total_amount) || 0;
  const paymentReceived =
    Number(body.payment_received ?? view.payment_received) || 0;
  const amountOutstanding = Math.max(0, courseCost - paymentReceived);

  const isFrozen = await isEventFrozen(pool, booking.course_event_id);
  const vehicleChanged = newVehicleType !== currentVehicleType;
  const isMove =
    newEventId > 0 && newEventId !== Number(booking.course_event_id);

  if (isMove) {
    const spacesNeeded = Number(booking.spaces) || 1;
    await assertAdminCanTakeSpaces(pool, newEventId, spacesNeeded, {
      creditSpaces: spacesNeeded,
      creditSpacesFromEventId: booking.course_event_id,
    });
  }

  if (currentVehicleType !== 3 && (vehicleChanged || isMove)) {
    let decField =
      currentVehicleType === 0
        ? 'manual_lock_done = manual_lock_done - 1'
        : 'automatic_lock_done = automatic_lock_done - 1';
    if (isFrozen) {
      decField += ', bookings_done = bookings_done - 1';
      const [parentRows] = await pool.query(
        'SELECT parent FROM course_events WHERE id = ? LIMIT 1',
        [booking.course_event_id]
      );
      const parent = parentRows?.[0]?.parent;
      if (parent != null) {
        await pool.query(`UPDATE freeze SET ${decField} WHERE parent = ?`, [
          parent,
        ]);
      }
    }
    const [parentRows] = await pool.query(
      'SELECT parent FROM course_events WHERE id = ? LIMIT 1',
      [booking.course_event_id]
    );
    const parent = parentRows?.[0]?.parent;
    if (parent != null) {
      await pool.query(`UPDATE course_events SET ${decField} WHERE parent = ?`, [
        parent,
      ]);
    }
  }

  if (newVehicleType !== 3 && (vehicleChanged || isMove)) {
    const incField =
      newVehicleType === 0
        ? 'manual_lock_done = manual_lock_done + 1'
        : 'automatic_lock_done = automatic_lock_done + 1';
    const incEventId = isMove ? newEventId : booking.course_event_id;
    const [parentRows] = await pool.query(
      'SELECT parent FROM course_events WHERE id = ? LIMIT 1',
      [incEventId]
    );
    const parent = parentRows?.[0]?.parent;
    if (parent != null) {
      await pool.query(`UPDATE course_events SET ${incField} WHERE parent = ?`, [
        parent,
      ]);
    }
  }

  const dob = parseDateOfBirth(body.date_of_birth) || null;
  await pool.query(
    `UPDATE booking_attendees
     SET first_name = ?, sur_name = ?, contact1 = ?, contact2 = ?, date_of_birth = ?,
         email = ?, vehicle_type = ?, license_type = ?, license_number = ?,
         theory_number = ?, admin_notes = ?, notes = ?
     WHERE id = ?`,
    [
      titleCase(body.first_name),
      titleCase(body.sur_name),
      trim(body.contact1).replace(/\s/g, ''),
      trim(body.contact2).replace(/\s/g, ''),
      dob,
      trim(body.email),
      newVehicleType,
      body.license_type,
      trim(body.license_number).toUpperCase(),
      trim(body.theory_number),
      body.admin_notes ?? booking.admin_notes,
      body.notes ?? booking.notes,
      attendeeId,
    ]
  );

  if (Number(body.sync_contact_card ?? 1) === 1) {
    await syncContactCard(pool, attendeeId, body);
  }

  if (trim(body.email)) {
    let userId = await chkUserByEmail(pool, body.email);
    if (!userId) {
      userId = await insertNewUser(pool, body);
    }
    await pool.query('UPDATE bookings SET user_id = ? WHERE id = ?', [
      userId,
      booking.id,
    ]);
  }

  let resultBookingId = booking.id;

  if (newEventId && newEventId !== Number(booking.course_event_id)) {
    const oldPaid = Number(booking.total_amount) - Number(booking.payment_due);
    if (
      courseCost !== Number(booking.total_amount) ||
      paymentReceived !== oldPaid
    ) {
      await pool.query(
        `INSERT INTO booking_update_history
          (booking_id, updated_by_admin_id, type, status, created, modified)
         VALUES (?, ?, 'price_updated', 'Price updated', NOW(), NOW())`,
        [booking.id, adminId]
      );
    }

    const movedBook = {
      course_id: booking.course_id,
      course_event_id: newEventId,
      spaces: Number(booking.spaces) || 1,
      booking_made_by_id: booking.booking_made_by_id,
      booking_made_by: booking.booking_made_by,
      type_of_book: booking.type_of_book,
      payment_due: amountOutstanding,
      total_fees: courseCost,
      vatrate: 0,
      vat: 0,
      total_amount: courseCost,
      created: booking.booking_created,
      admin_payment_received: paymentReceived,
      edited_booking_id: booking.id,
    };
    resultBookingId = await saveMoveBooking(
      pool,
      movedBook,
      booking.course_event_id
    );

    await pool.query(
      'UPDATE booking_attendees SET admin_notes = ?, notes = ?, booking_id = ? WHERE id = ?',
      [body.admin_notes ?? '', body.notes ?? '', resultBookingId, attendeeId]
    );

    await pool.query(
      'UPDATE booking_update_history SET booking_id = ?, modified = NOW() WHERE booking_id = ?',
      [resultBookingId, booking.id]
    );
    await reassignJourneyBookingId(pool, booking.id, resultBookingId);
    await pool.query(
      `INSERT INTO booking_update_history
        (booking_id, updated_by_admin_id, type, status, created, modified)
       VALUES (?, ?, 'moved', ?, NOW(), NOW())`,
      [
        resultBookingId,
        adminId,
        `Booking moved from ${view.event.first_date_key || 'previous date'} to new event ${newEventId}`,
      ]
    );
    await recordMoveJourneyEvent(pool, {
      bookingId: resultBookingId,
      adminId,
      notes: body.history_notes ?? body.journey_notes,
      chargedRefunded: body.history_charged_refunded ?? body.charged_refunded,
      fromEventId: booking.course_event_id,
      toEventId: newEventId,
    });
  } else {
    const oldPaid = Number(booking.total_amount) - Number(booking.payment_due);
  const paymentChanged =
      courseCost !== Number(booking.total_amount) || paymentReceived !== oldPaid;
    if (paymentChanged) {
      await pool.query(
        `INSERT INTO booking_update_history
          (booking_id, updated_by_admin_id, type, status, created, modified)
         VALUES (?, ?, 'price_updated', 'Price updated', NOW(), NOW())`,
        [booking.id, adminId]
      );
      await recordPaymentUpdateJourneyEvent(pool, {
        bookingId: booking.id,
        adminId,
        courseCost,
        paymentReceived,
        typeOfBook: booking.type_of_book,
      });
    }
    await saveEditBooking(pool, booking.id, {
      payment_due: amountOutstanding,
      total_fees: courseCost,
      vatrate: 0,
      vat: 0,
      total_amount: courseCost,
      status: 1,
      admin_payment_received: paymentReceived,
      edit_payment_type: 'admin_adj',
    });
  }

  const resendMode = Number(body.resend_confirmation) || 0;
  const forwardEmail = trim(body.resend_confirmation_email);
  if (resendMode > 0 || forwardEmail) {
    await sendAdminBookingConfirmationEmail(pool, resultBookingId, {
      resendMode,
      overrideEmail: forwardEmail,
      adminId,
    });
  }

  return {
    booking_id: resultBookingId,
    redirect_url: `/admin/bookings/${resultBookingId}`,
    message: newEventId
      ? 'Booking moved successfully'
      : 'User details updated successfully',
  };
}

module.exports = {
  getBookingView,
  getBookingHistory,
  getEditBookingForm,
  updateBooking,
  resolveBookingAttendee,
};
