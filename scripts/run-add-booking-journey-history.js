require('dotenv').config({ path: '.env.local' });
const mysql = require('mysql2/promise');

(async () => {
  const c = await mysql.createConnection({
    host: process.env.DB_HOST,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    multipleStatements: true,
  });

  const [tables] = await c.query("SHOW TABLES LIKE 'booking_journey_history'");
  if (tables?.length) {
    console.log('skip booking_journey_history (already exists)');
  } else {
    await c.query(`
      CREATE TABLE booking_journey_history (
        id INT NOT NULL AUTO_INCREMENT,
        booking_id INT NOT NULL,
        user_type VARCHAR(20) NOT NULL DEFAULT 'admin',
        user_display_name VARCHAR(255) NOT NULL DEFAULT '',
        action VARCHAR(64) NOT NULL,
        notes TEXT NULL,
        charged_refunded TEXT NULL,
        current_date_html VARCHAR(500) NOT NULL DEFAULT '',
        new_date_html VARCHAR(500) NOT NULL DEFAULT '',
        meta JSON NULL,
        source VARCHAR(20) NOT NULL DEFAULT 'auto',
        created DATETIME NOT NULL,
        modified DATETIME NOT NULL,
        PRIMARY KEY (id),
        KEY booking_journey_history_booking_id (booking_id),
        KEY booking_journey_history_created (created)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    console.log('created booking_journey_history');
  }

  await c.end();
  console.log('done');
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});