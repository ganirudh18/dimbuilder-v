-- DimBuilder on Snowflake: one-time setup of the DIMBUILDER_APP database.
-- Run as OPENFLOW_ADMIN (owner of DIMBUILDER_APP). Idempotent; touches no other database.
USE ROLE OPENFLOW_ADMIN;
USE WAREHOUSE OPENFLOW_WH;

CREATE DATABASE IF NOT EXISTS DIMBUILDER_APP
  COMMENT = 'SR OneStream Dim Builder - application database (hybrid tables)';

-- APP: live application data. TEST: wiped by `npm run test:snowflake` - never put real data there.
CREATE SCHEMA IF NOT EXISTS DIMBUILDER_APP.APP COMMENT = 'DimBuilder application tables (hybrid + standard)';
CREATE SCHEMA IF NOT EXISTS DIMBUILDER_APP.TEST COMMENT = 'DimBuilder automated test schema (data is deleted by tests)';

-- Files the app writes outside the database: exports, certification JSON, artifacts, release
-- packages, uploads. Mounted into the container at /app/data as a stage volume (SSE required).
CREATE STAGE IF NOT EXISTS DIMBUILDER_APP.APP.APP_FILES
  ENCRYPTION = (TYPE = 'SNOWFLAKE_SSE')
  DIRECTORY = (ENABLE = TRUE)
  COMMENT = 'DimBuilder /app/data files (exports, artifacts, uploads)';

-- Container image registry for the DimBuilder service.
CREATE IMAGE REPOSITORY IF NOT EXISTS DIMBUILDER_APP.APP.IMAGES
  COMMENT = 'DimBuilder container images';

SHOW IMAGE REPOSITORIES IN SCHEMA DIMBUILDER_APP.APP;
