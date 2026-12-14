const { getCurrentMysqlDateTime } = require('../../utils/dateFormat');
const {
  getVehicleHeaderStatus,
  getCbtCertificatesAvailability,
} = require('../../admin/services/headerService');
const { sendAdminBookingFeedbackEmail } = require('../../admin/services/adminBookingEmailService');
const {
  recordResultUpdatedJourneyEvent,
  loadItineraryResultLabel,
} = require('../../admin/services/bookingJourneyHistoryService');
const { validateDrivingLicenceNumber } = require('../../utils/drivingLicenceValidation');
const { validateUkDateOfBirth } = require('../../utils/ukDateValidation');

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

function normalizeDayParam(dayParam) {
  const key = toMysqlDateKey(dayParam);
  if (!key || key === '0000-00-00') {
    return getCurrentMysqlDateTime().slice(0, 10);
  }
  return key;
}

function shiftDay(day, deltaDays) {
  const d = new Date(`${day}T12:00:00`);
  d.setDate(d.getDate() + deltaDays);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function resultsDateWindow(dayParam) {
  const today = getCurrentMysqlDateTime().slice(0, 10);
  const minDay = shiftDay(today, -7);
  const requested = normalizeDayParam(dayParam);
  const allowed = requested >= minDay && requested <= today;
  return {
    day: allowed ? requested : today,
    today,
    min_day: minDay,
    max_day: today,
    clamped: !allowed,
  };
}

function certificateNameKey(name, licence) {
  return `${trim(name).toLowerCase()}|${trim(licence).toUpperCase()}`;
}

function pickIssuedCertificate(rows) {
  if (!rows || !rows.length) return null;
  const live = rows.find((row) => trim(row.certificate_voided) !== 'yes');
  const row = live || rows[0];
  const voided = trim(row.certificate_voided) === 'yes';
  return {
    certificate_state: voided ? 'voided' : 'issued',
    certificate_id: Number(row.id),
    certificate_book_id: Number(row.dl_return_id),
    certificate_no: String(row.certificate_no || ''),
  };
}

async function attachIssuedCertificates(pool, day, locations) {
  const [rows] = await pool.query(
    `SELECT id, dl_return_id, certificate_no, attendee_id, attendee_name, attendee_licence, certificate_voided
     FROM dl_return_certificates
     WHERE completion_date = ?
       AND TRIM(IFNULL(attendee_name, '')) <> ''`,
    [day]
  );
  const byAttendee = new Map();
  const byName = new Map();
  for (const row of rows || []) {
    const attendeeId = Number(row.attendee_id) || 0;
    if (attendeeId > 0) {
      const list = byAttendee.get(attendeeId) || [];
      list.push(row);
      byAttendee.set(attendeeId, list);
    }
    const key = certificateNameKey(row.attendee_name, row.attendee_licence);
    if (!key.endsWith('|')) {
      const list = byName.get(key) || [];
      list.push(row);
      byName.set(key, list);
    }
  }
  const empty = {
    certificate_state: 'none',
    certificate_id: 0,
    certificate_book_id: 0,
    certificate_no: '',
  };
  for (const loc of locations) {
    for (const evt of loc.events) {
      for (const booking of evt.bookings) {
        const direct = pickIssuedCertificate(byAttendee.get(booking.attendee_id));
        const fallback = pickIssuedCertificate(
          byName.get(
            certificateNameKey(
              `${booking.first_name} ${booking.sur_name}`,
              booking.license_number
            )
          )
        );
        Object.assign(booking, direct || fallback || empty);
      }
    }
  }
  return locations;
}

function formatDayHeading(day) {
  const d = new Date(`${day}T12:00:00`);
  if (Number.isNaN(d.getTime())) return day;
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
  const dayNum = d.getDate();
  const suffix =
    dayNum % 10 === 1 && dayNum !== 11
      ? 'st'
      : dayNum % 10 === 2 && dayNum !== 12
        ? 'nd'
        : dayNum % 10 === 3 && dayNum !== 13
          ? 'rd'
          : 'th';
  // e.g. "Tuesday 8th December 2026" (dddd Do MMMM YYYY)
  return `${weekdays[d.getDay()]} ${dayNum}${suffix} ${months[d.getMonth()]} ${d.getFullYear()}`;
}

function formatTimeLabel(value) {
  if (!value) return '';
  const raw = String(value).slice(0, 5);
  const [h, m] = raw.split(':');
  const hour = Number(h);
  if (!Number.isFinite(hour)) return raw;
  const suffix = hour >= 12 ? 'pm' : 'am';
  const hour12 = hour % 12 || 12;
  return `${hour12}:${m || '00'}${suffix}`;
}

function formatUkDateFromKey(dayKey) {
  if (!dayKey || dayKey.startsWith('0000')) return '';
  const [y, m, d] = dayKey.split('-');
  if (!y || !m || !d) return dayKey;
  return `${d}/${m}/${y}`;
}

function computeAgeOnDate(dateOfBirth, asOfDay) {
  const dobKey = toMysqlDateKey(dateOfBirth);
  if (!dobKey || dobKey.startsWith('0000')) return null;
  const [dy, dm, dd] = dobKey.split('-').map(Number);
  const [ay, am, ad] = asOfDay.split('-').map(Number);
  if (![dy, dm, dd, ay, am, ad].every(Number.isFinite)) return null;
  let age = ay - dy;
  if (am < dm || (am === dm && ad < dd)) age -= 1;
  return age;
}

function resultFeedKey(bookingId, day) {
  const d = new Date(`${day}T12:00:00`);
  const dayPart = String(d.getDate()).padStart(2, '0');
  return `${bookingId}${dayPart}`;
}

function decodeResultDescription(value) {
  if (!value) return '';
  return String(value)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function encodeResultDescription(value) {
  const raw = trim(value);
  if (!raw) return '';
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;')
    .replace(/\r?\n/g, '<br />');
}

async function getDayNote(pool, day) {
  const [rows] = await pool.query(
    'SELECT day_note FROM itinary_note WHERE note_date = ? LIMIT 1',
    [day]
  );
  return rows?.[0]?.day_note || '';
}

async function getResultOptions(pool) {
  const [rows] = await pool.query(
    `SELECT id, \`option\`, weight
     FROM itinary_result_options
     ORDER BY FIELD(\`option\`, 'Passed') DESC, weight ASC`
  );
  return (rows || []).map((row) => ({
    id: Number(row.id),
    option: row.option,
    weight: Number(row.weight) || 0,
  }));
}

async function getEventItineraryMeta(pool, eventId, day) {
  const [eventRows] = await pool.query(
    'SELECT event_type FROM course_events WHERE id = ? LIMIT 1',
    [eventId]
  );
  const eventType = eventRows?.[0]?.event_type || 'single';
  const [dateRows] = await pool.query(
    `SELECT event_date, event_start_time, event_end_time,
            (event_date IS NULL OR YEAR(event_date) < 1900) AS is_tbc
     FROM course_event_dates
     WHERE course_event_id = ?
     ORDER BY is_tbc ASC, event_date ASC`,
    [eventId]
  );

  let dayNumber = null;
  let eventStartTime = '';
  let eventEndTime = '';
  let lastDate = '';
  // Confirmed dates first (in date order), then any TBC days.
  const schedule = (dateRows || []).map((row, index) => {
    const isTbc = Number(row.is_tbc) === 1;
    const dateKey = isTbc ? '' : toMysqlDateKey(row.event_date);
    const start = row.event_start_time || '';
    const end = row.event_end_time || '';
    if (!isTbc && dateKey === day) {
      dayNumber = index + 1;
      eventStartTime = start;
      eventEndTime = end;
    }
    if (!isTbc) lastDate = dateKey || lastDate;
    return {
      day_number: index + 1,
      event_date: isTbc ? 'TBC' : dateKey,
      event_date_label: isTbc ? 'TBC' : formatUkDateFromKey(dateKey),
      event_start_time: start,
      event_end_time: end,
      event_start_label: formatTimeLabel(start),
      event_end_label: formatTimeLabel(end),
      is_today: !isTbc && dateKey === day,
      is_tbc: isTbc,
    };
  });

  return {
    event_type: eventType,
    day_number: dayNumber,
    event_start_time: eventStartTime,
    event_end_time: eventEndTime,
    event_start_label: formatTimeLabel(eventStartTime),
    event_end_label: formatTimeLabel(eventEndTime),
    last_event_date: lastDate,
    schedule,
  };
}

async function checkLicenceHasMultipleBookings(pool, licenceNumber, bookingId) {
  if (!licenceNumber || !bookingId) return false;
  const [rows] = await pool.query(
    `SELECT COUNT(*) AS cnt
     FROM booking_attendees
     LEFT JOIN bookings ON booking_attendees.booking_id = bookings.id
     WHERE license_number = ? AND booking_id <> ? AND bookings.status IN (1, 2)`,
    [licenceNumber.trim(), bookingId]
  );
  return Number(rows?.[0]?.cnt || 0) > 0;
}

async function loadReportsForDay(pool, day, eventType, bookingIds) {
  const reportsByKey = new Map();
  if (!bookingIds.length) return reportsByKey;

  if (eventType === 'multi') {
    const placeholders = bookingIds.map(() => '?').join(',');
    const [rows] = await pool.query(
      `SELECT booking_id, report, result_description, updated_by, updated_by_name, updated_by_id
       FROM student_daily_report
       WHERE booking_id IN (${placeholders})
       GROUP BY booking_id`,
      bookingIds
    );
    for (const row of rows || []) {
      reportsByKey.set(resultFeedKey(row.booking_id, day), row);
    }
    return reportsByKey;
  }

  const [rows] = await pool.query(
    `SELECT date_bid, report, result_description, updated_by, updated_by_name, updated_by_id
     FROM student_daily_report
     WHERE report_day = ?`,
    [day]
  );
  for (const row of rows || []) {
    reportsByKey.set(String(row.date_bid), row);
  }
  return reportsByKey;
}

async function resolveUpdatedByLabel(pool, row) {
  if (!row) return '';
  if (Number(row.updated_by) === 0) {
    if (row.updated_by_name) return row.updated_by_name;
    if (row.updated_by_id) {
      const [adminRows] = await pool.query(
        `SELECT CONCAT(admin_fristname, ' ', admin_lastname) AS admin_name
         FROM admin WHERE admin_id = ? LIMIT 1`,
        [row.updated_by_id]
      );
      return adminRows?.[0]?.admin_name || 'Admin';
    }
    return 'Admin';
  }
  if (row.updated_by_id) {
    const [insRows] = await pool.query(
      `SELECT CONCAT(fname, ' ', lname) AS ins_name FROM itineraries WHERE id = ? LIMIT 1`,
      [row.updated_by_id]
    );
    return insRows?.[0]?.ins_name || 'Instructor';
  }
  return 'Instructor';
}

async function getBookingEventDates(connection, bookingId) {
  const [rows] = await connection.query(
    `SELECT course_event_dates.event_date
     FROM course_event_dates
     LEFT JOIN course_events ON course_events.id = course_event_dates.course_event_id
     LEFT JOIN bookings ON bookings.course_event_id = course_events.id
     WHERE bookings.id = ?`,
    [bookingId]
  );
  return (rows || [])
    .map((row) => toMysqlDateKey(row.event_date))
    .filter(Boolean);
}

/**
 * Legacy parity: public_html/instructor/index.php
 * Fetches the daily itinerary for the instructor portal.
 */
async function getInstructorDailyItinerary(pool, dayParam, instructorId) {
  const day = normalizeDayParam(dayParam);

  const [locations, dayNote, bookingRows, certAvailability] = await Promise.all([
    pool.query(
      "SELECT id, location_name, loc_abb FROM locations WHERE status = '1' ORDER BY location_name ASC"
    ).then(([rows]) => rows || []),
    getDayNote(pool, day),
    pool.query(
      `SELECT bookings.id, bookings.course_event_id, bookings.course_id, bookings.status,
              course_events.location_id, course_events.event_type,
              booking_attendees.first_name, booking_attendees.sur_name,
              booking_attendees.contact1, booking_attendees.contact2, booking_attendees.contact3,
              booking_attendees.admin_notes, booking_attendees.notes, booking_attendees.email,
              booking_attendees.id AS attendee_row_id,
              booking_attendees.vehicle_type, booking_attendees.license_number,
              booking_attendees.date_of_birth,
              courses.course_name, courses.is_cbt, courses.send_feedback_mail,
              course_events.course_id AS course_event_course_id,
              course_event_dates.event_start_time
       FROM bookings
       LEFT JOIN booking_attendees ON booking_attendees.booking_id = bookings.id
       LEFT JOIN course_events ON course_events.id = bookings.course_event_id
       INNER JOIN course_event_dates ON course_event_dates.course_event_id = bookings.course_event_id
         AND course_event_dates.event_date = ?
       LEFT JOIN courses ON courses.id = bookings.course_id
       WHERE bookings.status = 1
         AND IFNULL(bookings.on_hold, 0) = 0
         AND bookings.course_event_id NOT IN (SELECT course_event_id FROM freeze)
       ORDER BY course_event_dates.event_start_time ASC, booking_attendees.first_name ASC`,
      [day]
    ).then(([rows]) => rows || []),
    getCbtCertificatesAvailability(pool, { unlockedOnly: true }),
  ]);

  const certBySiteKey = new Map();
  for (const row of certAvailability || []) {
    certBySiteKey.set(trim(row.location_name).toLowerCase(), row);
  }

  const grouped = new Map();
  for (const row of bookingRows) {
    const locationId = Number(row.location_id);
    const eventId = Number(row.course_event_id);
    const courseId = Number(row.course_id);
    if (!grouped.has(locationId)) grouped.set(locationId, new Map());
    const byEvent = grouped.get(locationId);
    if (!byEvent.has(eventId)) byEvent.set(eventId, new Map());
    const byCourse = byEvent.get(eventId);
    if (!byCourse.has(courseId)) byCourse.set(courseId, []);
    byCourse.get(courseId).push(row);
  }

  const locationPayload = [];
  for (const loc of locations) {
    const locationId = Number(loc.id);
    const eventMap = grouped.get(locationId);
    if (!eventMap || eventMap.size === 0) continue;

    const vehicleStatus = await getVehicleHeaderStatus(pool, locationId);
    const events = [];

    for (const [eventId, courseMap] of eventMap.entries()) {
      const eventMeta = await getEventItineraryMeta(pool, eventId, day);
      for (const [courseId, bookings] of courseMap.entries()) {
        if (!bookings.length) continue;
        const first = bookings[0];

        const bookingPayload = [];
        for (const b of bookings) {
          const hasMultiple = await checkLicenceHasMultipleBookings(
            pool,
            b.license_number,
            b.id
          );

          const hasNoContacts =
            !trim(b.contact1) && !trim(b.contact2) && !trim(b.contact3);
          const contactMissing =
            hasNoContacts || !trim(b.email) || !trim(b.license_number);

          bookingPayload.push({
            id: Number(b.id),
            first_name: b.first_name || '',
            sur_name: b.sur_name || '',
            contact1: b.contact1 || '',
            contact2: b.contact2 || '',
            contact3: b.contact3 || '',
            email: b.email || '',
            vehicle_type: b.vehicle_type,
            vehicle_type_label:
              VEHICLE_TYPE_LABELS[b.vehicle_type] ||
              VEHICLE_TYPE_LABELS[String(b.vehicle_type)] ||
              'Manual',
            license_number: b.license_number || '',
            age: computeAgeOnDate(b.date_of_birth, day),
            notes: b.notes || '',
            has_multiple_booking: hasMultiple,
            contact_missing: contactMissing,
            attendee_id: Number(b.attendee_row_id) || 0,
            certificate_state: 'none',
            certificate_id: 0,
            certificate_book_id: 0,
            certificate_no: '',
          });
        }

        events.push({
          course_event_id: eventId,
          course_id: courseId,
          course_name: first.course_name || 'Course',
          is_cbt: Number(first.is_cbt) === 1,
          event_type: eventMeta.event_type,
          day_number: eventMeta.day_number,
          event_start_time: eventMeta.event_start_time,
          event_end_time: eventMeta.event_end_time,
          event_start_label: eventMeta.event_start_label,
          event_end_label: eventMeta.event_end_label,
          event_schedule:
            eventMeta.event_type === 'multi' ? eventMeta.schedule || [] : [],
          bookings: bookingPayload,
        });
      }
    }

    const hasCbtDl196 = events.some((evt) => evt.is_cbt);
    const certRow =
      certBySiteKey.get(trim(loc.loc_abb).toLowerCase()) ||
      certBySiteKey.get(trim(loc.location_name).toLowerCase());

    locationPayload.push({
      location_id: locationId,
      location_name: loc.location_name,
      location_abbreviation: loc.loc_abb || '',
      vehicle_status: vehicleStatus,
      events,
      show_cbt_certificates: hasCbtDl196,
      available_certificates: certRow ? Number(certRow.available_certificates) || 0 : 0,
      // No row means no empty certificates at the site: 0 is below the threshold, so red.
      certificates_low_stock: certRow ? Boolean(certRow.location_list_red) : true,
    });
  }

  await attachIssuedCertificates(pool, day, locationPayload);

  return {
    day,
    day_formatted: formatDayHeading(day),
    prev_day: shiftDay(day, -1),
    next_day: shiftDay(day, 1),
    day_note: dayNote,
    locations: locationPayload,
  };
}

/**
 * Legacy parity: public_html/instructor/result_updates.php
 * Fetches the daily student results form data.
 */
async function bookingEventDays(pool, bookingId) {
  const id = Number(bookingId);
  if (!Number.isFinite(id) || id <= 0) return [];
  const [rows] = await pool.query(
    `SELECT DATE_FORMAT(ced.event_date, '%Y-%m-%d') AS event_day
     FROM bookings b
     JOIN course_event_dates ced ON ced.course_event_id = b.course_event_id
     WHERE b.id = ?
       AND b.status = 1
       AND IFNULL(b.on_hold, 0) = 0
     ORDER BY ced.event_date ASC`,
    [id]
  );
  return rows.map((row) => row.event_day).filter(Boolean);
}

async function getInstructorResultsPage(pool, dayParam, bookingId) {
  const windowed = resultsDateWindow(dayParam);
  const requested = normalizeDayParam(dayParam);
  const eventDays = await bookingEventDays(pool, bookingId);
  let day = windowed.day;
  let clamped = windowed.clamped;
  if (eventDays.length) {
    if (eventDays.includes(requested)) {
      day = requested;
    } else {
      const inWindow = eventDays.filter(
        (eventDay) => eventDay >= windowed.min_day && eventDay <= windowed.max_day
      );
      day = inWindow[inWindow.length - 1] || eventDays[eventDays.length - 1];
    }
    clamped = false;
  }
  const today = windowed.today;

  const [locations, resultOptions, bookingRows] = await Promise.all([
    pool.query(
      "SELECT id, location_name, loc_abb FROM locations WHERE status = '1' ORDER BY location_name ASC"
    ).then(([rows]) => rows || []),
    getResultOptions(pool),
    pool.query(
      `SELECT bookings.id, bookings.course_event_id, bookings.course_id, bookings.status,
              course_events.location_id, course_events.event_type,
              booking_attendees.first_name, booking_attendees.sur_name,
              booking_attendees.license_number,
              courses.course_name, courses.send_feedback_mail,
              course_events.course_id AS course_event_course_id,
              course_event_dates.event_start_time
       FROM bookings
       LEFT JOIN booking_attendees ON booking_attendees.booking_id = bookings.id
       LEFT JOIN course_events ON course_events.id = bookings.course_event_id
       INNER JOIN course_event_dates ON course_event_dates.course_event_id = bookings.course_event_id
         AND course_event_dates.event_date = ?
       LEFT JOIN courses ON courses.id = bookings.course_id
       WHERE bookings.status = 1
         AND IFNULL(bookings.on_hold, 0) = 0
         AND bookings.course_event_id NOT IN (SELECT course_event_id FROM freeze)
         ${eventDays.length ? "AND bookings.id = ?" : ""}
       ORDER BY course_event_dates.event_start_time ASC, booking_attendees.first_name ASC`,
      eventDays.length ? [day, Number(bookingId)] : [day]
    ).then(([rows]) => rows || []),
  ]);

  const grouped = new Map();
  for (const row of bookingRows) {
    const locationId = Number(row.location_id);
    const eventId = Number(row.course_event_id);
    const courseId = Number(row.course_id);
    if (!grouped.has(locationId)) grouped.set(locationId, new Map());
    const byEvent = grouped.get(locationId);
    if (!byEvent.has(eventId)) byEvent.set(eventId, new Map());
    const byCourse = byEvent.get(eventId);
    if (!byCourse.has(courseId)) byCourse.set(courseId, []);
    byCourse.get(courseId).push(row);
  }

  const locationPayload = [];
  for (const loc of locations) {
    const locationId = Number(loc.id);
    const eventMap = grouped.get(locationId);
    if (!eventMap || eventMap.size === 0) continue;

    const events = [];
    for (const [eventId, courseMap] of eventMap.entries()) {
      const eventMeta = await getEventItineraryMeta(pool, eventId, day);
      for (const [courseId, bookings] of courseMap.entries()) {
        if (!bookings.length) continue;
        const first = bookings[0];
        const bookingIds = bookings.map((b) => Number(b.id));
        const reports = await loadReportsForDay(
          pool,
          day,
          eventMeta.event_type,
          bookingIds
        );

        const bookingPayload = [];
        for (const b of bookings) {
          const feedKey = resultFeedKey(b.id, day);
          const reportRow = reports.get(feedKey);
          const updatedByLabel = await resolveUpdatedByLabel(pool, reportRow);

          bookingPayload.push({
            id: Number(b.id),
            first_name: b.first_name || '',
            sur_name: b.sur_name || '',
            license_number: b.license_number || '',
            send_feedback_mail: Number(first.send_feedback_mail) || 0,
            report: reportRow ? Number(reportRow.report) || 0 : 0,
            result_description: decodeResultDescription(
              reportRow?.result_description
            ),
            updated_by: updatedByLabel,
          });
        }

        events.push({
          course_event_id: eventId,
          course_id: courseId,
          course_name: first.course_name || 'Course',
          event_type: eventMeta.event_type,
          day_number: eventMeta.day_number,
          event_start_time: eventMeta.event_start_time,
          event_end_time: eventMeta.event_end_time,
          event_start_label: eventMeta.event_start_label,
          event_end_label: eventMeta.event_end_label,
          bookings: bookingPayload,
        });
      }
    }

    locationPayload.push({
      location_id: locationId,
      location_name: loc.location_name,
      location_abbreviation: loc.loc_abb || '',
      events,
    });
  }

  return {
    day,
    today,
    min_day: windowed.min_day,
    max_day: windowed.max_day,
    clamped,
    day_formatted: formatDayHeading(day),
    prev_day: shiftDay(day, -1),
    next_day: shiftDay(day, 1),
    result_options: resultOptions,
    locations: locationPayload,
  };
}

/**
 * Legacy parity: saving student results in result_updates.php
 */
async function saveInstructorResults(pool, dayParam, payload, instructorSession) {
  const requested = normalizeDayParam(dayParam || payload.day_result_save);
  const windowed = resultsDateWindow(requested);
  let day = windowed.day;
  if (windowed.clamped) {
    const bookingIds = Object.keys(payload.feedback || {})
      .map((id) => Number(id))
      .filter((id) => Number.isFinite(id) && id > 0);
    const onCourseDay = bookingIds.length
      ? await Promise.all(
          bookingIds.map(async (id) => (await bookingEventDays(pool, id)).includes(requested))
        )
      : [];
    if (!onCourseDay.length || onCourseDay.some((allowed) => !allowed)) {
      const err = new Error(
        'Results can only be updated for today and the previous 7 days'
      );
      err.code = 'VALIDATION';
      throw err;
    }
    day = requested;
  }
  const feedback = payload.feedback || {};
  const oldval = payload.oldval || {};
  const resultDescription = payload.result_description || {};
  const isRecChanged = payload.is_rec_changed || {};
  const sendFeedbackMail = payload.send_feedback_mail || {};

  const instructorName = [
    trim(instructorSession?.fname),
    trim(instructorSession?.lname),
  ]
    .filter(Boolean)
    .join(' ') || 'Instructor';

  const instructorId = Number(instructorSession?.instructor_id || instructorSession?.id || 0);

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    for (const [bookingIdRaw, reportRaw] of Object.entries(feedback)) {
      const bookingId = Number(bookingIdRaw);
      if (!Number.isFinite(bookingId) || bookingId <= 0) continue;

      const reportValue = Number(reportRaw) || 0;
      const previousValue = Number(oldval[bookingIdRaw] || oldval[bookingId] || 0);
      const changedFlag = Number(
        isRecChanged[bookingIdRaw] || isRecChanged[bookingId] || 0
      );
      const descriptionRaw = trim(
        resultDescription[bookingIdRaw] ?? resultDescription[bookingId] ?? ''
      );
      const encodedDescription = encodeResultDescription(descriptionRaw);
      const eventDates = await getBookingEventDates(connection, bookingId);
      const dateBid = resultFeedKey(bookingId, day);

      if (previousValue !== reportValue) {
        if (!changedFlag) continue;

        const [existingRows] = await connection.query(
          eventDates.length
            ? `SELECT id, report, result_description
               FROM student_daily_report
               WHERE booking_id = ? AND report_day IN (${eventDates.map(() => '?').join(', ')})
               LIMIT 1`
            : `SELECT id, report, result_description
               FROM student_daily_report
               WHERE booking_id = ? AND report_day = ?
               LIMIT 1`,
          eventDates.length
            ? [bookingId, ...eventDates]
            : [bookingId, day]
        );
        const existing = existingRows?.[0];

        if (existing) {
          let sql = `UPDATE student_daily_report SET report = ?, result_description = ?`;
          const params = [reportValue, encodedDescription];
          if (
            Number(existing.report) !== reportValue ||
            String(existing.result_description || '') !== encodedDescription
          ) {
            sql += ', updated_by = ?, updated_by_name = ?, updated_by_id = ?';
            params.push(instructorId, instructorName, instructorId);
          }
          sql += ' WHERE id = ?';
          params.push(existing.id);
          await connection.query(sql, params);
          const resultLabel = await loadItineraryResultLabel(connection, reportValue);
          await recordResultUpdatedJourneyEvent(connection, {
            bookingId,
            userType: 'instructor',
            userDisplayName: instructorName,
            reportDay: day,
            resultOptionLabel: resultLabel,
            resultDescription: descriptionRaw,
          });
        } else {
          await connection.query(
            `INSERT INTO student_daily_report
             (date_bid, report, report_day, booking_id, result_description, updated_by, updated_by_name, updated_by_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              dateBid,
              reportValue,
              day,
              bookingId,
              encodedDescription,
              instructorId,
              instructorName,
              instructorId,
            ]
          );
          const resultLabel = await loadItineraryResultLabel(connection, reportValue);
          await recordResultUpdatedJourneyEvent(connection, {
            bookingId,
            userType: 'instructor',
            userDisplayName: instructorName,
            reportDay: day,
            resultOptionLabel: resultLabel,
            resultDescription: descriptionRaw,
          });
        }

        // Send feedback email if passed and course has send_feedback_mail enabled
        if (
          reportValue === 1 &&
          Number(sendFeedbackMail[bookingIdRaw] || sendFeedbackMail[bookingId]) === 1
        ) {
          await sendAdminBookingFeedbackEmail(pool, bookingId);
        }
      } else if (reportValue > 0 && changedFlag) {
        const [existingRows] = await connection.query(
          eventDates.length
            ? `SELECT id, result_description
               FROM student_daily_report
               WHERE booking_id = ? AND report_day IN (${eventDates.map(() => '?').join(', ')})
               LIMIT 1`
            : `SELECT id, result_description
               FROM student_daily_report
               WHERE booking_id = ? AND report_day = ?
               LIMIT 1`,
          eventDates.length
            ? [bookingId, ...eventDates]
            : [bookingId, day]
        );
        const existing = existingRows?.[0];
        if (existing && String(existing.result_description || '') !== encodedDescription) {
          await connection.query(
            `UPDATE student_daily_report
             SET result_description = ?, updated_by = ?, updated_by_name = ?, updated_by_id = ?
             WHERE id = ?`,
            [encodedDescription, instructorId, instructorName, instructorId, existing.id]
          );
          const resultLabel = await loadItineraryResultLabel(connection, reportValue);
          await recordResultUpdatedJourneyEvent(connection, {
            bookingId,
            userType: 'instructor',
            userDisplayName: instructorName,
            reportDay: day,
            resultOptionLabel: resultLabel,
            resultDescription: descriptionRaw,
          });
        }
      }
    }

    await connection.commit();
    return { ok: true, day, message: 'Your results have now been successfully updated' };
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }
}

/**
 * Legacy parity: public_html/instructor/previous_results.php
 */
async function getPreviousResultsByLicence(pool, licenceNumber) {
  const licence = trim(licenceNumber);
  if (!licence) {
    return { ok: false, message: 'Licence number is required' };
  }

  const [rows] = await pool.query(
    `SELECT booking_attendees.*, bookings.id AS bid, bookings.course_id, bookings.course_event_id,
            courses.course_abb, courses.course_name, MIN(course_event_dates.event_date) AS event_date
     FROM booking_attendees
     LEFT JOIN bookings ON booking_attendees.booking_id = bookings.id
     LEFT JOIN courses ON bookings.course_id = courses.id
     LEFT JOIN course_event_dates ON bookings.course_event_id = course_event_dates.course_event_id
     WHERE booking_attendees.id != ''
       AND bookings.status IN (1, 2)
       AND course_event_dates.event_date != '0000-00-00'
       AND booking_attendees.license_number = ?
     GROUP BY bookings.id
     ORDER BY course_event_dates.event_date DESC`,
    [licence]
  );

  if (!rows || rows.length === 0) {
    return {
      ok: true,
      attendee_name: '',
      licence,
      records: [],
    };
  }

  const attendeeName = `${rows[0].first_name || ''} ${rows[0].sur_name || ''}`.trim();
  const records = [];

  for (const row of rows) {
    if (!row.bid) continue;

    const [reportRows] = await pool.query(
      `SELECT student_daily_report.*, itinary_result_options.option
       FROM student_daily_report
       JOIN itinary_result_options ON itinary_result_options.id = student_daily_report.report
       WHERE student_daily_report.booking_id = ?
       LIMIT 1`,
      [row.bid]
    );

    let result = 'Not yet submitted';
    let resultDescription = '';
    let updatedBy = '';

    if (reportRows && reportRows.length > 0) {
      const rep = reportRows[0];
      result = rep.option || 'Not yet submitted';
      resultDescription = decodeResultDescription(rep.result_description);

      if (Number(rep.updated_by) === 0) {
        if (rep.updated_by_name) {
          updatedBy = rep.updated_by_name;
        } else if (rep.updated_by_id) {
          const [adminRows] = await pool.query(
            `SELECT CONCAT(admin_fristname, ' ', admin_lastname) AS admin_name
             FROM admin WHERE admin_id = ? LIMIT 1`,
            [rep.updated_by_id]
          );
          updatedBy = adminRows?.[0]?.admin_name || 'Admin';
        } else {
          updatedBy = 'Admin';
        }
      } else {
        const [insRows] = await pool.query(
          `SELECT CONCAT(fname, ' ', lname) AS ins_name
           FROM itineraries WHERE id = ? LIMIT 1`,
          [rep.updated_by]
        );
        updatedBy = insRows?.[0]?.ins_name || 'Instructor';
      }
    }

    records.push({
      booking_id: Number(row.bid),
      event_date: toMysqlDateKey(row.event_date),
      course_name: row.course_name || '',
      result,
      result_description: resultDescription,
      updated_by: updatedBy,
    });
  }

  return {
    ok: true,
    attendee_name: attendeeName,
    licence,
    records,
  };
}

/**
 * Legacy parity: public_html/instructor/update_client_details.php
 */
async function getClientDetails(pool, bookingId) {
  const bid = Number(bookingId);
  if (!Number.isFinite(bid) || bid <= 0) {
    return { ok: false, message: 'Invalid booking ID' };
  }

  const [rows] = await pool.query(
    'SELECT * FROM booking_attendees WHERE booking_id = ? LIMIT 1',
    [bid]
  );

  if (!rows || rows.length === 0) {
    return { ok: false, message: 'Attendee details not found' };
  }

  const dobKey = toMysqlDateKey(rows[0].date_of_birth);
  return {
    ok: true,
    attendee: {
      ...rows[0],
      date_of_birth: dobKey && !dobKey.startsWith('0000') ? dobKey : '',
      course_date: await getBookingCourseDate(pool, bid),
    },
  };
}

/** First day of the booked course (YYYY-MM-DD), or '' if unknown. */
async function getBookingCourseDate(pool, bookingId) {
  // Ignore blank/zero dates (0000-00-00 is read back as 1899-11-29/30).
  const dates = (await getBookingEventDates(pool, bookingId)).filter(
    (d) => Number(d.slice(0, 4)) >= 1970
  );
  return dates.length ? [...dates].sort()[0] : '';
}

/**
 * Public booking form parity (AttendeeForm.tsx): at least 16 on the course date,
 * and a 16-year-old may only book Automatic (1) or own vehicle (3).
 */
async function validateAttendeeAgeForCourse(pool, bookingId, dobMysql, vehicleType) {
  if (!dobMysql) return { valid: true };
  const courseDate = await getBookingCourseDate(pool, bookingId);
  if (!courseDate) return { valid: true };
  const age = computeAgeOnDate(dobMysql, courseDate);
  if (age == null) return { valid: true };
  if (age < 16) {
    return {
      valid: false,
      message: 'The student must be at least 16 years of age on the date of the course',
    };
  }
  if (age === 16 && ![1, 3].includes(Number(vehicleType))) {
    return {
      valid: false,
      message:
        'As the student is 16 on the date of the course, only Automatic or Own Vehicle can be booked',
    };
  }
  return { valid: true };
}

/** DD/MM/YYYY (or YYYY-MM-DD) → YYYY-MM-DD; '' when empty. */
function ukDobToMysql(value) {
  const raw = trim(value);
  if (!raw) return '';
  const uk = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (uk) return `${uk[3]}-${uk[2]}-${uk[1]}`;
  return toMysqlDateKey(raw);
}

/**
 * Legacy parity: update_client_details.php form submission
 */
async function updateClientDetails(pool, bookingId, data) {
  const bid = Number(bookingId);
  if (!Number.isFinite(bid) || bid <= 0) {
    return { ok: false, message: 'Invalid booking ID' };
  }

  const [existingRows] = await pool.query(
    'SELECT * FROM booking_attendees WHERE booking_id = ? LIMIT 1',
    [bid]
  );

  if (!existingRows || existingRows.length === 0) {
    return { ok: false, message: 'Attendee not found' };
  }

  const bres = existingRows[0];
  const contact1 = trim(data.contact1 || '').replace(/\s+/g, '');
  const contact2 = trim(data.contact2 || '').replace(/\s+/g, '');
  // Contact 3 and theory number are no longer edited here; stored values are left untouched.
  const email = trim(data.email || '');
  const licenceNo = trim(data.license_number || '').toUpperCase();
  const dobRaw = trim(data.date_of_birth || '');
  const dobCheck = validateUkDateOfBirth(dobRaw);
  if (!dobCheck.valid) {
    return { ok: false, message: dobCheck.message || 'Date of birth is not valid' };
  }
  const dateOfBirth = ukDobToMysql(dobRaw) || null;
  const ageCheck = await validateAttendeeAgeForCourse(pool, bid, dateOfBirth, bres.vehicle_type);
  if (!ageCheck.valid) {
    return { ok: false, message: ageCheck.message };
  }

  if (licenceNo) {
    const licenceCheck = validateDrivingLicenceNumber(licenceNo, {
      required: false,
    });
    if (!licenceCheck.valid) {
      return {
        ok: false,
        message: licenceCheck.message || 'Driving licence number is not valid',
      };
    }
  }

  await pool.query(
    `UPDATE booking_attendees
     SET contact1 = ?, contact2 = ?, email = ?, license_number = ?, date_of_birth = ?
     WHERE booking_id = ?`,
    [contact1, contact2, email, licenceNo, dateOfBirth, bid]
  );

  if (bres.contact_card_id) {
    await pool.query(
      `UPDATE booking_attendees_dropdown
       SET contact1 = ?, contact2 = ?, email = ?, license_number = ?, date_of_birth = ?
       WHERE id = ?`,
      [contact1, contact2, email, licenceNo, dateOfBirth, bres.contact_card_id]
    );
  } else if (licenceNo) {
    const [matchRows] = await pool.query(
      'SELECT id FROM booking_attendees_dropdown WHERE license_number = ? LIMIT 1',
      [licenceNo]
    );
    if (matchRows && matchRows.length > 0) {
      await pool.query(
        `UPDATE booking_attendees_dropdown
         SET contact1 = ?, contact2 = ?, email = ?, date_of_birth = ?
         WHERE id = ?`,
        [contact1, contact2, email, dateOfBirth, matchRows[0].id]
      );
      await pool.query(
        'UPDATE booking_attendees SET contact_card_id = ? WHERE booking_id = ?',
        [matchRows[0].id, bid]
      );
    }
  }

  return {
    ok: true,
    message: 'Attendee details updated successfully',
  };
}

module.exports = {
  getInstructorDailyItinerary,
  getInstructorResultsPage,
  saveInstructorResults,
  getPreviousResultsByLicence,
  getClientDetails,
  updateClientDetails,
  getResultOptions,
};
