-- DimBuilder -> OneStream: outbound network access + encryption key for the SPCS service.
-- Account: PEJMPEQ-SPAULDING_US_WEST. Run as OPENFLOW_ADMIN (owns DIMBUILDER_APP and the service,
-- holds CREATE INTEGRATION). Idempotent. Touches only DIMBUILDER_APP objects and one integration.
USE ROLE OPENFLOW_ADMIN;
USE WAREHOUSE OPENFLOW_WH;

-- 1. Egress: allow ONLY the OneStream Cloud host (HTTPS). PAT auth needs no identity-provider host.
--    Add 'login.microsoftonline.com:443' only if an environment uses Azure AD auth.
CREATE NETWORK RULE IF NOT EXISTS DIMBUILDER_APP.APP.ONESTREAM_EGRESS_RULE
  MODE = EGRESS
  TYPE = HOST_PORT
  VALUE_LIST = ('partner-spauldingridge.onestreamcloud.com:443')
  COMMENT = 'DimBuilder service -> OneStream REST API';

CREATE EXTERNAL ACCESS INTEGRATION IF NOT EXISTS ONESTREAM_EAI
  ALLOWED_NETWORK_RULES = (DIMBUILDER_APP.APP.ONESTREAM_EGRESS_RULE)
  ENABLED = TRUE
  COMMENT = 'Outbound HTTPS from DIMBUILDER_APP.APP.SR_OS_METADATABUILDER to OneStream';

-- 2. Master key that encrypts stored OneStream PATs/secrets (AES-256-GCM in secretVault.ts).
--    Generated inside Snowflake so the value never appears in files, logs, or chat. Do not
--    re-create it once environments are saved: stored tokens would no longer decrypt.
EXECUTE IMMEDIATE $$
DECLARE
  key_value VARCHAR DEFAULT (SELECT REPLACE(UUID_STRING() || UUID_STRING(), '-', ''));
BEGIN
  -- IF NOT EXISTS: re-running this script never replaces an existing key.
  EXECUTE IMMEDIATE 'CREATE SECRET IF NOT EXISTS DIMBUILDER_APP.APP.DIMBUILDER_SECRET_KEY TYPE = GENERIC_STRING SECRET_STRING = ''' ||
    :key_value || ''' COMMENT = ''DimBuilder secretVault master key''';
  RETURN 'DIMBUILDER_SECRET_KEY ready';
END;
$$;

-- 3. Attach egress to the running service (no restart of data, URL unchanged).
ALTER SERVICE DIMBUILDER_APP.APP.SR_OS_METADATABUILDER
  SET EXTERNAL_ACCESS_INTEGRATIONS = (ONESTREAM_EAI);

-- 4. The secret is wired into the container by the spec (deploy/snowflake/service-spec.yaml,
--    containers.secrets -> env DIMBUILDER_SECRET_KEY). Apply the spec with 02_service.sql's
--    ALTER SERVICE ... FROM SPECIFICATION after pushing the new image.

-- Verify
DESCRIBE NETWORK RULE DIMBUILDER_APP.APP.ONESTREAM_EGRESS_RULE;
SHOW SERVICES LIKE 'SR_OS_METADATABUILDER' IN SCHEMA DIMBUILDER_APP.APP;  -- external_access_integrations = ["ONESTREAM_EAI"]
