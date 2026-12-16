-- 011_leave_types_holidays.sql: leave types with a yearly allowance, half-day leave, and public holidays.
--
-- Leave types: every leave now has a type (Casual, Sick, Earned, Loss of Pay, ...). A type may give each employee a
-- number of days per calendar year (AnnualDays); NULL means no limit (e.g. Loss of Pay). Leave recorded before this
-- migration becomes Casual Leave. The super admin edits the list; types are retired, never deleted.
--
-- Half days: a one-day leave may cover only the morning (AM) or the afternoon (PM), and counts as half a day.
--
-- Holidays: a date that is not a working day, for every office (OfficeId NULL) or for one office. On a holiday no
-- one is absent, and leave does not use up days.

CREATE TABLE dbo.LeaveTypes (
    LeaveTypeId  INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_LeaveTypes PRIMARY KEY,
    Name         NVARCHAR(60)      NOT NULL,
    Code         NVARCHAR(10)      NOT NULL,
    AnnualDays   DECIMAL(5,1)      NULL
                 CONSTRAINT CK_LeaveTypes_AnnualDays CHECK (AnnualDays IS NULL OR AnnualDays BETWEEN 0 AND 365),
    IsPaid       BIT               NOT NULL CONSTRAINT DF_LeaveTypes_IsPaid DEFAULT 1,
    IsActive     BIT               NOT NULL CONSTRAINT DF_LeaveTypes_IsActive DEFAULT 1,
    SortOrder    INT               NOT NULL CONSTRAINT DF_LeaveTypes_SortOrder DEFAULT 0,
    CreatedUtc   DATETIME2(0)      NOT NULL CONSTRAINT DF_LeaveTypes_CreatedUtc DEFAULT SYSUTCDATETIME(),
    UpdatedUtc   DATETIME2(0)      NOT NULL CONSTRAINT DF_LeaveTypes_UpdatedUtc DEFAULT SYSUTCDATETIME()
);
CREATE UNIQUE INDEX UX_LeaveTypes_Name ON dbo.LeaveTypes (Name);
CREATE UNIQUE INDEX UX_LeaveTypes_Code ON dbo.LeaveTypes (Code);
GO

INSERT INTO dbo.LeaveTypes (Name, Code, AnnualDays, IsPaid, SortOrder) VALUES
    (N'Casual Leave', N'CL', 12, 1, 1),
    (N'Sick Leave', N'SL', 12, 1, 2),
    (N'Earned Leave', N'EL', 15, 1, 3),
    (N'Loss of Pay', N'LOP', NULL, 0, 4);
GO

ALTER TABLE dbo.Leaves ADD
    LeaveTypeId INT          NULL,
    HalfDay     NVARCHAR(2)  NULL CONSTRAINT CK_Leaves_HalfDay CHECK (HalfDay IN (N'AM', N'PM'));
GO

UPDATE dbo.Leaves SET LeaveTypeId = (SELECT LeaveTypeId FROM dbo.LeaveTypes WHERE Code = N'CL');
ALTER TABLE dbo.Leaves ALTER COLUMN LeaveTypeId INT NOT NULL;
GO

ALTER TABLE dbo.Leaves ADD
    CONSTRAINT FK_Leaves_LeaveTypes FOREIGN KEY (LeaveTypeId) REFERENCES dbo.LeaveTypes (LeaveTypeId),
    -- A half day is one date.
    CONSTRAINT CK_Leaves_HalfDayOneDate CHECK (HalfDay IS NULL OR FromDate = ToDate);
CREATE INDEX IX_Leaves_User_Type ON dbo.Leaves (UserId, LeaveTypeId, Status) INCLUDE (FromDate, ToDate, HalfDay);
GO

CREATE TABLE dbo.Holidays (
    HolidayId    INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_Holidays PRIMARY KEY,
    HolidayDate  DATE              NOT NULL,
    Name         NVARCHAR(100)     NOT NULL,
    -- NULL: every office.
    OfficeId     INT               NULL CONSTRAINT FK_Holidays_Offices REFERENCES dbo.Offices (OfficeId),
    CreatedBy    INT               NOT NULL CONSTRAINT FK_Holidays_CreatedBy REFERENCES dbo.Users (UserId),
    CreatedUtc   DATETIME2(0)      NOT NULL CONSTRAINT DF_Holidays_CreatedUtc DEFAULT SYSUTCDATETIME()
);
-- One holiday per date for every office, and one per date per office (a unique index treats NULLs as equal).
CREATE UNIQUE INDEX UX_Holidays_Date_Office ON dbo.Holidays (HolidayDate, OfficeId);
