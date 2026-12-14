# Architecture Plan: Direct OneStream to Snowflake Stage & SPCS Deployment

## 1. Executive Summary & Architecture Shift

This plan establishes a fully Snowflake-native deployment for **OneStream XF Dimension Builder (DimBuilder)**:
1. **Compute & Hosting**: Deployed in **Snowpark Container Services (SPCS)** as a scalable, secure container service with public HTTPS ingress.
2. **Database Layer**: Transition from local SQLite to **Snowflake-backed Database** with persistent storage.
3. **Storage Layer (Zero-Azure Intermediate)**: Replaces Azure Blob Storage with **Snowflake Internal Stages** (`@DIMBUILDER_METADATA_STAGE`), eliminating all Azure storage accounts and SAS tokens.
4. **Direct OneStream Integration**: OneStream Extender Business Rules transfer metadata XML directly to and from Snowflake stages via secure presigned URLs or direct DimBuilder SPCS endpoints.

---

## 2. End-to-End System Architecture

```mermaid
flowchart TD
    subgraph Users [Browser Users]
        Admin["Admin (Naga)"]
        Dev["Developers (Karthikeya, Anirudh)"]
    end

    subgraph SnowflakeCloud [Snowflake Account: PEJMPEQ-SPAULDING_US_WEST]
        subgraph SPCS_Cluster [Snowpark Container Services]
            DimApp["DimBuilder Web Application\n(React UI + Express REST API)"]
        end

        subgraph SnowflakeStorage [Snowflake Native Storage]
            AppDB[("Snowflake Database\n(Metadata, Versions, RBAC)")]
            Stage[("@DIMBUILDER_METADATA_STAGE\n(Internal Stage: XML Archives)")]
        end

        EAI["External Access Integration (EAI)\n+ Egress Network Rule"]
    end

    subgraph OneStreamCloud [OneStream Environment & Azure AD]
        AzureAD["Azure AD (OAuth2)\nlogin.microsoftonline.com"]
        OSWeb["OneStream Web Server REST API\n/DataManagement/ExecuteSequence"]
        OSRules["Extender Business Rules\n(MetadataLoad & MetadataExtract)"]
    end

    Admin -->|"HTTPS Ingress"| DimApp
    Dev -->|"HTTPS Ingress"| DimApp

    DimApp -->|"CRUD & State"| AppDB
    DimApp -->|"Store & Stage XML"| Stage

    DimApp -->|"Egress via EAI"| EAI
    EAI -->|"Client Credentials Token"| AzureAD
    EAI -->|"Trigger Sequences"| OSWeb
    OSWeb -->|"Executes"| OSRules

    OSRules <-->|"Direct HTTPS GET / PUT\n(Presigned Stage URL or SPCS API)"| Stage
```

---

## 3. Data & Communication Workflows

### 3.1 Push / Deploy Workflow (Snowflake $\rightarrow$ OneStream)
1. User requests deployment of a Dimension or Project Version from DimBuilder UI.
2. DimBuilder generates OneStream-compliant metadata XML and uploads it to `@DIMBUILDER_METADATA_STAGE/push/<envId>/<timestamp>.xml`.
3. DimBuilder generates a presigned download URL (`GET_PRESIGNED_URL(@DIMBUILDER_METADATA_STAGE, ..., 3600)`).
4. DimBuilder acquires an OAuth2 token from Azure AD and triggers the OneStream Data Management sequence (`DimBuilder_Load_<DimType>`) passing the presigned URL in `CustomSubString3`.
5. OneStream's Extender rule (`DimBuilder_MetadataLoad.vb`) performs a direct `HttpClient.GetAsync(presignedUrl)` against the Snowflake stage and applies the metadata.
6. The Extender rule writes a execution result JSON back to DimBuilder / Snowflake stage.

