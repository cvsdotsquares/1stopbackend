/**
 * Safe manual test for the Automated Emails cron. Never emails real customers.
 *
 * Dry run (default) — lists which booking refs the rule would email, sends nothing:
 *   node scripts/test-automated-email.js --rule=12
 *
 * Send — every email goes to --to (CRON_EMAILS_OVERRIDE_TO), not to the customer:
 *   node scripts/test-automated-email.js --rule=12 --send --to=you@example.com
 *
 * Only the given rule runs, and it may be Inactive (keep test rules Inactive so the
 * scheduled cron and the legacy PHP cron never pick them up).
 */
require('dotenv').config({ path: '.env.local', quiet: true });
const mysql = require('mysql2/promise');

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.replace(/^--/, '').split('=');
    return [k, v.length ? v.join('=') : true];
  })
);

const ruleId = Number(args.rule) || 0;
const send = args.send === true;
const to = typeof args.to === 'string' ? args.to.trim() : '';

if (!ruleId) {
  console.error('Usage: node scripts/test-automated-email.js --rule=<id> [--send --to=<your email>]');
  process.exit(1);
}
if (send && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
  console.error('Refusing to send: pass --to=<your email> so no customer is emailed.');
  process.exit(1);
}

// Force every send to the tester's inbox, whatever .env.local says.
process.env.CRON_EMAILS_OVERRIDE_TO = send ? to : 'dry-run@invalid.local';

(async () => {
  const pool = mysql.createPool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
  });
  const AutomatedEmailCron = require('../src/cron/automatedEmailCron');
  const cron = new AutomatedEmailCron(pool);
  console.log(send ? `Sending rule #${ruleId} — all emails go to ${to}` : `Dry run for rule #${ruleId} — nothing is sent`);
  // Tests may resend the same rule several times a day, so skip the once-a-day guard.
  await cron.processAutomatedEmails({ onlyRuleId: ruleId, dryRun: !send, skipDailyGuard: send });
  await pool.end();
  process.exit(0);
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
