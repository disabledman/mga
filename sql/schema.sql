-- MGA analytics schema (MSSQL). Mock API uses SQLite with equivalent structure.

IF NOT EXISTS (SELECT * FROM sys.schemas WHERE name = N'analytics')
    EXEC('CREATE SCHEMA analytics');
GO

CREATE TABLE analytics.EventRaw (
    EventId          UNIQUEIDENTIFIER NOT NULL PRIMARY KEY,
    TenantId         NVARCHAR(32)     NOT NULL,
    SiteId           NVARCHAR(32)     NOT NULL,
    EventName        NVARCHAR(64)     NOT NULL,
    EventTimeUtc     DATETIME2(3)     NOT NULL,
    SessionId        VARCHAR(64)      NOT NULL,
    VisitorId        VARCHAR(64)      NOT NULL,
    PageUrl          NVARCHAR(2048)   NULL,
    PagePath         NVARCHAR(2048)   NULL,
    Referrer         NVARCHAR(2048)   NULL,
    UserAgent        NVARCHAR(512)    NULL,
    DeviceType       NVARCHAR(16)     NULL,
    Browser          NVARCHAR(64)     NULL,
    Os               NVARCHAR(64)     NULL,
    CountryCode      CHAR(2)          NULL,
    ClientIp         NVARCHAR(45)     NULL,
    TrackId          NVARCHAR(128)    NULL,
    PropertiesJson   NVARCHAR(MAX)    NULL,
    ConsentGranted   BIT              NOT NULL DEFAULT 0,
    IngestedAtUtc    DATETIME2(3)     NOT NULL DEFAULT SYSUTCDATETIME()
);
GO

CREATE INDEX IX_EventRaw_TenantSiteTime
    ON analytics.EventRaw (TenantId, SiteId, EventTimeUtc DESC);
GO

-- PagePath can be up to 2048 chars (4096 bytes), far over the 900-byte clustered key limit, so
-- the key uses a SHA-256 of the path instead. PagePathHash is computed and persisted by SQL
-- Server itself: writers only insert PagePath. Key size: 3 + 64 + 64 + 32 = 163 bytes.
-- Upsert by matching the hash so the PK index is used, e.g.
--   MERGE analytics.DailyPageViews AS t
--   USING (SELECT @StatDate, @TenantId, @SiteId, @PagePath) AS s (StatDate, TenantId, SiteId, PagePath)
--   ON t.StatDate = s.StatDate AND t.TenantId = s.TenantId AND t.SiteId = s.SiteId
--      AND t.PagePathHash = CAST(HASHBYTES('SHA2_256', s.PagePath) AS BINARY(32))
--   WHEN MATCHED THEN UPDATE SET ViewCount = t.ViewCount + 1
--   WHEN NOT MATCHED THEN INSERT (StatDate, TenantId, SiteId, PagePath, ViewCount)
--        VALUES (s.StatDate, s.TenantId, s.SiteId, s.PagePath, 1);
CREATE TABLE analytics.DailyPageViews (
    StatDate     DATE           NOT NULL,
    TenantId     NVARCHAR(32)   NOT NULL,
    SiteId       NVARCHAR(32)   NOT NULL,
    PagePath     NVARCHAR(2048) NOT NULL,
    PagePathHash AS CAST(HASHBYTES('SHA2_256', PagePath) AS BINARY(32)) PERSISTED NOT NULL,
    ViewCount    BIGINT         NOT NULL DEFAULT 0,
    EngagementMs BIGINT         NOT NULL DEFAULT 0,  -- user_engagement credited to this page
    Scroll25     BIGINT         NOT NULL DEFAULT 0,  -- scroll events with percent_scrolled = 25
    Scroll50     BIGINT         NOT NULL DEFAULT 0,
    Scroll75     BIGINT         NOT NULL DEFAULT 0,
    Scroll90     BIGINT         NOT NULL DEFAULT 0,
    CONSTRAINT PK_DailyPageViews PRIMARY KEY (StatDate, TenantId, SiteId, PagePathHash)
);
GO

