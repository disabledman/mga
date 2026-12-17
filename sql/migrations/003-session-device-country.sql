-- Device / browser / OS / country per session (audience report).
-- For databases created before these columns existed. Idempotent; run with `sqlcmd -b`.

IF COL_LENGTH('analytics.Sessions', 'DeviceType') IS NULL
    ALTER TABLE analytics.Sessions ADD
        DeviceType  NVARCHAR(16) NOT NULL CONSTRAINT DF_Sessions_DeviceType DEFAULT '',
        Browser     NVARCHAR(64) NOT NULL CONSTRAINT DF_Sessions_Browser DEFAULT '',
        Os          NVARCHAR(64) NOT NULL CONSTRAINT DF_Sessions_Os DEFAULT '',
        CountryCode CHAR(2)      NULL;
GO

-- Rebuild IX_Sessions_Date so the audience report is covered by the index.
IF EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_Sessions_Date' AND object_id = OBJECT_ID('analytics.Sessions'))
    DROP INDEX IX_Sessions_Date ON analytics.Sessions;
GO
CREATE INDEX IX_Sessions_Date
    ON analytics.Sessions (TenantId, SiteId, StatDate)
    INCLUDE (StartUtc, EndUtc, PageViews, Interactions, EngagementMs, Source, Medium, Campaign, Channel,
             VisitorId, DeviceType, Browser, Os, CountryCode);
GO

-- Existing sessions keep empty values until aggregates are rebuilt from EventRaw.
