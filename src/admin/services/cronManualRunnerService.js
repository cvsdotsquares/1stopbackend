const { isLiveCronsEnabled } = require('../../cron/cronManager');
const BookingCleanupCron = require('../../cron/cleanupUnpaidBookings');
const StripeLinkExpiryCron = require('../../cron/cleanupExpiredStripeLinks');
const StripePaymentLinkLockExpiryCron = require('../../cron/cleanupExpiredStripePaymentLinkLocks');
const GoogleContactsSyncCron = require('../../cron/googleContactsSync');
const ExpiredLockCleanupCron = require('../../cron/cleanupExpiredLocks');
const RecalculateLocksCron = require('../../cron/recalculateLocksCron');
const BlockIpsCron = require('../../cron/blockIpsCron');
const BookingConfirmationCron = require('../../cron/bookingConfirmationCron');
const AutomaticReminderCron = require('../../cron/automaticReminderCron');
const AutomatedEmailCron = require('../../cron/automatedEmailCron');
const FeedbackEmailCron = require('../../cron/feedbackEmailCron');
const VehicleStatusCron = require('../../cron/vehicleStatusCron');
const SyncAttendeeContactsCron = require('../../cron/syncAttendeeContactsCron');

/** Jobs shown on Settings → Cron job testing (manual trigger API uses the same list). */
const MANUAL_UI_JOB_IDS = new Set(['automatic_reminder']);

function envFlagTrue(name) {
  const v = String(process.env[name] || '').trim().toLowerCase();
  return v === 'true' || v === '1';
}

function isJobScheduledOnServer(jobId) {
  const liveMode = isLiveCronsEnabled();
  switch (jobId) {
    case 'automatic_reminder':
      return liveMode || envFlagTrue('CRON_REMINDERS_ENABLED');
    case 'automated_email':
      return liveMode || envFlagTrue('CRON_AUTOMATED_EMAILS_ENABLED');
    case 'feedback_email':
      return liveMode || envFlagTrue('CRON_FEEDBACK_EMAILS_ENABLED');
    case 'vehicle_status':
      return liveMode || envFlagTrue('CRON_VEHICLE_STATUS_ENABLED');
    case 'sync_attendee_contacts':
      return liveMode || envFlagTrue('CRON_SYNC_CONTACTS_ENABLED');
    default:
      return true;
  }
}

const JOB_CATALOG = [
  {
    id: 'cleanup_unpaid_bookings',
    name: 'Cleanup unpaid bookings',
    legacyName: 'core cleanup (status 0)',
    schedule: 'Every 15 minutes',
    category: 'cleanup',
    sendsCustomerEmail: false,
    risk: 'high',
    riskNote: 'May delete pending bookings and release event spaces.',
  },
  {
    id: 'cleanup_expired_stripe_links',
    name: 'Expire Stripe payment links',
    schedule: 'Every minute',
    category: 'cleanup',
    sendsCustomerEmail: false,
    risk: 'medium',
  },
  {
    id: 'cleanup_expired_stripe_payment_link_locks',
    name: 'Expire Stripe payment-link locks',
    schedule: 'Every minute',
    category: 'cleanup',
    sendsCustomerEmail: false,
    risk: 'low',
  },
  {
    id: 'google_contacts_sync',
    name: 'Google contacts sync queue',
    schedule: 'Every 15 minutes',
    category: 'integration',
    sendsCustomerEmail: false,
    risk: 'high',
    riskNote: 'Creates/updates/deletes real Google contacts when OAuth is configured.',
  },
  {
    id: 'cleanup_expired_locks',
    name: 'Remove expired space locks',
    legacyName: 'automatic_remove_space',
    schedule: 'Every 5 minutes',
    category: 'maintenance',
    sendsCustomerEmail: false,
    risk: 'medium',
  },
  {
    id: 'recalculate_locks',
    name: 'Recalculate event lock counts',
    legacyName: 'remove_current_lock',
    schedule: 'Every 15 minutes',
    category: 'maintenance',
    sendsCustomerEmail: false,
    risk: 'low',
  },
  {
    id: 'block_ips',
    name: 'Process blocked IPs',
    legacyName: 'cron_block_ips',
    schedule: 'Every 10 minutes',
    category: 'maintenance',
    sendsCustomerEmail: false,
    risk: 'medium',
  },
  {
    id: 'booking_confirmation',
    name: 'Pending booking confirmation emails',
    legacyName: 'automatic_booking_confirmation',
    schedule: 'Every 5 minutes',
    category: 'email',
    sendsCustomerEmail: true,
    risk: 'high',
    riskNote: 'Sends confirmation emails for pending payment rows (no CRON_EMAILS_OVERRIDE on this path).',
  },
  {
    id: 'automatic_reminder',
    name: 'Day-before course reminders',
    legacyName: '',
    schedule: 'Daily 08:00',
    category: 'email',
    sendsCustomerEmail: true,
    risk: 'high',
    riskNote: '',
  },
  {
    id: 'automated_email',
    name: 'Automated marketing emails',
    legacyName: 'automated_email_cron',
    schedule: 'Daily 07:00',
    category: 'email',
    sendsCustomerEmail: true,
    risk: 'high',
    riskNote: 'Honors CRON_EMAILS_OVERRIDE_TO.',
  },
  {
    id: 'feedback_email',
    name: 'Post-course feedback emails',
    legacyName: 'itinary_feedback_email_cron',
    schedule: 'Daily 18:30',
    category: 'email',
    sendsCustomerEmail: true,
    risk: 'high',
  },
  {
    id: 'vehicle_status',
    name: 'Vehicle fleet status colors',
    legacyName: 'vehicle_update_status_cron',
    schedule: 'Daily 01:00',
    category: 'maintenance',
    sendsCustomerEmail: false,
    risk: 'low',
  },
  {
    id: 'sync_attendee_contacts',
    name: 'Sync attendee contact cards',
    legacyName: 'sync_attendee_contacts',
    schedule: 'Weekly (Sunday 02:00)',
    category: 'maintenance',
    sendsCustomerEmail: false,
    risk: 'medium',
    riskNote: 'Dry-run unless SYNC_ATTENDEE_CONTACTS_APPLY=true.',
  },
];

