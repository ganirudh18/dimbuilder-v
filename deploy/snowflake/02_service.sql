-- DimBuilder on Snowflake: create or update the SPCS service backed by DIMBUILDER_APP hybrid tables.
-- Run as OPENFLOW_ADMIN after 01_setup.sql, the data migration, and pushing the image
-- (see deploy/snowflake/README.md). This never drops a service: an existing service is updated in
-- place with ALTER SERVICE, so nothing is lost. The legacy DEMO_OPENFLOW.OS_METADATA service is not touched.
USE ROLE OPENFLOW_ADMIN;
USE WAREHOUSE OPENFLOW_WH;

-- First deployment only (skips if the service already exists):
CREATE SERVICE IF NOT EXISTS DIMBUILDER_APP.APP.SR_OS_METADATABUILDER
  IN COMPUTE POOL EST_APP_COMPUTE_POOL
  FROM SPECIFICATION $$
spec:
  containers:
  - name: app
    image: /dimbuilder_app/app/images/sr_os_metadatabuilder:hybrid-v1
    env:
      HOST: "0.0.0.0"
      PORT: "8787"
      NODE_ENV: "production"
      DB_DRIVER: "snowflake"
      SNOWFLAKE_WAREHOUSE: "OPENFLOW_WH"
      SNOWFLAKE_DATABASE: "DIMBUILDER_APP"
      SNOWFLAKE_SCHEMA: "APP"
      METADATA_DIRECTORY: "/app/data/metadata"
      AUTH_ENABLED: "false"
    readinessProbe:
      port: 8787
      path: /api/health
    volumeMounts:
    - name: appfiles
      mountPath: /app/data
    resources:
      requests:
        memory: 1Gi
        cpu: "0.5"
      limits:
        memory: 2Gi
        cpu: "1"
  endpoints:
  - name: web
    port: 8787
    public: true
  volumes:
  - name: appfiles
    source: stage
    stageConfig:
      name: "@DIMBUILDER_APP.APP.APP_FILES"
$$
  QUERY_WAREHOUSE = OPENFLOW_WH
  MIN_INSTANCES = 1
  MAX_INSTANCES = 1
  COMMENT = 'SR OS MetadataBuilder - OneStream Dim Builder (Node on Snowflake hybrid tables)';

-- Subsequent deployments (new image tag or spec change): uncomment and edit the image tag.
-- ALTER SERVICE DIMBUILDER_APP.APP.SR_OS_METADATABUILDER FROM SPECIFICATION $$ ...same spec, new tag... $$;

-- Status and URL
SELECT SYSTEM$GET_SERVICE_STATUS('DIMBUILDER_APP.APP.SR_OS_METADATABUILDER');
SHOW ENDPOINTS IN SERVICE DIMBUILDER_APP.APP.SR_OS_METADATABUILDER;
