-- Migration for databases created from the earlier sql/schema.sql, where
-- PK_DailyPageViews included PagePath NVARCHAR(2048) and inserts of long paths failed
-- ("exceeds the maximum key length of 900 bytes").
-- Idempotent: every step checks first, so re-running is a no-op. Run with `sqlcmd -b` so it
-- stops on the first error. Take a backup and run in a maintenance window: rebuilding the
-- primary key locks analytics.DailyPageViews.

-- Step 1: add the persisted hash column (its own batch, so step 2 compiles against it).
IF COL_LENGTH('analytics.DailyPageViews', 'PagePathHash') IS NULL
    ALTER TABLE analytics.DailyPageViews
        ADD PagePathHash AS CAST(HASHBYTES('SHA2_256', PagePath) AS BINARY(32)) PERSISTED NOT NULL;
GO

-- Step 2: re-key the primary key on the hash instead of the full path.
SET XACT_ABORT ON;
IF EXISTS (
    SELECT 1
    FROM sys.index_columns ic
    JOIN sys.indexes i ON i.object_id = ic.object_id AND i.index_id = ic.index_id
    JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
    WHERE i.object_id = OBJECT_ID('analytics.DailyPageViews')
      AND i.name = 'PK_DailyPageViews'
      AND c.name = 'PagePath'
)
BEGIN
    BEGIN TRANSACTION;
    ALTER TABLE analytics.DailyPageViews DROP CONSTRAINT PK_DailyPageViews;
    ALTER TABLE analytics.DailyPageViews
        ADD CONSTRAINT PK_DailyPageViews PRIMARY KEY (StatDate, TenantId, SiteId, PagePathHash);
    COMMIT TRANSACTION;
END;
GO

-- Optional: SessionId / VisitorId were CHAR(64), which pads every id with spaces.
-- New installs use VARCHAR(64). Converting rewrites the whole EventRaw table, so only do it
-- if storage matters:
--   ALTER TABLE analytics.EventRaw ALTER COLUMN SessionId VARCHAR(64) NOT NULL;
--   ALTER TABLE analytics.EventRaw ALTER COLUMN VisitorId VARCHAR(64) NOT NULL;