### 3.2 Pull / Extract Workflow (OneStream $\rightarrow$ Snowflake)
1. User clicks **"Import from OneStream"** in DimBuilder.
2. DimBuilder creates a dedicated target path on `@DIMBUILDER_METADATA_STAGE/extract/<envId>/<timestamp>.xml` and generates a secure upload URL.
3. DimBuilder invokes OneStream Data Management sequence (`DimBuilder_Extract_<DimType>`) with the target upload URL in `CustomSubString2`.
4. OneStream's Extender rule (`DimBuilder_MetadataExtract.vb`) extracts dimension members and relationships into XML and performs `HttpClient.PutAsync(uploadUrl, xmlContent)`.
5. The extracted XML lands directly in Snowflake stage; DimBuilder parses and previews the dimensions for the user.

---

## 4. Required Snowflake Objects & Infrastructure DDL

### 4.1 Database, Schema & Stage
```sql
-- 1. Database & Schema
CREATE DATABASE IF NOT EXISTS DIMBUILDER_DB;
CREATE SCHEMA IF NOT EXISTS DIMBUILDER_DB.APP;
USE SCHEMA DIMBUILDER_DB.APP;

-- 2. Metadata Stage (Server-Side Encryption)
CREATE OR REPLACE STAGE DIMBUILDER_METADATA_STAGE
  DIRECTORY = (ENABLE = TRUE)
  ENCRYPTION = (TYPE = 'SNOWFLAKE_SSE');

-- 3. Image Repository for Docker container
CREATE OR REPLACE IMAGE REPOSITORY DIMBUILDER_REPO;
```

### 4.2 Network Rules & External Access Integration (EAI)
```sql
-- 4. Egress Network Rule for OneStream & Azure AD
CREATE OR REPLACE NETWORK RULE ONESTREAM_EGRESS_RULE
  TYPE = HOST_PORT
  MODE = EGRESS
  VALUE_LIST = (
    'os9azure.companyname.com',         -- OneStream Web Server domain
    'login.microsoftonline.com',        -- Azure AD OAuth2 endpoint
    'graph.microsoft.com'
  );

-- 5. External Access Integration
CREATE OR REPLACE EXTERNAL ACCESS INTEGRATION ONESTREAM_ACCESS_INTEGRATION
  ALLOWED_NETWORK_RULES = (ONESTREAM_EGRESS_RULE)
  ENABLED = TRUE;
```

### 4.3 Compute Pool & SPCS Service
```sql
-- 6. Compute Pool
CREATE COMPUTE POOL IF NOT EXISTS DIMBUILDER_POOL
  MIN_NODES = 1
  MAX_NODES = 2
  INSTANCE_FAMILY = CPU_X64_XS
  AUTO_SUSPEND_SECS = 1800;

-- 7. SPCS Service Specification
CREATE SERVICE DIMBUILDER_SERVICE
  IN COMPUTE POOL DIMBUILDER_POOL
  FROM SPECIFICATION $$
    spec:
      containers:
        - name: dimbuilder-app
          image: /DIMBUILDER_DB/APP/DIMBUILDER_REPO/dimbuilder:latest
          env:
            PORT: 3000
            NODE_ENV: production
            SNOWFLAKE_STAGE_NAME: "DIMBUILDER_METADATA_STAGE"
          resources:
            requests:
              memory: 1G
              cpu: 0.5
            limits:
              memory: 2G
              cpu: 1.0
      endpoints:
        - name: app
          port: 3000
          public: true
  $$
  EXTERNAL_ACCESS_INTEGRATIONS = (ONESTREAM_ACCESS_INTEGRATION);
```

---

## 5. OneStream Extender Business Rules (Direct HTTPS)

