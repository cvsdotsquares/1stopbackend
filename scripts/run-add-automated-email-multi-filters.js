require('dotenv').config({ path: '.env.local' });
const mysql = require('mysql2/promise');

const columns = [
  {
    name: 'course_ids',
    sql: "ADD COLUMN course_ids VARCHAR(1000) NOT NULL DEFAULT '' COMMENT 'Comma-separated courses.id list' AFTER course_id",
  },
  {
    name: 'result_ids',
    sql: "ADD COLUMN result_ids VARCHAR(255) NOT NULL DEFAULT '1' COMMENT 'Comma-separated itinary_result_options.id list (1 = Passed)' AFTER course_ids",
  },
];

(async () => {
  const c = await mysql.createConnection({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
  });

  const [existingRows] = await c.query('SHOW COLUMNS FROM automated_emails');
  const existing = new Set((existingRows || []).map((row) => row.Field));

  for (const column of columns) {
    if (existing.has(column.name)) {
      console.log(`skip automated_emails.${column.name} (already exists)`);
      continue;
    }
    await c.query(`ALTER TABLE automated_emails ${column.sql}`);
    console.log(`added automated_emails.${column.name}`);
  }

  const [res] = await c.query(
    "UPDATE automated_emails SET course_ids = CAST(course_id AS CHAR) WHERE course_ids = '' AND course_id > 0"
  );
  console.log(`backfilled course_ids on ${res.affectedRows} rule(s)`);
  await c.end();
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