function getRunnerForJob(pool, jobId) {
  switch (jobId) {
    case 'cleanup_unpaid_bookings':
      return { instance: new BookingCleanupCron(pool), method: 'cleanupUnpaidBookings' };
    case 'cleanup_expired_stripe_links':
      return { instance: new StripeLinkExpiryCron(pool), method: 'run' };
    case 'cleanup_expired_stripe_payment_link_locks':
      return { instance: new StripePaymentLinkLockExpiryCron(pool), method: 'run' };
    case 'google_contacts_sync':
      return { instance: new GoogleContactsSyncCron(pool), method: 'syncPendingContacts' };
    case 'cleanup_expired_locks':
      return { instance: new ExpiredLockCleanupCron(pool), method: 'cleanupExpiredLocks' };
    case 'recalculate_locks':
      return { instance: new RecalculateLocksCron(pool), method: 'recalculateLocks' };
    case 'block_ips':
      return { instance: new BlockIpsCron(pool), method: 'processBlockedIps' };
    case 'booking_confirmation':
      return { instance: new BookingConfirmationCron(pool), method: 'processPendingConfirmations' };
    case 'automatic_reminder':
      return { instance: new AutomaticReminderCron(pool), method: 'sendReminders' };
    case 'automated_email':
      return { instance: new AutomatedEmailCron(pool), method: 'processAutomatedEmails' };
    case 'feedback_email':
      return { instance: new FeedbackEmailCron(pool), method: 'sendDailyPassedFeedbackEmails' };
    case 'vehicle_status':
      return { instance: new VehicleStatusCron(pool), method: 'updateVehicleStatuses' };
    case 'sync_attendee_contacts':
      return { instance: new SyncAttendeeContactsCron(pool), method: 'syncAttendeeContacts' };
    default:
      return null;
  }
}

function getCronJobsOverview() {
  const liveMode = isLiveCronsEnabled();
  const overrideTo = String(process.env.CRON_EMAILS_OVERRIDE_TO || '').trim();

  const jobs = JOB_CATALOG.filter((job) => MANUAL_UI_JOB_IDS.has(job.id)).map((job) => ({
    ...job,
    scheduledOnServer: isJobScheduledOnServer(job.id),
  }));

  return {
    liveMode,
    appEnv: process.env.APP_ENV || process.env.DEPLOY_ENV || null,
    cronEmailsOverrideTo: overrideTo || null,
    envFlags: {
      CRON_REMINDERS_ENABLED: envFlagTrue('CRON_REMINDERS_ENABLED'),
    },
    jobs,
  };
}

async function runCronJobManually(pool, jobId, { triggeredBy } = {}) {
  if (!MANUAL_UI_JOB_IDS.has(jobId)) {
    return { ok: false, message: 'This cron job cannot be run from the admin UI' };
  }

  const catalog = JOB_CATALOG.find((j) => j.id === jobId);
  if (!catalog) {
    return { ok: false, message: 'Unknown cron job' };
  }

  const runner = getRunnerForJob(pool, jobId);
  if (!runner) {
    return { ok: false, message: 'Cron job is not runnable' };
  }

  const fn = runner.instance[runner.method];
  if (typeof fn !== 'function') {
    return { ok: false, message: 'Cron handler is missing' };
  }

  const startedAt = Date.now();
  console.log(
    `[CRON MANUAL RUN] job=${jobId} triggered_by=${triggeredBy || 'unknown'} scheduled_on_server=${isJobScheduledOnServer(jobId)}`
  );

  try {
    await fn.call(runner.instance);
    const durationMs = Date.now() - startedAt;
    console.log(`[CRON MANUAL RUN] job=${jobId} completed in ${durationMs}ms`);
    return {
      ok: true,
      message: `${catalog.name} finished. Check server logs for details.`,
      jobId,
      durationMs,
    };
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    console.error(`[CRON MANUAL RUN] job=${jobId} failed after ${durationMs}ms:`, err);
    return {
      ok: false,
      message: err.message || 'Cron job failed',
      jobId,
      durationMs,
    };
  }
}

module.exports = {
  getCronJobsOverview,
  runCronJobManually,
  JOB_CATALOG,
};