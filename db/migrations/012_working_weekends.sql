-- Working weekends: a Saturday or Sunday that is a working day, for every office (OfficeId NULL) or for one office.
-- Saturdays and Sundays are days off unless listed here; the super admin ticks them per month.

CREATE TABLE dbo.WorkingWeekends (
    WorkingWeekendId INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_WorkingWeekends PRIMARY KEY,
    WorkDate         DATE              NOT NULL,
    -- NULL: every office.
    OfficeId         INT               NULL CONSTRAINT FK_WorkingWeekends_Offices REFERENCES dbo.Offices (OfficeId),
    -- NULL: set by the system (e.g. test setup).
    CreatedBy        INT               NULL CONSTRAINT FK_WorkingWeekends_CreatedBy REFERENCES dbo.Users (UserId),
    CreatedUtc       DATETIME2(0)      NOT NULL CONSTRAINT DF_WorkingWeekends_CreatedUtc DEFAULT SYSUTCDATETIME()
);
-- One row per date for every office, and one per date per office (a unique index treats NULLs as equal).
CREATE UNIQUE INDEX UX_WorkingWeekends_Date_Office ON dbo.WorkingWeekends (WorkDate, OfficeId);
GO