CREATE TABLE analytics.DailyClicks (
    StatDate     DATE           NOT NULL,
    TenantId     NVARCHAR(32)   NOT NULL,
    SiteId       NVARCHAR(32)   NOT NULL,
    TrackId      NVARCHAR(128)  NOT NULL,  -- key size 3 + 64 + 64 + 256 = 387 bytes (< 900)
    ClickCount   BIGINT         NOT NULL DEFAULT 0,
    CONSTRAINT PK_DailyClicks PRIMARY KEY (StatDate, TenantId, SiteId, TrackId)
);
GO

-- Visitor rollups, maintained on ingest so visitor reports never scan EventRaw history.
-- Only real visitors: VisitorId 'anonymous' (no consent) is not recorded.
-- Visitors: first/last activity (new vs returning; retention purge by LastSeenUtc).
--   Upsert: FirstSeenUtc = MIN(existing, event time), LastSeenUtc = MAX(existing, event time).
CREATE TABLE analytics.Visitors (
    TenantId      NVARCHAR(32)   NOT NULL,
    SiteId        NVARCHAR(32)   NOT NULL,
    VisitorId     VARCHAR(64)    NOT NULL,
    FirstSeenUtc  DATETIME2(3)   NOT NULL,
    LastSeenUtc   DATETIME2(3)   NOT NULL,
    CONSTRAINT PK_Visitors PRIMARY KEY (TenantId, SiteId, VisitorId)
);
GO

-- DailyVisitors: one row per visitor per active day (StatDate in the site's time zone, like
-- DailyPageViews). Insert-if-missing on every event.
CREATE TABLE analytics.DailyVisitors (
    TenantId     NVARCHAR(32)   NOT NULL,
    SiteId       NVARCHAR(32)   NOT NULL,
    StatDate     DATE           NOT NULL,
    VisitorId    VARCHAR(64)    NOT NULL,
    CONSTRAINT PK_DailyVisitors PRIMARY KEY (TenantId, SiteId, StatDate, VisitorId)
);
GO

CREATE INDEX IX_DailyVisitors_Visitor
    ON analytics.DailyVisitors (TenantId, SiteId, VisitorId, StatDate);
GO

-- DailyPageDevices: per-page views and engagement by device per day (StatDate in the site's time
-- zone). Same contributions as DailyPageViews (ViewCount: page_view; EngagementMs:
-- user_engagement), keyed by the event's DeviceType + Os; the report derives PC / Mac / iPhone /
-- iPad / Android phone / Android tablet from those two at query time.
CREATE TABLE analytics.DailyPageDevices (
    StatDate     DATE           NOT NULL,
    TenantId     NVARCHAR(32)   NOT NULL,
    SiteId       NVARCHAR(32)   NOT NULL,
    PagePath     NVARCHAR(2048) NOT NULL,
    PagePathHash AS CAST(HASHBYTES('SHA2_256', PagePath) AS BINARY(32)) PERSISTED NOT NULL,
    DeviceType   NVARCHAR(16)   NOT NULL,
    Os           NVARCHAR(64)   NOT NULL,
    ViewCount    BIGINT         NOT NULL DEFAULT 0,
    EngagementMs BIGINT         NOT NULL DEFAULT 0,
    -- Key size: 3 + 64 + 64 + 32 + 32 + 128 = 323 bytes (< 900).
    CONSTRAINT PK_DailyPageDevices PRIMARY KEY (StatDate, TenantId, SiteId, PagePathHash, DeviceType, Os)
);
GO

-- DailyLogins: one row per logged-in user per active day: events whose
-- properties_json.identified_user_hash is set (analytics('identify', id)). Insert-if-missing.
CREATE TABLE analytics.DailyLogins (
    TenantId     NVARCHAR(32)   NOT NULL,
    SiteId       NVARCHAR(32)   NOT NULL,
    StatDate     DATE           NOT NULL,
    UserHash     NVARCHAR(64)   NOT NULL,
    CONSTRAINT PK_DailyLogins PRIMARY KEY (TenantId, SiteId, StatDate, UserHash)
);
GO

CREATE INDEX IX_DailyLogins_User ON analytics.DailyLogins (TenantId, UserHash);
GO

