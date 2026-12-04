/**
 * Manually run day-before booking reminder emails (+ journey history).
 * Usage: node scripts/run-reminder-cron-once.js
 */
require('../src/loadEnv');
const mysql = require('mysql2/promise');
const AutomaticReminderCron = require('../src/cron/automaticReminderCron');

async function main() {
  const pool = mysql.createPool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: String(process.env.DB_NAME || '').trim(),
    waitForConnections: true,
    connectionLimit: 3,
  });

  try {
    const [when] = await pool.query(
      'SELECT CURDATE() AS today, DATE_ADD(CURDATE(), INTERVAL 1 DAY) AS tomorrow'
    );
    console.log('Server dates:', when[0]);

    const [sampleRows] = await pool.query(
      `SELECT b.id AS booking_id, ba.booking_ref, ba.email,
              (
                SELECT MIN(ced.event_date)
                FROM course_event_dates ced
                WHERE ced.course_event_id = b.course_event_id
                  AND ced.event_date != '0000-00-00'
              ) AS start_date
       FROM bookings b
       JOIN booking_attendees ba ON ba.booking_id = b.id
       WHERE b.status = 1
         AND IFNULL(b.on_hold, 0) = 0
         AND ba.autoreminder_email = 1
       HAVING start_date = DATE_ADD(CURDATE(), INTERVAL 1 DAY)
       LIMIT 5`
    );
    console.log(
      `Sample bookings with course starting tomorrow (max 5):`,
      sampleRows.length ? sampleRows : '(none)'
    );

    const cron = new AutomaticReminderCron(pool);
    await cron.sendReminders();
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});