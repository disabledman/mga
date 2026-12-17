-- Daily page engagement by device, and daily distinct logins (statistics page).
-- For databases created before these tables existed. Idempotent; run with `sqlcmd -b`.

IF OBJECT_ID('analytics.DailyPageDevices') IS NULL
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
        CONSTRAINT PK_DailyPageDevices PRIMARY KEY (StatDate, TenantId, SiteId, PagePathHash, DeviceType, Os)
    );
GO

IF OBJECT_ID('analytics.DailyLogins') IS NULL
    CREATE TABLE analytics.DailyLogins (
        TenantId     NVARCHAR(32)   NOT NULL,
        SiteId       NVARCHAR(32)   NOT NULL,
        StatDate     DATE           NOT NULL,
        UserHash     NVARCHAR(64)   NOT NULL,
        CONSTRAINT PK_DailyLogins PRIMARY KEY (TenantId, SiteId, StatDate, UserHash)
    );
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_DailyLogins_User' AND object_id = OBJECT_ID('analytics.DailyLogins'))
    CREATE INDEX IX_DailyLogins_User ON analytics.DailyLogins (TenantId, UserHash);
GO

-- Both tables start empty; fill them for past days by rebuilding aggregates from EventRaw.