### 5.1 `DimBuilder_MetadataLoad.vb` (Direct Download from Snowflake)
```vb
Namespace OneStream.BusinessRule.Extender.DimBuilder_MetadataLoad
    Public Class MainClass
        Public Function Main(ByVal si As SessionInfo, ByVal globals As BRGlobals, ByVal api As Object, ByVal args As ExtenderArgs) As Object
            Dim dimensionType As String = args.CustomSubString1
            Dim mode As String = args.CustomSubString2
            Dim sourceStageUrl As String = args.CustomSubString3  ' Direct Snowflake Presigned URL
            Dim resultStageUrl As String = args.CustomSubString4  ' Direct Snowflake Presigned Upload URL

            Try
                ' 1. Fetch XML directly from Snowflake Stage
                Dim xmlContent As String = DownloadFromSnowflake(sourceStageUrl)

                ' 2. Process and apply metadata to OneStream dimension
                Dim isCommit As Boolean = String.Equals(mode, "COMMIT", StringComparison.OrdinalIgnoreCase)
                Dim summary = ApplyMetadata(si, dimensionType, xmlContent, isCommit)

                ' 3. Upload summary report back to Snowflake Stage
                If Not String.IsNullOrEmpty(resultStageUrl) Then
                    UploadToSnowflake(resultStageUrl, summary.ToJson())
                End If

                Return True
            Catch ex As Exception
                If Not String.IsNullOrEmpty(resultStageUrl) Then
                    UploadToSnowflake(resultStageUrl, $"{{""status"":""error"",""message"":""{ex.Message}""}}")
                End If
                Throw
            End Try
        End Function

        Private Function DownloadFromSnowflake(stageUrl As String) As String
            Using client As New System.Net.Http.HttpClient()
                Dim response = client.GetAsync(stageUrl).GetAwaiter().GetResult()
                response.EnsureSuccessStatusCode()
                Return response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
            End Using
        End Function

        Private Sub UploadToSnowflake(stageUrl As String, content As String)
            Using client As New System.Net.Http.HttpClient()
                Dim body As New System.Net.Http.StringContent(content, System.Text.Encoding.UTF8, "application/json")
                Dim response = client.PutAsync(stageUrl, body).GetAwaiter().GetResult()
                response.EnsureSuccessStatusCode()
            End Using
        End Sub
    End Class
End Namespace
```

### 5.2 `DimBuilder_MetadataExtract.vb` (Direct Upload to Snowflake)
```vb
Namespace OneStream.BusinessRule.Extender.DimBuilder_MetadataExtract
    Public Class MainClass
        Public Function Main(ByVal si As SessionInfo, ByVal globals As BRGlobals, ByVal api As Object, ByVal args As ExtenderArgs) As Object
            Dim dimensionType As String = args.CustomSubString1
            Dim destinationStageUrl As String = args.CustomSubString2 ' Direct Snowflake Presigned URL

            Try
                ' 1. Extract OneStream metadata to XML format
                Dim xml As String = BuildDimensionXml(si, dimensionType)

                ' 2. Upload directly to Snowflake Stage
                UploadToSnowflake(destinationStageUrl, xml)
                Return True
            Catch ex As Exception
                UploadToSnowflake(destinationStageUrl, $"<error>{ex.Message}</error>")
                Throw
            End Try
        End Function

        Private Sub UploadToSnowflake(stageUrl As String, xmlContent As String)
            Using client As New System.Net.Http.HttpClient()
                Dim body As New System.Net.Http.StringContent(xmlContent, System.Text.Encoding.UTF8, "application/xml")
                Dim response = client.PutAsync(stageUrl, body).GetAwaiter().GetResult()
                response.EnsureSuccessStatusCode()
            End Using
        End Sub
    End Class
End Namespace
```

---

## 6. Implementation & Deployment Tasks

1. **Stage Transport Service Implementation**: Build `snowflakeStageTransport.ts` in DimBuilder backend with presigned URL generators and stage upload/download APIs.
2. **OneStream Connector Update**: Switch `blobTransport.ts` calls to use the direct Snowflake Stage transport.
3. **Containerization**: Create production `Dockerfile` (multi-stage Vite build + Express server).
4. **Snowflake Provisioning**: Run SQL scripts to create database objects, stages, compute pools, network rules, and EAIs.
5. **Build & Push Image**: Authenticate via Snowflake CLI and push image to `DIMBUILDER_REPO`.
6. **Deploy SPCS Service**: Create and start `DIMBUILDER_SERVICE` with ingress enabled.
7. **Business Rules Configuration**: Deploy updated Extender rules to OneStream and configure Data Management sequences.
8. **End-to-End Verification**: Test bidirectional metadata extract, validation, staging, and load against OneStream.
