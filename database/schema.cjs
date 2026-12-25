'use strict'

const SCHEMA_VERSION = 6

const DDL = `
CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL,
  checksum TEXT NOT NULL
);

CREATE TABLE app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE number_sequences (
  namespace TEXT PRIMARY KEY,
  epoch INTEGER NOT NULL DEFAULT 1,
  next_number INTEGER NOT NULL
);

CREATE TABLE karats (
  id TEXT PRIMARY KEY,
  karat INTEGER NOT NULL UNIQUE CHECK (karat BETWEEN 1 AND 24),
  name TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE categories (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  active INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE countries (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  active INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE currencies (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  minor_unit_scale INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  lock_until TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE roles (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE permissions (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  group_name TEXT NOT NULL
);

CREATE TABLE role_permissions (
  role_id TEXT NOT NULL REFERENCES roles(id) ON DELETE RESTRICT,
  permission_code TEXT NOT NULL REFERENCES permissions(code) ON DELETE RESTRICT,
  PRIMARY KEY (role_id, permission_code)
);

CREATE TABLE user_roles (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  role_id TEXT NOT NULL REFERENCES roles(id) ON DELETE RESTRICT,
  assigned_by TEXT,
  assigned_at TEXT NOT NULL,
  PRIMARY KEY (user_id, role_id)
);

CREATE TABLE suppliers (
  id TEXT PRIMARY KEY,
  supplier_code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  phone TEXT,
  address TEXT,
  default_deal_type TEXT NOT NULL DEFAULT 'GOLD' CHECK (default_deal_type IN ('GOLD', 'CASH')),
  active INTEGER NOT NULL DEFAULT 1,
  notes TEXT,
  created_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE supplier_accounts (
  id TEXT PRIMARY KEY,
  supplier_id TEXT NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
  type TEXT NOT NULL CHECK (type IN ('GOLD', 'CASH')),
  purpose TEXT NOT NULL CHECK (purpose IN ('PRINCIPAL', 'FEE')),
  karat INTEGER CHECK (karat IS NULL OR karat = 24),
  currency_code TEXT REFERENCES currencies(code),
  name TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  UNIQUE (supplier_id, type, purpose),
  CHECK (
    (type = 'GOLD' AND purpose = 'PRINCIPAL' AND karat = 24 AND currency_code IS NULL) OR
    (type = 'CASH' AND purpose = 'FEE' AND currency_code = 'IQD' AND karat IS NULL)
  )
);

CREATE TABLE operations (
  id TEXT PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('DRAFT', 'REVIEW', 'POSTED', 'DISCARDED')),
  supplier_id TEXT REFERENCES suppliers(id) ON DELETE RESTRICT,
  business_date TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL,
  posted_at TEXT,
  post_sequence INTEGER UNIQUE,
  reversal_of_id TEXT UNIQUE REFERENCES operations(id) ON DELETE RESTRICT,
  idempotency_key TEXT UNIQUE,
  payload_digest TEXT,
  result_json TEXT,
  notes TEXT,
  draft_fee_iqd INTEGER NOT NULL DEFAULT 0 CHECK (draft_fee_iqd >= 0),
  version INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE jewelry_items (
  id TEXT PRIMARY KEY,
  item_code TEXT NOT NULL UNIQUE,
  karat INTEGER NOT NULL CHECK (karat BETWEEN 1 AND 24),
  category_id TEXT NOT NULL REFERENCES categories(id) ON DELETE RESTRICT,
  gross_weight_mg INTEGER NOT NULL CHECK (gross_weight_mg > 0),
  other_weight_mg INTEGER NOT NULL DEFAULT 0 CHECK (other_weight_mg >= 0),
  net_weight_mg INTEGER NOT NULL CHECK (net_weight_mg > 0),
  country_id TEXT REFERENCES countries(id) ON DELETE RESTRICT,
  original_supplier_id TEXT REFERENCES suppliers(id) ON DELETE RESTRICT,
  original_operation_id TEXT NOT NULL REFERENCES operations(id) ON DELETE RESTRICT,
  stock_status TEXT NOT NULL CHECK (stock_status IN ('AVAILABLE', 'SOLD', 'RETURNED', 'REVIEW', 'MISSING', 'VOID')),
  notes TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (net_weight_mg = gross_weight_mg - other_weight_mg),
  CHECK (other_weight_mg < gross_weight_mg)
);

CREATE TABLE item_barcodes (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES jewelry_items(id) ON DELETE RESTRICT,
  value TEXT NOT NULL,
  lookup_value TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('INTERNAL', 'EXTERNAL')),
  supplier_id TEXT REFERENCES suppliers(id) ON DELETE RESTRICT,
  symbology TEXT NOT NULL DEFAULT 'CODE128',
  active INTEGER NOT NULL DEFAULT 1,
  scannable INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  retired_at TEXT,
  reason TEXT
);

CREATE UNIQUE INDEX uq_barcode_scannable ON item_barcodes(lookup_value) WHERE scannable = 1;
CREATE UNIQUE INDEX uq_barcode_internal ON item_barcodes(value) WHERE type = 'INTERNAL';
CREATE INDEX idx_barcode_item ON item_barcodes(item_id);

CREATE TABLE operation_items (
  id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL REFERENCES operations(id) ON DELETE RESTRICT,
  item_id TEXT NOT NULL REFERENCES jewelry_items(id) ON DELETE RESTRICT,
  direction TEXT NOT NULL CHECK (direction IN ('IN', 'OUT', 'ADJ')),
  source_operation_item_id TEXT REFERENCES operation_items(id) ON DELETE RESTRICT,
  barcode_snapshot TEXT NOT NULL,
  karat_snapshot INTEGER NOT NULL CHECK (karat_snapshot IN (21, 24)),
  category_snapshot TEXT NOT NULL,
  gross_mg INTEGER NOT NULL,
  other_mg INTEGER NOT NULL,
  net_mg INTEGER NOT NULL,
  before_status TEXT,
  after_status TEXT NOT NULL,
  notes TEXT,
  UNIQUE (operation_id, item_id)
);

CREATE TABLE receipt_details (
  operation_id TEXT PRIMARY KEY REFERENCES operations(id) ON DELETE RESTRICT,
  deal_type TEXT NOT NULL CHECK (deal_type IN ('GOLD', 'CASH', 'OPENING')),
  payment_status TEXT NOT NULL CHECK (payment_status IN ('PAID', 'UNPAID', 'NONE')),
  agreement_snapshot TEXT,
  notes TEXT
);

CREATE TABLE receipt_draft_lines (
  id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL REFERENCES operations(id) ON DELETE RESTRICT,
  line_no INTEGER NOT NULL,
  category_id TEXT NOT NULL REFERENCES categories(id) ON DELETE RESTRICT,
  karat INTEGER NOT NULL CHECK (karat BETWEEN 1 AND 24),
  gross_mg INTEGER NOT NULL CHECK (gross_mg > 0),
  other_mg INTEGER NOT NULL DEFAULT 0 CHECK (other_mg >= 0),
  external_barcode TEXT,
  country_id TEXT REFERENCES countries(id) ON DELETE RESTRICT,
  notes TEXT,
  UNIQUE (operation_id, line_no),
  CHECK (other_mg < gross_mg)
);

CREATE TABLE receipt_expected_totals (
  id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL REFERENCES operations(id) ON DELETE RESTRICT,
  karat INTEGER NOT NULL CHECK (karat BETWEEN 1 AND 24),
  expected_gross_mg INTEGER,
  expected_net_mg INTEGER,
  difference_reason TEXT,
  UNIQUE (operation_id, karat)
);

CREATE TABLE conversion_details (
  id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL REFERENCES operations(id) ON DELETE RESTRICT,
  source_net_mg INTEGER NOT NULL,
  source_num INTEGER NOT NULL,
  source_den INTEGER NOT NULL,
  rounded_units INTEGER NOT NULL,
  diff_num INTEGER NOT NULL,
  diff_den INTEGER NOT NULL,
  approval_note TEXT
);

CREATE TABLE operation_fees (
  id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL UNIQUE REFERENCES operations(id) ON DELETE RESTRICT,
  account_id TEXT NOT NULL REFERENCES supplier_accounts(id) ON DELETE RESTRICT,
  amount_iqd INTEGER NOT NULL CHECK (amount_iqd > 0),
  agreement_snapshot TEXT
);

CREATE TABLE receipt_debt_lines (
  operation_item_id TEXT PRIMARY KEY REFERENCES operation_items(id) ON DELETE RESTRICT,
  source_net_mg INTEGER NOT NULL,
  source_karat INTEGER NOT NULL CHECK (source_karat BETWEEN 1 AND 24),
  debt24_mg INTEGER NOT NULL CHECK (debt24_mg >= 0),
  conversion_id TEXT REFERENCES conversion_details(id) ON DELETE RESTRICT,
  cash_paid INTEGER NOT NULL DEFAULT 0 CHECK (cash_paid IN (0, 1))
);

CREATE TABLE supplier_ledger (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES supplier_accounts(id) ON DELETE RESTRICT,
  operation_id TEXT NOT NULL REFERENCES operations(id) ON DELETE RESTRICT,
  entry_type TEXT NOT NULL,
  amount_delta INTEGER NOT NULL,
  description TEXT NOT NULL,
  reversal_of_id TEXT UNIQUE REFERENCES supplier_ledger(id) ON DELETE RESTRICT,
  posted_at TEXT NOT NULL,
  seq INTEGER NOT NULL
);

CREATE INDEX idx_supplier_ledger_account ON supplier_ledger(account_id, seq);
CREATE INDEX idx_supplier_ledger_operation ON supplier_ledger(operation_id);

CREATE TABLE inventory_ledger (
  id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL REFERENCES operations(id) ON DELETE RESTRICT,
  operation_item_id TEXT NOT NULL REFERENCES operation_items(id) ON DELETE RESTRICT,
  item_id TEXT NOT NULL REFERENCES jewelry_items(id) ON DELETE RESTRICT,
  movement_type TEXT NOT NULL,
  karat INTEGER NOT NULL CHECK (karat BETWEEN 1 AND 24),
  qty_delta INTEGER NOT NULL,
  gross_delta_mg INTEGER NOT NULL,
  other_delta_mg INTEGER NOT NULL,
  net_delta_mg INTEGER NOT NULL,
  previous_status TEXT,
  new_status TEXT NOT NULL,
  seq INTEGER NOT NULL,
  posted_at TEXT NOT NULL
);

CREATE INDEX idx_inventory_ledger_item ON inventory_ledger(item_id, seq);
CREATE INDEX idx_inventory_ledger_operation ON inventory_ledger(operation_id);

CREATE TABLE customers (
  id TEXT PRIMARY KEY,
  customer_code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  phone TEXT,
  notes TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX idx_customers_name ON customers(name);
CREATE INDEX idx_customers_phone ON customers(phone);

CREATE TABLE sale_details (
  operation_id TEXT PRIMARY KEY REFERENCES operations(id) ON DELETE RESTRICT,
  seller_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  currency_code TEXT NOT NULL DEFAULT 'IQD' REFERENCES currencies(code),
  total_iqd INTEGER NOT NULL CHECK (total_iqd > 0),
  customer_id TEXT REFERENCES customers(id) ON DELETE RESTRICT,
  notes TEXT
);

CREATE TABLE sale_prices (
  id TEXT PRIMARY KEY,
  sale_id TEXT NOT NULL REFERENCES sale_details(operation_id) ON DELETE RESTRICT,
  operation_item_id TEXT NOT NULL UNIQUE REFERENCES operation_items(id) ON DELETE RESTRICT,
  final_iqd INTEGER NOT NULL CHECK (final_iqd > 0)
);

CREATE TABLE scrap_lines (
  id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL REFERENCES operations(id) ON DELETE RESTRICT,
  sequence INTEGER NOT NULL,
  weight_mg INTEGER NOT NULL CHECK (weight_mg > 0),
  karat INTEGER NOT NULL DEFAULT 21 CHECK (karat BETWEEN 1 AND 24),
  UNIQUE (operation_id, sequence)
);

CREATE TABLE weight_ledger (
  id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL REFERENCES operations(id) ON DELETE RESTRICT,
  bucket TEXT NOT NULL CHECK (bucket IN ('SCRAP', 'PURE24')),
  karat INTEGER NOT NULL CHECK (karat BETWEEN 1 AND 24),
  container_id TEXT REFERENCES scrap_containers(id) ON DELETE RESTRICT,
  delta_mg INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  posted_at TEXT NOT NULL,
  source_id TEXT,
  CHECK (bucket = 'SCRAP' OR karat = 24)
);

CREATE INDEX idx_weight_ledger_bucket ON weight_ledger(bucket, karat, seq);
CREATE INDEX idx_weight_ledger_operation ON weight_ledger(operation_id);

CREATE TABLE pure_receipts (
  operation_id TEXT PRIMARY KEY REFERENCES operations(id) ON DELETE RESTRICT,
  source_type TEXT NOT NULL CHECK (source_type IN ('OPENING', 'PURCHASE', 'EXTERNAL')),
  source_reference TEXT NOT NULL,
  weight_mg INTEGER NOT NULL CHECK (weight_mg > 0)
);

CREATE TABLE melt_details (
  operation_id TEXT PRIMARY KEY REFERENCES operations(id) ON DELETE RESTRICT,
  input_mg INTEGER NOT NULL CHECK (input_mg > 0),
  output_mg INTEGER NOT NULL CHECK (output_mg > 0),
  loss_mg INTEGER NOT NULL CHECK (loss_mg >= 0),
  input_karat INTEGER NOT NULL DEFAULT 21 CHECK (input_karat BETWEEN 1 AND 24),
  reason TEXT NOT NULL,
  destination TEXT NOT NULL DEFAULT 'PURE24' CHECK (destination = 'PURE24'),
  CHECK (input_mg = output_mg + loss_mg)
);

CREATE TABLE supplier_returns (
  operation_id TEXT PRIMARY KEY REFERENCES operations(id) ON DELETE RESTRICT,
  supplier_id TEXT NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
  fee_reduction_iqd INTEGER NOT NULL DEFAULT 0 CHECK (fee_reduction_iqd >= 0)
);

CREATE TABLE scrap_containers (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE stocktake_sessions (
  id TEXT PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL DEFAULT 'FULL' CHECK (type IN ('FULL', 'SCRAP', 'PURE')),
  status TEXT NOT NULL CHECK (status IN ('DRAFT', 'ACTIVE', 'PAUSED', 'REVIEW', 'COMPLETED', 'CANCELLED')),
  open_key TEXT UNIQUE,
  started_at TEXT NOT NULL,
  completed_at TEXT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  notes TEXT,
  version INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE stocktake_items (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES stocktake_sessions(id) ON DELETE RESTRICT,
  item_id TEXT NOT NULL REFERENCES jewelry_items(id) ON DELETE RESTRICT,
  expected_gross_mg INTEGER NOT NULL,
  expected_other_mg INTEGER NOT NULL,
  expected_net_mg INTEGER NOT NULL,
  karat_snapshot INTEGER NOT NULL,
  category_snapshot TEXT NOT NULL,
  item_code_snapshot TEXT NOT NULL,
  match_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (match_status IN ('PENDING', 'MATCH', 'DIFF')),
  actual_gross_mg INTEGER,
  actual_other_mg INTEGER,
  counted_at TEXT,
  UNIQUE (session_id, item_id)
);

CREATE TABLE stocktake_scans (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES stocktake_sessions(id) ON DELETE RESTRICT,
  barcode_raw TEXT NOT NULL,
  item_id TEXT REFERENCES jewelry_items(id) ON DELETE RESTRICT,
  actual_gross_mg INTEGER,
  actual_other_mg INTEGER,
  result TEXT NOT NULL,
  scanned_at TEXT NOT NULL
);

CREATE TABLE stocktake_differences (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES stocktake_sessions(id) ON DELETE RESTRICT,
  item_id TEXT REFERENCES jewelry_items(id) ON DELETE RESTRICT,
  scan_id TEXT REFERENCES stocktake_scans(id) ON DELETE RESTRICT,
  difference_type TEXT NOT NULL,
  actual_weight_mg INTEGER,
  expected_weight_mg INTEGER,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'INVESTIGATING', 'RESOLVED')),
  reason TEXT,
  details_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE stocktake_resolutions (
  id TEXT PRIMARY KEY,
  difference_id TEXT NOT NULL REFERENCES stocktake_differences(id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  reason TEXT NOT NULL,
  resolved_at TEXT NOT NULL
);

CREATE TABLE stocktake_buckets (
  session_id TEXT NOT NULL REFERENCES stocktake_sessions(id) ON DELETE RESTRICT,
  bucket TEXT NOT NULL CHECK (bucket IN ('SCRAP', 'PURE24')),
  expected_mg INTEGER NOT NULL,
  actual_mg INTEGER,
  match_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (match_status IN ('PENDING', 'MATCH', 'DIFF')),
  weighed_at TEXT,
  PRIMARY KEY (session_id, bucket)
);

CREATE TABLE stocktake_containers (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES stocktake_sessions(id) ON DELETE RESTRICT,
  container_id TEXT NOT NULL REFERENCES scrap_containers(id) ON DELETE RESTRICT,
  expected_net_mg INTEGER NOT NULL,
  actual_net_mg INTEGER NOT NULL,
  match_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (match_status IN ('PENDING', 'MATCH', 'DIFF')),
  weighed_at TEXT NOT NULL,
  UNIQUE (session_id, container_id)
);

CREATE TABLE audit_logs (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  operation_id TEXT,
  before_snapshot TEXT,
  after_snapshot TEXT,
  reason TEXT,
  created_at TEXT NOT NULL,
  installation_id TEXT
);

CREATE INDEX idx_audit_created ON audit_logs(created_at);
CREATE INDEX idx_audit_entity ON audit_logs(entity_type, entity_id);

CREATE TABLE backup_history (
  id TEXT PRIMARY KEY,
  backup_id TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  path TEXT NOT NULL,
  status TEXT NOT NULL,
  digest TEXT,
  verified_at TEXT,
  scope TEXT NOT NULL DEFAULT 'LOCAL',
  reason TEXT,
  error TEXT
);

CREATE TABLE daily_closings (
  id TEXT PRIMARY KEY,
  business_date TEXT NOT NULL,
  revision INTEGER NOT NULL,
  summary_snapshot TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL,
  UNIQUE (business_date, revision)
);

CREATE TABLE label_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  base_template_id TEXT NOT NULL,
  width_mm REAL NOT NULL,
  height_mm REAL NOT NULL,
  tail_mm REAL NOT NULL DEFAULT 0,
  face_count INTEGER NOT NULL DEFAULT 1,
  layout_spec TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  is_default INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE invoice_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('DESIGN', 'HTML', 'DOCX')),
  spec TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  is_default INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE print_batches (
  id TEXT PRIMARY KEY,
  template_id TEXT,
  template_version INTEGER,
  layout_snapshot TEXT NOT NULL,
  printer_name TEXT,
  created_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL
);

CREATE TABLE print_jobs (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL REFERENCES print_batches(id) ON DELETE RESTRICT,
  item_id TEXT NOT NULL REFERENCES jewelry_items(id) ON DELETE RESTRICT,
  barcode_snapshot TEXT NOT NULL,
  label_payload_snapshot TEXT NOT NULL,
  copies INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK (status IN ('QUEUED', 'SENT', 'CONFIRMED', 'FAILED', 'UNKNOWN')),
  sent_at TEXT,
  confirmed_at TEXT,
  error_code TEXT
);
`

module.exports = { SCHEMA_VERSION, DDL }
