-- GENERATED FILE - do not edit by hand.
-- Source: fresh SQLite schema (schema.ts + evolveSchema + all migrations).
-- Regenerate with: npx tsx scripts/generate-snowflake-schema.ts
-- Tables: 85 (69 hybrid, 16 standard)
-- Foreign keys: 96 total, 68 declared; the rest are enforced by snowflakeClient cascade emulation.

CREATE HYBRID TABLE IF NOT EXISTS projects (
  id VARCHAR NOT NULL,
  name VARCHAR NOT NULL,
  description VARCHAR DEFAULT '' NOT NULL,
  source_file_name VARCHAR DEFAULT '' NOT NULL,
  created_by VARCHAR NOT NULL,
  created_at VARCHAR NOT NULL,
  updated_at VARCHAR NOT NULL,
  version_number NUMBER(38,0) DEFAULT 1 NOT NULL,
  version_label VARCHAR DEFAULT 'v1' NOT NULL,
  seeded_at VARCHAR DEFAULT '' NOT NULL,
  PRIMARY KEY (id)
);

CREATE HYBRID TABLE IF NOT EXISTS ai_conversations (
  id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  user_id VARCHAR NOT NULL,
  messages_json VARCHAR DEFAULT '[]' NOT NULL,
  created_at VARCHAR NOT NULL,
  updated_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_ai_conversations_project (project_id, user_id),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE HYBRID TABLE IF NOT EXISTS ai_suggestions (
  id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  dimension_id VARCHAR,
  suggestion_type VARCHAR NOT NULL,
  target_member_key VARCHAR,
  suggestion_json VARCHAR DEFAULT '{}' NOT NULL,
  confidence FLOAT DEFAULT 0 NOT NULL,
  status VARCHAR DEFAULT 'pending' NOT NULL,
  acted_by VARCHAR,
  created_at VARCHAR NOT NULL,
  updated_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_ai_suggestions_status (project_id, status),
  INDEX idx_ai_suggestions_project (project_id, suggestion_type),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE HYBRID TABLE IF NOT EXISTS audit_log (
  id VARCHAR NOT NULL,
  tenant_id VARCHAR,
  project_id VARCHAR,
  user_id VARCHAR NOT NULL,
  action VARCHAR NOT NULL,
  entity_type VARCHAR NOT NULL,
  entity_id VARCHAR NOT NULL,
  changes_json VARCHAR DEFAULT '{}' NOT NULL,
  ip_address VARCHAR,
  timestamp VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_audit_log_user (user_id, timestamp),
  INDEX idx_audit_log_project (project_id, timestamp)
);

CREATE HYBRID TABLE IF NOT EXISTS audit_logs (
  id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  user_id VARCHAR NOT NULL,
  action VARCHAR NOT NULL,
  entity_type VARCHAR NOT NULL,
  entity_id VARCHAR NOT NULL,
  before_json VARCHAR DEFAULT '{}' NOT NULL,
  after_json VARCHAR DEFAULT '{}' NOT NULL,
  created_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE HYBRID TABLE IF NOT EXISTS bulk_update_jobs (
  id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  target_type VARCHAR NOT NULL CHECK (target_type IN ('member', 'relationship')),
  operation VARCHAR NOT NULL,
  request_json VARCHAR DEFAULT '{}' NOT NULL,
  summary_json VARCHAR DEFAULT '{}' NOT NULL,
  rollback_json VARCHAR DEFAULT '[]' NOT NULL,
  status VARCHAR NOT NULL,
  created_by VARCHAR NOT NULL,
  created_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_bulk_update_jobs_target (project_id, target_type, operation),
  INDEX idx_bulk_update_jobs_project (project_id, created_at),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE HYBRID TABLE IF NOT EXISTS bulk_update_items (
  id VARCHAR NOT NULL,
  job_id VARCHAR NOT NULL,
  target_id VARCHAR NOT NULL,
  target_key VARCHAR NOT NULL,
  property_name VARCHAR NOT NULL,
  old_value VARCHAR DEFAULT '' NOT NULL,
  new_value VARCHAR DEFAULT '' NOT NULL,
  status VARCHAR NOT NULL,
  message VARCHAR DEFAULT '' NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_bulk_update_items_target (target_id, property_name),
  INDEX idx_bulk_update_items_job (job_id),
  FOREIGN KEY (job_id) REFERENCES bulk_update_jobs(id)
);

CREATE HYBRID TABLE IF NOT EXISTS dimensions (
  id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  sheet_name VARCHAR NOT NULL,
  dimension_type VARCHAR NOT NULL,
  dimension_name VARCHAR NOT NULL,
  description VARCHAR DEFAULT '' NOT NULL,
  access_group VARCHAR DEFAULT '' NOT NULL,
  maintenance_group VARCHAR DEFAULT '' NOT NULL,
  inherited_dimension VARCHAR DEFAULT '' NOT NULL,
  sort_order NUMBER(38,0) NOT NULL,
  metadata_json VARCHAR DEFAULT '{}' NOT NULL,
  created_at VARCHAR NOT NULL,
  updated_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_dimensions_project (project_id, sort_order),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE TABLE IF NOT EXISTS project_baselines (
  id VARCHAR(134217728) NOT NULL,
  project_id VARCHAR(134217728) NOT NULL,
  name VARCHAR(134217728) NOT NULL,
  source_type VARCHAR(134217728) NOT NULL CHECK (source_type IN ('xml', 'snapshot', 'json', 'manual')),
  source_file_name VARCHAR(134217728) DEFAULT '' NOT NULL,
  baseline_json VARCHAR(134217728) NOT NULL,
  created_by VARCHAR(134217728) NOT NULL,
  created_at VARCHAR(134217728) NOT NULL,
  PRIMARY KEY (id)
);

CREATE HYBRID TABLE IF NOT EXISTS metadata_diff_runs (
  id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  baseline_id VARCHAR NOT NULL,
  status VARCHAR NOT NULL,
  summary_json VARCHAR DEFAULT '{}' NOT NULL,
  created_by VARCHAR NOT NULL,
  created_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_metadata_diff_runs_baseline (baseline_id),
  INDEX idx_metadata_diff_runs_project (project_id, created_at),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE HYBRID TABLE IF NOT EXISTS change_sets (
  id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  baseline_id VARCHAR,
  diff_run_id VARCHAR,
  dimension_id VARCHAR,
  is_edit_proposal NUMBER(38,0) DEFAULT 0 NOT NULL,
  name VARCHAR NOT NULL,
  description VARCHAR DEFAULT '' NOT NULL,
  status VARCHAR NOT NULL CHECK (status IN ('draft', 'validated', 'approved', 'exported', 'rejected')),
  target_environment VARCHAR DEFAULT '' NOT NULL,
  created_by VARCHAR NOT NULL,
  created_at VARCHAR NOT NULL,
  updated_at VARCHAR NOT NULL,
  request_status VARCHAR,
  submitted_at VARCHAR,
  decided_by VARCHAR,
  decided_at VARCHAR,
  decision_comment VARCHAR,
  PRIMARY KEY (id),
  INDEX idx_change_sets_diff_run (diff_run_id),
  INDEX idx_change_sets_project (project_id, created_at),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE HYBRID TABLE IF NOT EXISTS change_request_items (
  id VARCHAR NOT NULL,
  change_set_id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  dimension_id VARCHAR DEFAULT '' NOT NULL,
  action VARCHAR NOT NULL,
  label VARCHAR DEFAULT '' NOT NULL,
  mode VARCHAR DEFAULT 'in_place' NOT NULL,
  status VARCHAR DEFAULT 'pending' NOT NULL,
  payload_json VARCHAR DEFAULT '{}' NOT NULL,
  created_by VARCHAR NOT NULL,
  created_at VARCHAR NOT NULL,
  updated_at VARCHAR NOT NULL,
  decided_by VARCHAR,
  decided_at VARCHAR,
  decision_comment VARCHAR DEFAULT '' NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_change_request_items_set (change_set_id, status),
  FOREIGN KEY (project_id) REFERENCES projects(id),
  FOREIGN KEY (change_set_id) REFERENCES change_sets(id)
);

CREATE TABLE IF NOT EXISTS change_request_payloads (
  id VARCHAR(134217728) NOT NULL,
  item_id VARCHAR(134217728) NOT NULL,
  data VARCHAR(134217728) NOT NULL,
  created_at VARCHAR(134217728) NOT NULL,
  PRIMARY KEY (id)
);

CREATE HYBRID TABLE IF NOT EXISTS change_request_rows (
  id VARCHAR NOT NULL,
  change_set_id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  dimension_id VARCHAR NOT NULL,
  kind VARCHAR NOT NULL,
  entity_id VARCHAR NOT NULL,
  operation VARCHAR NOT NULL,
  label VARCHAR DEFAULT '' NOT NULL,
  before_json VARCHAR,
  status VARCHAR DEFAULT 'pending' NOT NULL,
  created_by VARCHAR NOT NULL,
  created_at VARCHAR NOT NULL,
  updated_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_change_request_rows_dimension (dimension_id, status),
  INDEX idx_change_request_rows_entity (entity_id, status),
  INDEX idx_change_request_rows_set (change_set_id, status),
  FOREIGN KEY (project_id) REFERENCES projects(id),
  FOREIGN KEY (change_set_id) REFERENCES change_sets(id)
);

CREATE HYBRID TABLE IF NOT EXISTS change_request_row_items (
  row_id VARCHAR NOT NULL,
  item_id VARCHAR NOT NULL,
  PRIMARY KEY (row_id, item_id),
  INDEX idx_change_request_row_items_item (item_id),
  FOREIGN KEY (item_id) REFERENCES change_request_items(id),
  FOREIGN KEY (row_id) REFERENCES change_request_rows(id)
);

CREATE HYBRID TABLE IF NOT EXISTS change_set_approvals (
  id VARCHAR NOT NULL,
  change_set_id VARCHAR NOT NULL,
  action VARCHAR NOT NULL CHECK (action IN ('approve', 'reject', 'comment')),
  comment VARCHAR DEFAULT '' NOT NULL,
  created_by VARCHAR NOT NULL,
  created_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_change_set_approvals_change_set (change_set_id, created_at),
  FOREIGN KEY (change_set_id) REFERENCES change_sets(id)
);

CREATE HYBRID TABLE IF NOT EXISTS metadata_diff_items (
  id VARCHAR NOT NULL,
  diff_run_id VARCHAR NOT NULL,
  dimension_type VARCHAR NOT NULL,
  dimension_name VARCHAR NOT NULL,
  target_type VARCHAR NOT NULL CHECK (target_type IN ('dimension', 'member', 'relationship', 'property')),
  change_type VARCHAR NOT NULL CHECK (change_type IN ('add', 'update', 'delete', 'move', 'copy', 'unchanged', 'warning')),
  severity VARCHAR NOT NULL CHECK (severity IN ('info', 'warning', 'error')),
  object_key VARCHAR NOT NULL,
  parent_key VARCHAR,
  child_key VARCHAR,
  property_name VARCHAR,
  old_value VARCHAR,
  new_value VARCHAR,
  details_json VARCHAR DEFAULT '{}' NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_metadata_diff_items_change (diff_run_id, change_type, target_type),
  INDEX idx_metadata_diff_items_run (diff_run_id),
  FOREIGN KEY (diff_run_id) REFERENCES metadata_diff_runs(id)
);

CREATE HYBRID TABLE IF NOT EXISTS change_set_items (
  id VARCHAR NOT NULL,
  change_set_id VARCHAR NOT NULL,
  diff_item_id VARCHAR,
  item_type VARCHAR NOT NULL,
  change_type VARCHAR NOT NULL CHECK (change_type IN ('add', 'update', 'delete', 'move', 'copy', 'unchanged', 'warning')),
  severity VARCHAR NOT NULL CHECK (severity IN ('info', 'warning', 'error')),
  dimension_type VARCHAR NOT NULL,
  object_key VARCHAR NOT NULL,
  property_name VARCHAR,
  old_value VARCHAR,
  new_value VARCHAR,
  details_json VARCHAR DEFAULT '{}' NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_change_set_items_change_set (change_set_id),
  FOREIGN KEY (change_set_id) REFERENCES change_sets(id)
);

CREATE HYBRID TABLE IF NOT EXISTS collaboration_comments (
  id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  dimension_id VARCHAR NOT NULL,
  member_key VARCHAR,
  content VARCHAR NOT NULL,
  author_id VARCHAR NOT NULL,
  author_name VARCHAR DEFAULT '' NOT NULL,
  mentions_json VARCHAR DEFAULT '[]' NOT NULL,
  parent_comment_id VARCHAR,
  created_at VARCHAR NOT NULL,
  updated_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_comments_project (project_id, dimension_id),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE HYBRID TABLE IF NOT EXISTS connector_definitions (
  id VARCHAR NOT NULL,
  name VARCHAR NOT NULL,
  connector_type VARCHAR NOT NULL,
  connection_config_json VARCHAR DEFAULT '{}' NOT NULL,
  extraction_config_json VARCHAR DEFAULT '{}' NOT NULL,
  is_active NUMBER(38,0) DEFAULT 1 NOT NULL,
  last_tested_at VARCHAR,
  created_by VARCHAR NOT NULL,
  created_at VARCHAR NOT NULL,
  updated_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_connector_definitions_active (is_active)
);

CREATE HYBRID TABLE IF NOT EXISTS cross_dimension_mappings (
  id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  source_dimension_type VARCHAR NOT NULL,
  source_member_key VARCHAR NOT NULL,
  target_dimension_type VARCHAR NOT NULL,
  target_member_key VARCHAR NOT NULL,
  mapping_type VARCHAR NOT NULL,
  created_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_cross_dim_mappings_target (project_id, target_member_key),
  INDEX idx_cross_dim_mappings_project (project_id, source_dimension_type),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE HYBRID TABLE IF NOT EXISTS cross_dimension_rules (
  id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  name VARCHAR NOT NULL,
  source_dimension_type VARCHAR NOT NULL,
  target_dimension_type VARCHAR NOT NULL,
  rule_type VARCHAR NOT NULL,
  rule_config_json VARCHAR DEFAULT '{}' NOT NULL,
  severity VARCHAR DEFAULT 'warning' NOT NULL,
  is_active NUMBER(38,0) DEFAULT 1 NOT NULL,
  created_by VARCHAR NOT NULL,
  created_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_cross_dim_rules_project (project_id),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE HYBRID TABLE IF NOT EXISTS environments (
  id VARCHAR NOT NULL,
  name VARCHAR NOT NULL,
  type VARCHAR DEFAULT 'onestream' NOT NULL,
  base_url VARCHAR DEFAULT '' NOT NULL,
  client_id VARCHAR DEFAULT '' NOT NULL,
  client_secret VARCHAR DEFAULT '' NOT NULL,
  tenant_id VARCHAR DEFAULT '' NOT NULL,
  app_name VARCHAR DEFAULT '' NOT NULL,
  azure_ad_scope VARCHAR DEFAULT '' NOT NULL,
  blob_container_sas_url VARCHAR DEFAULT '' NOT NULL,
  load_sequence_name VARCHAR DEFAULT '' NOT NULL,
  extract_sequence_name VARCHAR DEFAULT '' NOT NULL,
  auth_mode VARCHAR DEFAULT 'pat' NOT NULL,
  api_base_url VARCHAR DEFAULT '' NOT NULL,
  personal_access_token VARCHAR DEFAULT '' NOT NULL,
  pat_expires_at VARCHAR DEFAULT '' NOT NULL,
  adapter_name VARCHAR DEFAULT '' NOT NULL,
  is_active NUMBER(38,0) DEFAULT 1 NOT NULL,
  created_by VARCHAR NOT NULL,
  created_at VARCHAR NOT NULL,
  updated_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_environments_active (is_active)
);

CREATE TABLE IF NOT EXISTS deployment_history (
  id VARCHAR(134217728) NOT NULL,
  environment_id VARCHAR(134217728) NOT NULL,
  project_id VARCHAR(134217728) NOT NULL,
  change_set_id VARCHAR(134217728),
  status VARCHAR(134217728) NOT NULL,
  xml_payload VARCHAR(134217728) DEFAULT '' NOT NULL,
  comment VARCHAR(134217728) DEFAULT '' NOT NULL,
  initiated_by VARCHAR(134217728) NOT NULL,
  created_at VARCHAR(134217728) NOT NULL,
  completed_at VARCHAR(134217728),
  PRIMARY KEY (id)
);

CREATE HYBRID TABLE IF NOT EXISTS deployment_dimension_results (
  id VARCHAR NOT NULL,
  deployment_id VARCHAR NOT NULL,
  dimension_type VARCHAR NOT NULL,
  dimension_name VARCHAR NOT NULL,
  status VARCHAR NOT NULL,
  message VARCHAR DEFAULT '' NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_deployment_dim_results (deployment_id)
);

CREATE HYBRID TABLE IF NOT EXISTS dimension_members (
  id VARCHAR NOT NULL,
  dimension_id VARCHAR NOT NULL,
  member_key VARCHAR DEFAULT '' NOT NULL,
  description VARCHAR DEFAULT '' NOT NULL,
  properties_json VARCHAR DEFAULT '{}' NOT NULL,
  row_order NUMBER(38,0) NOT NULL,
  source_row_number NUMBER(38,0) NOT NULL,
  is_active NUMBER(38,0) DEFAULT 1 NOT NULL,
  approval_status VARCHAR DEFAULT 'approved' NOT NULL,
  created_at VARCHAR NOT NULL,
  updated_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_members_key (dimension_id, member_key),
  INDEX idx_members_dimension (dimension_id, row_order),
  FOREIGN KEY (dimension_id) REFERENCES dimensions(id)
);

CREATE HYBRID TABLE IF NOT EXISTS dimension_relationships (
  id VARCHAR NOT NULL,
  dimension_id VARCHAR NOT NULL,
  parent_key VARCHAR DEFAULT '' NOT NULL,
  child_key VARCHAR DEFAULT '' NOT NULL,
  original_parent_key VARCHAR,
  aggregation_weight FLOAT,
  percent_consol FLOAT,
  percent_ownership FLOAT,
  ownership_type VARCHAR DEFAULT '' NOT NULL,
  properties_json VARCHAR DEFAULT '{}' NOT NULL,
  operation VARCHAR,
  operation_source VARCHAR,
  operation_notes VARCHAR,
  row_order NUMBER(38,0) NOT NULL,
  source_row_number NUMBER(38,0) NOT NULL,
  approval_status VARCHAR DEFAULT 'approved' NOT NULL,
  created_at VARCHAR NOT NULL,
  updated_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_relationships_parent_child (dimension_id, parent_key, child_key),
  INDEX idx_relationships_dimension (dimension_id, row_order),
  FOREIGN KEY (dimension_id) REFERENCES dimensions(id)
);

CREATE HYBRID TABLE IF NOT EXISTS edit_locks (
  id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  dimension_id VARCHAR NOT NULL,
  user_id VARCHAR NOT NULL,
  acquired_at VARCHAR NOT NULL,
  expires_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_edit_locks_project (project_id, dimension_id),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE HYBRID TABLE IF NOT EXISTS environment_overrides (
  id VARCHAR NOT NULL,
  environment_id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  dimension_type VARCHAR NOT NULL,
  member_key VARCHAR NOT NULL,
  property_name VARCHAR NOT NULL,
  override_value VARCHAR DEFAULT '' NOT NULL,
  reason VARCHAR DEFAULT '' NOT NULL,
  created_by VARCHAR NOT NULL,
  created_at VARCHAR NOT NULL,
  updated_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_env_overrides_project (project_id, dimension_type),
  INDEX idx_env_overrides_env (environment_id, project_id),
  FOREIGN KEY (project_id) REFERENCES projects(id),
  FOREIGN KEY (environment_id) REFERENCES environments(id)
);

CREATE HYBRID TABLE IF NOT EXISTS environment_sync_status (
  id VARCHAR NOT NULL,
  environment_id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  dimension_type VARCHAR NOT NULL,
  last_deployed_at VARCHAR,
  local_version_hash VARCHAR DEFAULT '' NOT NULL,
  sync_status VARCHAR DEFAULT 'unknown' NOT NULL,
  checked_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_env_sync_status_project (project_id, dimension_type),
  INDEX idx_env_sync_status_env (environment_id, project_id),
  CONSTRAINT uq_environment_sync_status_1 UNIQUE (environment_id, project_id, dimension_type),
  FOREIGN KEY (project_id) REFERENCES projects(id),
  FOREIGN KEY (environment_id) REFERENCES environments(id)
);

CREATE HYBRID TABLE IF NOT EXISTS export_jobs (
  id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  export_type VARCHAR NOT NULL,
  status VARCHAR NOT NULL,
  file_url VARCHAR DEFAULT '' NOT NULL,
  validation_summary_json VARCHAR DEFAULT '{}' NOT NULL,
  created_at VARCHAR NOT NULL,
  completed_at VARCHAR,
  PRIMARY KEY (id),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE TABLE IF NOT EXISTS generated_documents (
  id VARCHAR(134217728) NOT NULL,
  project_id VARCHAR(134217728) NOT NULL,
  title VARCHAR(134217728) NOT NULL,
  format VARCHAR(134217728) DEFAULT 'markdown' NOT NULL,
  content VARCHAR(134217728) DEFAULT '' NOT NULL,
  snapshot_id VARCHAR(134217728),
  generated_by VARCHAR(134217728) NOT NULL,
  generated_at VARCHAR(134217728) NOT NULL,
  PRIMARY KEY (id)
);

CREATE TABLE IF NOT EXISTS impact_analyses (
  id VARCHAR(134217728) NOT NULL,
  project_id VARCHAR(134217728) NOT NULL,
  change_set_id VARCHAR(134217728),
  analysis_type VARCHAR(134217728) NOT NULL,
  scope_json VARCHAR(134217728) NOT NULL,
  environment_id VARCHAR(134217728),
  results_json VARCHAR(134217728) NOT NULL,
  severity VARCHAR(134217728) NOT NULL,
  summary VARCHAR(134217728) NOT NULL,
  created_by VARCHAR(134217728) NOT NULL,
  created_at VARCHAR(134217728) NOT NULL,
  PRIMARY KEY (id)
);

CREATE HYBRID TABLE IF NOT EXISTS scheduled_jobs (
  id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  name VARCHAR NOT NULL,
  trigger_type VARCHAR NOT NULL,
  trigger_config_json VARCHAR DEFAULT '{}' NOT NULL,
  action_type VARCHAR NOT NULL,
  action_config_json VARCHAR DEFAULT '{}' NOT NULL,
  status VARCHAR DEFAULT 'active' NOT NULL,
  last_run_at VARCHAR,
  next_run_at VARCHAR,
  created_by VARCHAR NOT NULL,
  created_at VARCHAR NOT NULL,
  updated_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_scheduled_jobs_project (project_id, status),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE TABLE IF NOT EXISTS job_executions (
  id VARCHAR(134217728) NOT NULL,
  job_id VARCHAR(134217728) NOT NULL,
  status VARCHAR(134217728) DEFAULT 'pending' NOT NULL,
  started_at VARCHAR(134217728) NOT NULL,
  completed_at VARCHAR(134217728),
  result_json VARCHAR(134217728),
  error_message VARCHAR(134217728),
  PRIMARY KEY (id)
);

CREATE HYBRID TABLE IF NOT EXISTS mapping_rules (
  id VARCHAR NOT NULL,
  connector_id VARCHAR NOT NULL,
  name VARCHAR NOT NULL,
  source_entity VARCHAR NOT NULL,
  target_dimension_type VARCHAR NOT NULL,
  field_mappings_json VARCHAR DEFAULT '[]' NOT NULL,
  hierarchy_rules_json VARCHAR,
  filter_rules_json VARCHAR DEFAULT '[]' NOT NULL,
  conflict_resolution VARCHAR DEFAULT 'source_wins' NOT NULL,
  is_active NUMBER(38,0) DEFAULT 1 NOT NULL,
  created_by VARCHAR NOT NULL,
  created_at VARCHAR NOT NULL,
  updated_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_mapping_rules_connector (connector_id),
  FOREIGN KEY (connector_id) REFERENCES connector_definitions(id)
);

CREATE HYBRID TABLE IF NOT EXISTS member_source_registry (
  id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  dimension_type VARCHAR NOT NULL,
  member_key VARCHAR NOT NULL,
  source_system VARCHAR NOT NULL,
  source_id VARCHAR,
  last_synced_at VARCHAR,
  created_at VARCHAR NOT NULL,
  updated_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_member_source_project (project_id, dimension_type),
  CONSTRAINT uq_member_source_registry_1 UNIQUE (project_id, dimension_type, member_key),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE HYBRID TABLE IF NOT EXISTS metadata_health_snapshots (
  id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  dimension_type VARCHAR NOT NULL,
  quality_score FLOAT DEFAULT 0 NOT NULL,
  completeness_score FLOAT DEFAULT 0 NOT NULL,
  naming_score FLOAT DEFAULT 0 NOT NULL,
  validation_error_count NUMBER(38,0) DEFAULT 0 NOT NULL,
  validation_warning_count NUMBER(38,0) DEFAULT 0 NOT NULL,
  member_count NUMBER(38,0) DEFAULT 0 NOT NULL,
  orphan_count NUMBER(38,0) DEFAULT 0 NOT NULL,
  captured_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_health_snapshots_project (project_id, dimension_type, captured_at),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE HYBRID TABLE IF NOT EXISTS migration_projects (
  id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  name VARCHAR NOT NULL,
  source_type VARCHAR NOT NULL,
  status VARCHAR DEFAULT 'draft' NOT NULL,
  source_config_json VARCHAR DEFAULT '{}' NOT NULL,
  progress_json VARCHAR DEFAULT '{}' NOT NULL,
  created_by VARCHAR NOT NULL,
  created_at VARCHAR NOT NULL,
  updated_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_migration_projects (project_id),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE TABLE IF NOT EXISTS onestream_fingerprints (
  environment_id VARCHAR(134217728) NOT NULL,
  dimension_name VARCHAR(134217728) NOT NULL,
  part_no NUMBER(38,0) NOT NULL,
  data VARCHAR(134217728) NOT NULL,
  member_count NUMBER(38,0) DEFAULT 0 NOT NULL,
  captured_at VARCHAR(134217728) NOT NULL,
  PRIMARY KEY (environment_id, dimension_name, part_no)
);

CREATE HYBRID TABLE IF NOT EXISTS onestream_jobs (
  id VARCHAR NOT NULL,
  kind VARCHAR NOT NULL,
  environment_id VARCHAR NOT NULL,
  project_id VARCHAR,
  status VARCHAR NOT NULL,
  message VARCHAR DEFAULT '' NOT NULL,
  progress_json VARCHAR DEFAULT '{}' NOT NULL,
  params_json VARCHAR DEFAULT '{}' NOT NULL,
  checkpoint_json VARCHAR DEFAULT '{}' NOT NULL,
  result_json VARCHAR,
  error VARCHAR,
  created_by VARCHAR NOT NULL,
  created_at VARCHAR NOT NULL,
  updated_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_onestream_jobs_env (environment_id, status)
);

CREATE HYBRID TABLE IF NOT EXISTS project_members (
  id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  user_id VARCHAR NOT NULL,
  role VARCHAR DEFAULT 'viewer' NOT NULL,
  granted_by VARCHAR NOT NULL,
  granted_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_project_members_user (user_id),
  INDEX idx_project_members_project (project_id),
  CONSTRAINT uq_project_members_1 UNIQUE (project_id, user_id)
);

CREATE HYBRID TABLE IF NOT EXISTS users (
  id VARCHAR NOT NULL,
  email VARCHAR NOT NULL,
  display_name VARCHAR NOT NULL,
  password_hash VARCHAR,
  auth_provider VARCHAR DEFAULT 'local' NOT NULL,
  auth_provider_id VARCHAR,
  avatar_url VARCHAR,
  role VARCHAR DEFAULT 'viewer' NOT NULL,
  is_active NUMBER(38,0) DEFAULT 1 NOT NULL,
  last_login_at VARCHAR,
  created_at VARCHAR NOT NULL,
  updated_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_users_provider (auth_provider, auth_provider_id),
  INDEX idx_users_email (email),
  CONSTRAINT uq_users_1 UNIQUE (email)
);

CREATE HYBRID TABLE IF NOT EXISTS project_permissions (
  id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  user_id VARCHAR NOT NULL,
  role VARCHAR DEFAULT 'viewer' NOT NULL,
  granted_by VARCHAR,
  granted_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_project_permissions_user (user_id),
  INDEX idx_project_permissions_project (project_id),
  CONSTRAINT uq_project_permissions_1 UNIQUE (project_id, user_id),
  FOREIGN KEY (user_id) REFERENCES users(id),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE HYBRID TABLE IF NOT EXISTS project_query_sessions (
  id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  user_id VARCHAR NOT NULL,
  legacy_id VARCHAR,
  title VARCHAR DEFAULT 'New Query Session' NOT NULL,
  created_at VARCHAR NOT NULL,
  updated_at VARCHAR NOT NULL,
  expires_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_project_query_sessions_expiry (expires_at),
  INDEX idx_project_query_sessions_owner (project_id, user_id, updated_at),
  INDEX idx_project_query_session_legacy (project_id, user_id, legacy_id),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE TABLE IF NOT EXISTS project_query_entries (
  id VARCHAR(134217728) NOT NULL,
  session_id VARCHAR(134217728) NOT NULL,
  question VARCHAR(134217728) NOT NULL,
  result_json VARCHAR(134217728) DEFAULT '{}' NOT NULL,
  created_at VARCHAR(134217728) NOT NULL,
  PRIMARY KEY (id)
);

CREATE HYBRID TABLE IF NOT EXISTS project_query_entry_rows (
  id VARCHAR NOT NULL,
  entry_id VARCHAR NOT NULL,
  row_order NUMBER(38,0) NOT NULL,
  row_json VARCHAR DEFAULT '{}' NOT NULL,
  search_text VARCHAR DEFAULT '' NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_project_query_entry_rows_entry (entry_id, row_order)
);

CREATE HYBRID TABLE IF NOT EXISTS project_query_playbook_runs (
  id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  user_id VARCHAR NOT NULL,
  session_id VARCHAR,
  playbook_id VARCHAR NOT NULL,
  definition_version NUMBER(38,0) NOT NULL,
  status VARCHAR NOT NULL,
  scope_json VARCHAR DEFAULT '[]' NOT NULL,
  created_at VARCHAR NOT NULL,
  updated_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_project_query_playbook_runs_owner (project_id, user_id, updated_at),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE HYBRID TABLE IF NOT EXISTS project_query_playbook_steps (
  id VARCHAR NOT NULL,
  run_id VARCHAR NOT NULL,
  step_id VARCHAR NOT NULL,
  step_order NUMBER(38,0) NOT NULL,
  label VARCHAR NOT NULL,
  status VARCHAR NOT NULL,
  result_json VARCHAR,
  created_at VARCHAR NOT NULL,
  updated_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_project_query_playbook_steps_run (run_id, step_order),
  CONSTRAINT uq_project_query_playbook_steps_1 UNIQUE (run_id, step_id),
  FOREIGN KEY (run_id) REFERENCES project_query_playbook_runs(id)
);

CREATE HYBRID TABLE IF NOT EXISTS project_query_templates (
  id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  user_id VARCHAR NOT NULL,
  name VARCHAR NOT NULL,
  category VARCHAR DEFAULT 'General' NOT NULL,
  question VARCHAR NOT NULL,
  parameters_json VARCHAR DEFAULT '[]' NOT NULL,
  scope_json VARCHAR DEFAULT '[]' NOT NULL,
  last_run_at VARCHAR,
  created_at VARCHAR NOT NULL,
  updated_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_project_query_templates_owner (project_id, user_id, updated_at),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE TABLE IF NOT EXISTS project_snapshots (
  id VARCHAR(134217728) NOT NULL,
  project_id VARCHAR(134217728) NOT NULL,
  name VARCHAR(134217728) NOT NULL,
  description VARCHAR(134217728) DEFAULT '' NOT NULL,
  snapshot_json VARCHAR(134217728) NOT NULL,
  created_by VARCHAR(134217728) NOT NULL,
  created_at VARCHAR(134217728) NOT NULL,
  PRIMARY KEY (id)
);

CREATE HYBRID TABLE IF NOT EXISTS project_validation_overrides (
  id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  rule_code VARCHAR NOT NULL,
  severity VARCHAR DEFAULT 'off' NOT NULL,
  updated_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  CONSTRAINT uq_project_validation_overrides_1 UNIQUE (project_id, rule_code),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE TABLE IF NOT EXISTS project_versions (
  id VARCHAR(134217728) NOT NULL,
  project_id VARCHAR(134217728) NOT NULL,
  version_number NUMBER(38,0) NOT NULL,
  version_label VARCHAR(134217728) NOT NULL,
  source_file_name VARCHAR(134217728) DEFAULT '' NOT NULL,
  seeded_at VARCHAR(134217728) NOT NULL,
  created_by VARCHAR(134217728) DEFAULT 'local-admin' NOT NULL,
  summary_json VARCHAR(134217728) DEFAULT '{}' NOT NULL,
  snapshot_json VARCHAR(134217728) DEFAULT '{}' NOT NULL,
  description VARCHAR(134217728) DEFAULT '' NOT NULL,
  PRIMARY KEY (id),
  CONSTRAINT uq_project_versions_1 UNIQUE (project_id, version_number)
);

CREATE HYBRID TABLE IF NOT EXISTS promotion_pipelines (
  id VARCHAR NOT NULL,
  name VARCHAR NOT NULL,
  stages_json VARCHAR DEFAULT '[]' NOT NULL,
  is_active NUMBER(38,0) DEFAULT 1 NOT NULL,
  created_by VARCHAR NOT NULL,
  created_at VARCHAR NOT NULL,
  updated_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_promotion_pipelines_active (is_active)
);

CREATE HYBRID TABLE IF NOT EXISTS promotion_history (
  id VARCHAR NOT NULL,
  pipeline_id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  from_environment_id VARCHAR NOT NULL,
  to_environment_id VARCHAR NOT NULL,
  deployment_id VARCHAR,
  status VARCHAR DEFAULT 'pending' NOT NULL,
  promoted_by VARCHAR NOT NULL,
  promoted_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_promotion_history_project (project_id, promoted_at),
  INDEX idx_promotion_history_pipeline (pipeline_id, promoted_at),
  FOREIGN KEY (to_environment_id) REFERENCES environments(id),
  FOREIGN KEY (from_environment_id) REFERENCES environments(id),
  FOREIGN KEY (project_id) REFERENCES projects(id),
  FOREIGN KEY (pipeline_id) REFERENCES promotion_pipelines(id)
);

CREATE HYBRID TABLE IF NOT EXISTS property_default_catalog (
  id VARCHAR NOT NULL,
  dimension_type VARCHAR NOT NULL,
  target_level VARCHAR NOT NULL CHECK (target_level IN ('dimension', 'member', 'relationship')),
  property_name VARCHAR NOT NULL,
  xml_name VARCHAR NOT NULL,
  default_value VARCHAR DEFAULT '' NOT NULL,
  enabled NUMBER(38,0) DEFAULT 1 NOT NULL,
  updated_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_property_default_catalog_type (dimension_type, target_level),
  CONSTRAINT uq_property_default_catalog_1 UNIQUE (dimension_type, target_level, property_name)
);

CREATE HYBRID TABLE IF NOT EXISTS property_default_overrides (
  id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  dimension_type VARCHAR NOT NULL,
  target_level VARCHAR NOT NULL CHECK (target_level IN ('dimension', 'member', 'relationship')),
  property_name VARCHAR NOT NULL,
  xml_name VARCHAR NOT NULL,
  default_value VARCHAR DEFAULT '' NOT NULL,
  enabled NUMBER(38,0) DEFAULT 1 NOT NULL,
  updated_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_property_default_overrides_project (project_id, dimension_type),
  CONSTRAINT uq_property_default_overrides_1 UNIQUE (project_id, dimension_type, target_level, property_name),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE HYBRID TABLE IF NOT EXISTS property_default_profiles (
  id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  name VARCHAR NOT NULL,
  source_file_name VARCHAR DEFAULT '' NOT NULL,
  source_xml_hash VARCHAR DEFAULT '' NOT NULL,
  is_active NUMBER(38,0) DEFAULT 0 NOT NULL,
  created_by VARCHAR DEFAULT 'local-admin' NOT NULL,
  created_at VARCHAR NOT NULL,
  updated_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_property_default_profiles_project (project_id, is_active),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE HYBRID TABLE IF NOT EXISTS property_default_values (
  id VARCHAR NOT NULL,
  profile_id VARCHAR NOT NULL,
  dimension_type VARCHAR NOT NULL,
  target_level VARCHAR NOT NULL CHECK (target_level IN ('dimension', 'member', 'relationship')),
  property_name VARCHAR NOT NULL,
  xml_name VARCHAR NOT NULL,
  default_value VARCHAR DEFAULT '' NOT NULL,
  enabled NUMBER(38,0) DEFAULT 1 NOT NULL,
  confidence FLOAT DEFAULT 0 NOT NULL,
  sample_count NUMBER(38,0) DEFAULT 0 NOT NULL,
  non_blank_count NUMBER(38,0) DEFAULT 0 NOT NULL,
  distinct_count NUMBER(38,0) DEFAULT 0 NOT NULL,
  source_dimension_names_json VARCHAR DEFAULT '[]' NOT NULL,
  updated_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_property_default_values_profile (profile_id, dimension_type),
  CONSTRAINT uq_property_default_values_1 UNIQUE (profile_id, dimension_type, target_level, property_name),
  FOREIGN KEY (profile_id) REFERENCES property_default_profiles(id)
);

CREATE HYBRID TABLE IF NOT EXISTS quality_gates (
  id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  name VARCHAR NOT NULL,
  threshold FLOAT DEFAULT 70 NOT NULL,
  scope VARCHAR DEFAULT 'project' NOT NULL,
  action VARCHAR DEFAULT 'warn' NOT NULL,
  is_active NUMBER(38,0) DEFAULT 1 NOT NULL,
  created_by VARCHAR NOT NULL,
  created_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_quality_gates_project (project_id),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE HYBRID TABLE IF NOT EXISTS quality_rules (
  id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  name VARCHAR NOT NULL,
  category VARCHAR NOT NULL,
  weight FLOAT DEFAULT 1.0 NOT NULL,
  config_json VARCHAR DEFAULT '{}' NOT NULL,
  is_active NUMBER(38,0) DEFAULT 1 NOT NULL,
  created_by VARCHAR NOT NULL,
  created_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_quality_rules_project (project_id, category),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE TABLE IF NOT EXISTS release_packages (
  id VARCHAR(134217728) NOT NULL,
  change_set_id VARCHAR(134217728) NOT NULL,
  package_name VARCHAR(134217728) NOT NULL,
  package_path VARCHAR(134217728) NOT NULL,
  manifest_json VARCHAR(134217728) DEFAULT '{}' NOT NULL,
  created_by VARCHAR(134217728) NOT NULL,
  created_at VARCHAR(134217728) NOT NULL,
  PRIMARY KEY (id)
);

CREATE HYBRID TABLE IF NOT EXISTS report_definitions (
  id VARCHAR NOT NULL,
  name VARCHAR NOT NULL,
  report_type VARCHAR NOT NULL,
  config_json VARCHAR DEFAULT '{}' NOT NULL,
  schedule_cron VARCHAR,
  format VARCHAR DEFAULT 'json' NOT NULL,
  recipients_json VARCHAR DEFAULT '[]' NOT NULL,
  created_by VARCHAR NOT NULL,
  created_at VARCHAR NOT NULL,
  updated_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_report_definitions_type (report_type)
);

CREATE TABLE IF NOT EXISTS report_runs (
  id VARCHAR(134217728) NOT NULL,
  definition_id VARCHAR(134217728) NOT NULL,
  status VARCHAR(134217728) DEFAULT 'pending' NOT NULL,
  output_data_json VARCHAR(134217728),
  generated_at VARCHAR(134217728) NOT NULL,
  PRIMARY KEY (id)
);

CREATE HYBRID TABLE IF NOT EXISTS retention_policies (
  id VARCHAR NOT NULL,
  tenant_id VARCHAR,
  entity_type VARCHAR NOT NULL,
  retention_days NUMBER(38,0) DEFAULT 365 NOT NULL,
  is_active NUMBER(38,0) DEFAULT 1 NOT NULL,
  created_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_retention_policies (tenant_id, entity_type)
);

CREATE HYBRID TABLE IF NOT EXISTS schema_migrations (
  id VARCHAR NOT NULL,
  description VARCHAR,
  applied_at VARCHAR NOT NULL,
  PRIMARY KEY (id)
);

CREATE HYBRID TABLE IF NOT EXISTS sessions (
  id VARCHAR NOT NULL,
  user_id VARCHAR NOT NULL,
  refresh_token_hash VARCHAR NOT NULL,
  expires_at VARCHAR NOT NULL,
  created_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_sessions_expires (expires_at),
  INDEX idx_sessions_user (user_id),
  FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE HYBRID TABLE IF NOT EXISTS sync_jobs (
  id VARCHAR NOT NULL,
  connector_id VARCHAR NOT NULL,
  mapping_rule_id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  schedule_cron VARCHAR,
  auto_approve NUMBER(38,0) DEFAULT 0 NOT NULL,
  is_active NUMBER(38,0) DEFAULT 1 NOT NULL,
  last_run_at VARCHAR,
  next_run_at VARCHAR,
  created_by VARCHAR NOT NULL,
  created_at VARCHAR NOT NULL,
  updated_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_sync_jobs_project (project_id),
  INDEX idx_sync_jobs_connector (connector_id),
  FOREIGN KEY (project_id) REFERENCES projects(id),
  FOREIGN KEY (mapping_rule_id) REFERENCES mapping_rules(id),
  FOREIGN KEY (connector_id) REFERENCES connector_definitions(id)
);

CREATE TABLE IF NOT EXISTS sync_queue (
  id VARCHAR(134217728) NOT NULL,
  project_id VARCHAR(134217728) NOT NULL,
  operation_type VARCHAR(134217728) NOT NULL,
  entity_type VARCHAR(134217728) NOT NULL,
  entity_id VARCHAR(134217728) NOT NULL,
  payload_json VARCHAR(134217728) DEFAULT '{}' NOT NULL,
  status VARCHAR(134217728) DEFAULT 'pending' NOT NULL,
  created_at VARCHAR(134217728) NOT NULL,
  synced_at VARCHAR(134217728),
  PRIMARY KEY (id)
);

CREATE HYBRID TABLE IF NOT EXISTS sync_runs (
  id VARCHAR NOT NULL,
  job_id VARCHAR NOT NULL,
  status VARCHAR DEFAULT 'running' NOT NULL,
  source_records_read NUMBER(38,0) DEFAULT 0 NOT NULL,
  members_created NUMBER(38,0) DEFAULT 0 NOT NULL,
  members_updated NUMBER(38,0) DEFAULT 0 NOT NULL,
  members_deleted NUMBER(38,0) DEFAULT 0 NOT NULL,
  relationships_created NUMBER(38,0) DEFAULT 0 NOT NULL,
  relationships_updated NUMBER(38,0) DEFAULT 0 NOT NULL,
  conflicts_detected NUMBER(38,0) DEFAULT 0 NOT NULL,
  conflicts_resolved NUMBER(38,0) DEFAULT 0 NOT NULL,
  error_message VARCHAR,
  started_at VARCHAR NOT NULL,
  completed_at VARCHAR,
  created_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_sync_runs_job (job_id, created_at),
  FOREIGN KEY (job_id) REFERENCES sync_jobs(id)
);

CREATE TABLE IF NOT EXISTS templates (
  id VARCHAR(134217728) NOT NULL,
  name VARCHAR(134217728) NOT NULL,
  description VARCHAR(134217728) DEFAULT '' NOT NULL,
  category VARCHAR(134217728) DEFAULT 'custom' NOT NULL,
  industry VARCHAR(134217728),
  dimension_types_json VARCHAR(134217728) DEFAULT '[]' NOT NULL,
  template_data_json VARCHAR(134217728) DEFAULT '{}' NOT NULL,
  tags_json VARCHAR(134217728) DEFAULT '[]' NOT NULL,
  version VARCHAR(134217728) DEFAULT '1.0.0' NOT NULL,
  is_public NUMBER(38,0) DEFAULT 0 NOT NULL,
  usage_count NUMBER(38,0) DEFAULT 0 NOT NULL,
  created_by VARCHAR(134217728) NOT NULL,
  created_at VARCHAR(134217728) NOT NULL,
  updated_at VARCHAR(134217728) NOT NULL,
  PRIMARY KEY (id)
);

CREATE HYBRID TABLE IF NOT EXISTS template_applications (
  id VARCHAR NOT NULL,
  template_id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  applied_by VARCHAR NOT NULL,
  rename_mapping_json VARCHAR,
  applied_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_template_applications_template (template_id),
  INDEX idx_template_applications_project (project_id),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE HYBRID TABLE IF NOT EXISTS tenants (
  id VARCHAR NOT NULL,
  name VARCHAR NOT NULL,
  slug VARCHAR NOT NULL,
  config_json VARCHAR DEFAULT '{}' NOT NULL,
  status VARCHAR DEFAULT 'active' NOT NULL,
  created_at VARCHAR NOT NULL,
  updated_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_tenants_slug (slug),
  CONSTRAINT uq_tenants_1 UNIQUE (slug)
);

CREATE HYBRID TABLE IF NOT EXISTS validation_issues (
  id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  dimension_id VARCHAR NOT NULL,
  entity_type VARCHAR NOT NULL,
  entity_id VARCHAR NOT NULL,
  severity VARCHAR NOT NULL,
  code VARCHAR NOT NULL,
  message VARCHAR NOT NULL,
  field_name VARCHAR DEFAULT '' NOT NULL,
  row_number NUMBER(38,0),
  created_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_issues_project (project_id, severity),
  FOREIGN KEY (dimension_id) REFERENCES dimensions(id),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE TABLE IF NOT EXISTS validation_snapshots (
  id VARCHAR(134217728) NOT NULL,
  project_id VARCHAR(134217728) NOT NULL,
  project_updated_at VARCHAR(134217728) NOT NULL,
  captured_at VARCHAR(134217728) NOT NULL,
  issue_count NUMBER(38,0) DEFAULT 0 NOT NULL,
  blocking_count NUMBER(38,0) DEFAULT 0 NOT NULL,
  result_json VARCHAR(134217728) DEFAULT '{}' NOT NULL,
  PRIMARY KEY (id)
);

CREATE HYBRID TABLE IF NOT EXISTS validation_waivers (
  id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  issue_id VARCHAR NOT NULL,
  rule_code VARCHAR NOT NULL,
  dimension_id VARCHAR DEFAULT '' NOT NULL,
  member_key VARCHAR DEFAULT '' NOT NULL,
  reason VARCHAR NOT NULL,
  user_id VARCHAR DEFAULT 'local-admin' NOT NULL,
  created_at VARCHAR NOT NULL,
  revoked_at VARCHAR,
  PRIMARY KEY (id),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE HYBRID TABLE IF NOT EXISTS varying_property_values (
  id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  dimension_id VARCHAR NOT NULL,
  target_type VARCHAR NOT NULL CHECK (target_type IN ('dimension', 'member', 'relationship')),
  target_id VARCHAR NOT NULL,
  property_name VARCHAR NOT NULL,
  value VARCHAR DEFAULT '' NOT NULL,
  cube_type VARCHAR DEFAULT '' NOT NULL,
  scenario_type VARCHAR DEFAULT '' NOT NULL,
  time_member VARCHAR DEFAULT '' NOT NULL,
  is_default NUMBER(38,0) DEFAULT 0 NOT NULL,
  source VARCHAR DEFAULT '' NOT NULL,
  metadata_json VARCHAR DEFAULT '{}' NOT NULL,
  created_at VARCHAR NOT NULL,
  updated_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  CONSTRAINT uq_varying_property_values_1 UNIQUE (project_id, target_type, target_id, property_name, cube_type, scenario_type, time_member),
  INDEX idx_varying_properties_property_name (property_name),
  INDEX idx_varying_properties_target (target_type, target_id),
  INDEX idx_varying_properties_dimension (dimension_id),
  INDEX idx_varying_properties_project (project_id),
  FOREIGN KEY (dimension_id) REFERENCES dimensions(id),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE HYBRID TABLE IF NOT EXISTS vcs_branches (
  id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  name VARCHAR NOT NULL,
  status VARCHAR DEFAULT 'active' NOT NULL,
  head_commit_id VARCHAR,
  base_branch_id VARCHAR,
  created_by VARCHAR NOT NULL,
  created_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_vcs_branches_project (project_id, status),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE TABLE IF NOT EXISTS vcs_commits (
  id VARCHAR(134217728) NOT NULL,
  project_id VARCHAR(134217728) NOT NULL,
  branch_id VARCHAR(134217728) NOT NULL,
  message VARCHAR(134217728) NOT NULL,
  snapshot_data_json VARCHAR(134217728) DEFAULT '{}' NOT NULL,
  parent_commit_id VARCHAR(134217728),
  created_by VARCHAR(134217728) NOT NULL,
  created_at VARCHAR(134217728) NOT NULL,
  PRIMARY KEY (id)
);

CREATE HYBRID TABLE IF NOT EXISTS vcs_tags (
  id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  name VARCHAR NOT NULL,
  commit_id VARCHAR NOT NULL,
  description VARCHAR DEFAULT '' NOT NULL,
  created_by VARCHAR NOT NULL,
  created_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_vcs_tags_project (project_id),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE HYBRID TABLE IF NOT EXISTS webhook_subscriptions (
  id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  url VARCHAR NOT NULL,
  events_json VARCHAR DEFAULT '[]' NOT NULL,
  secret VARCHAR DEFAULT '' NOT NULL,
  is_active NUMBER(38,0) DEFAULT 1 NOT NULL,
  failure_count NUMBER(38,0) DEFAULT 0 NOT NULL,
  created_by VARCHAR NOT NULL,
  created_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_webhook_subs_project (project_id),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE HYBRID TABLE IF NOT EXISTS workflow_definitions (
  id VARCHAR NOT NULL,
  name VARCHAR NOT NULL,
  description VARCHAR DEFAULT '' NOT NULL,
  dimension_types VARCHAR DEFAULT '*' NOT NULL,
  steps_json VARCHAR NOT NULL,
  auto_advance_rules_json VARCHAR DEFAULT '{}' NOT NULL,
  is_active NUMBER(38,0) DEFAULT 1 NOT NULL,
  created_by VARCHAR NOT NULL,
  created_at VARCHAR NOT NULL,
  updated_at VARCHAR NOT NULL,
  PRIMARY KEY (id)
);

CREATE HYBRID TABLE IF NOT EXISTS workflow_instances (
  id VARCHAR NOT NULL,
  definition_id VARCHAR NOT NULL,
  change_set_id VARCHAR NOT NULL,
  project_id VARCHAR NOT NULL,
  current_step_index NUMBER(38,0) DEFAULT 0 NOT NULL,
  status VARCHAR DEFAULT 'in_progress' NOT NULL,
  submitted_by VARCHAR NOT NULL,
  submitted_at VARCHAR NOT NULL,
  completed_at VARCHAR,
  created_at VARCHAR NOT NULL,
  updated_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_workflow_instances_change_set (change_set_id),
  INDEX idx_workflow_instances_project (project_id, status),
  FOREIGN KEY (project_id) REFERENCES projects(id),
  FOREIGN KEY (change_set_id) REFERENCES change_sets(id),
  FOREIGN KEY (definition_id) REFERENCES workflow_definitions(id)
);

CREATE HYBRID TABLE IF NOT EXISTS workflow_notifications (
  id VARCHAR NOT NULL,
  instance_id VARCHAR NOT NULL,
  recipient_id VARCHAR NOT NULL,
  channel VARCHAR DEFAULT 'in_app' NOT NULL,
  subject VARCHAR NOT NULL,
  body VARCHAR NOT NULL,
  is_read NUMBER(38,0) DEFAULT 0 NOT NULL,
  created_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_workflow_notifications_recipient (recipient_id, is_read),
  FOREIGN KEY (instance_id) REFERENCES workflow_instances(id)
);

CREATE HYBRID TABLE IF NOT EXISTS workflow_step_actions (
  id VARCHAR NOT NULL,
  instance_id VARCHAR NOT NULL,
  step_index NUMBER(38,0) NOT NULL,
  action VARCHAR NOT NULL,
  actor_id VARCHAR NOT NULL,
  comment VARCHAR DEFAULT '' NOT NULL,
  created_at VARCHAR NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_workflow_step_actions_instance (instance_id, step_index),
  FOREIGN KEY (instance_id) REFERENCES workflow_instances(id)
);