-- Sessions: one row per session, maintained on ingest (order-independent merge):
--   StartUtc = MIN, EndUtc = MAX, PageViews / Interactions / EngagementMs summed;
--   StatDate (site time zone), LandingPath, Source, Medium, Campaign, Channel come from the
--   session's earliest event (replace them when an earlier event arrives).
--   Engaged = EngagementMs >= 10000 OR PageViews >= 2 OR Interactions >= 1
--             (OR, when EngagementMs = 0, EndUtc - StartUtc >= 10 s).
-- Key size: 64 + 64 + 128 = 256 bytes. LandingPath is not indexed.
CREATE TABLE analytics.Sessions (
    TenantId      NVARCHAR(32)    NOT NULL,
    SiteId        NVARCHAR(32)    NOT NULL,
    SessionId     VARCHAR(64)     NOT NULL,
    VisitorId     VARCHAR(64)     NOT NULL,
    StatDate      DATE            NOT NULL,
    StartUtc      DATETIME2(3)    NOT NULL,
    EndUtc        DATETIME2(3)    NOT NULL,
    PageViews     INT             NOT NULL DEFAULT 0,
    Interactions  INT             NOT NULL DEFAULT 0,
    EngagementMs  BIGINT          NOT NULL DEFAULT 0,
    LandingPath   NVARCHAR(2048)  NOT NULL DEFAULT '',
    ExitPath      NVARCHAR(2048)  NOT NULL DEFAULT '',  -- page of the latest page_view
    LastPageViewUtc DATETIME2(3)  NULL,                 -- replace ExitPath only when later
    DeviceType    NVARCHAR(16)    NOT NULL DEFAULT '',  -- from the earliest event, like Source
    Browser       NVARCHAR(64)    NOT NULL DEFAULT '',
    Os            NVARCHAR(64)    NOT NULL DEFAULT '',
    CountryCode   CHAR(2)         NULL,
    Source        NVARCHAR(128)   NOT NULL,
    Medium        NVARCHAR(128)   NOT NULL,
    Campaign      NVARCHAR(128)   NOT NULL,
    Channel       NVARCHAR(32)    NOT NULL,
    CONSTRAINT PK_Sessions PRIMARY KEY (TenantId, SiteId, SessionId)
);
GO

CREATE INDEX IX_Sessions_Date
    ON analytics.Sessions (TenantId, SiteId, StatDate)
    INCLUDE (StartUtc, EndUtc, PageViews, Interactions, EngagementMs, Source, Medium, Campaign, Channel,
             VisitorId, DeviceType, Browser, Os, CountryCode);
GO

CREATE TABLE analytics.HourlySiteStats (
    StatHour     DATETIME2(0)   NOT NULL,
    TenantId     NVARCHAR(32)   NOT NULL,
    SiteId       NVARCHAR(32)   NOT NULL,
    PageViews    BIGINT         NOT NULL DEFAULT 0,
    Clicks       BIGINT         NOT NULL DEFAULT 0,
    CustomEvents BIGINT         NOT NULL DEFAULT 0,
    CONSTRAINT PK_HourlySiteStats PRIMARY KEY (StatHour, TenantId, SiteId)
);
GO

CREATE TABLE analytics.Sites (
    SiteId       NVARCHAR(32)   NOT NULL PRIMARY KEY,
    TenantId     NVARCHAR(32)   NOT NULL,
    Name         NVARCHAR(128)  NOT NULL,
    WriteKey     NVARCHAR(64)   NOT NULL UNIQUE,
    AllowedHosts NVARCHAR(MAX)  NOT NULL,
    IsActive     BIT            NOT NULL DEFAULT 1,
    -- IANA time zone for daily stats (e.g. Asia/Taipei). MSSQL AT TIME ZONE expects Windows
    -- names (e.g. 'Taipei Standard Time'); map IANA -> Windows if aggregating in SQL.
    TimeZone     NVARCHAR(64)   NOT NULL DEFAULT 'Asia/Taipei'
);
GO

-- Report API keys: one tenant per key; only the SHA-256 hex of the key is stored.
CREATE TABLE analytics.ApiKeys (
    KeyHash      CHAR(64)       NOT NULL PRIMARY KEY,
    KeyPrefix    NVARCHAR(16)   NOT NULL,
    TenantId     NVARCHAR(32)   NOT NULL,
    Name         NVARCHAR(128)  NOT NULL,
    IsActive     BIT            NOT NULL DEFAULT 1,
    CreatedAtUtc DATETIME2(3)   NOT NULL DEFAULT SYSUTCDATETIME()
);
GO
