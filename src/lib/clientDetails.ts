/**
 * Which columns of the client / account / company-settings tables everyone
 * signed in may read. The rest — client contacts, tax IDs, rates, notes,
 * billing details — are only for the people the routes below allow, read
 * through the server's own key after that check.
 *
 * Keep these lists in step with the database's column grants: a column
 * missing here just goes unread, but a column read directly that isn't
 * granted makes the whole request fail.
 */
export const CLIENT_SAFE_COLUMNS =
  "id, name, active, created_at, updated_at, logo_url, currency, emails_disabled, weekly_hours_budget, monthly_hours_budget";

export const ACCOUNT_SAFE_COLUMNS =
  "id, name, active, created_at, daily_hours_budget, weekly_hours_budget, monthly_hours_budget";

export const ORG_SETTINGS_SAFE_COLUMNS =
  "id, org_name, logo_url, timezone, php_per_usd, dba, registered_business_name, allow_va_collaboration, created_at, updated_at";
