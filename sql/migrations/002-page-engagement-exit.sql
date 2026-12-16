-- Page-level engagement (time per page, scroll depth) and session exit page.
-- For databases created before these columns existed. Idempotent; run with `sqlcmd -b`.

IF COL_LENGTH('analytics.DailyPageViews', 'EngagementMs') IS NULL
    ALTER TABLE analytics.DailyPageViews ADD
        EngagementMs BIGINT NOT NULL CONSTRAINT DF_DailyPageViews_EngagementMs DEFAULT 0,
        Scroll25     BIGINT NOT NULL CONSTRAINT DF_DailyPageViews_Scroll25 DEFAULT 0,
        Scroll50     BIGINT NOT NULL CONSTRAINT DF_DailyPageViews_Scroll50 DEFAULT 0,
        Scroll75     BIGINT NOT NULL CONSTRAINT DF_DailyPageViews_Scroll75 DEFAULT 0,
        Scroll90     BIGINT NOT NULL CONSTRAINT DF_DailyPageViews_Scroll90 DEFAULT 0;
GO

IF COL_LENGTH('analytics.Sessions', 'ExitPath') IS NULL
    ALTER TABLE analytics.Sessions ADD
        ExitPath        NVARCHAR(2048) NOT NULL CONSTRAINT DF_Sessions_ExitPath DEFAULT '',
        LastPageViewUtc DATETIME2(3)   NULL;
GO

-- Existing sessions have no exit page until their aggregates are rebuilt from EventRaw.
