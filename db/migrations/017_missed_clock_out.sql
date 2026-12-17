-- ---------- Missed clock-out ----------
-- A shift still open at the end of its day is closed for the person. It is closed at their scheduled shift end
-- (never later), so a forgotten clock-out never counts extra hours, and it is flagged as a missed clock-out.
ALTER TABLE dbo.Attendance ADD
    MissedClockOut BIT NOT NULL CONSTRAINT DF_Attendance_MissedClockOut DEFAULT 0;
GO

-- The person asks for the time they really left; their admin (the super admin for admins) approves or rejects.
-- Approving moves the shift's clock-out to the requested time.
CREATE TABLE dbo.ClockOutRequests (
    RequestId            INT           IDENTITY(1, 1) NOT NULL CONSTRAINT PK_ClockOutRequests PRIMARY KEY,
    AttendanceId         INT           NOT NULL CONSTRAINT FK_ClockOutRequests_Attendance
                                       REFERENCES dbo.Attendance (AttendanceId) ON DELETE CASCADE,
    UserId               INT           NOT NULL CONSTRAINT FK_ClockOutRequests_Users REFERENCES dbo.Users (UserId),
    -- The clock-out the shift had when the request was made (the automatic one).
    RecordedClockOutUtc  DATETIME2(0)  NOT NULL,
    RequestedClockOutUtc DATETIME2(0)  NOT NULL,
    Reason               NVARCHAR(500) NOT NULL,
    Status               NVARCHAR(10)  NOT NULL CONSTRAINT DF_ClockOutRequests_Status DEFAULT N'PENDING'
        CONSTRAINT CK_ClockOutRequests_Status CHECK (Status IN (N'PENDING', N'APPROVED', N'REJECTED')),
    ReviewedBy           INT           NULL CONSTRAINT FK_ClockOutRequests_ReviewedBy REFERENCES dbo.Users (UserId),
    ReviewedUtc          DATETIME2(0)  NULL,
    ReviewNote           NVARCHAR(500) NULL,
    CreatedUtc           DATETIME2(0)  NOT NULL CONSTRAINT DF_ClockOutRequests_Created DEFAULT SYSUTCDATETIME()
);
-- At most one request waiting per shift.
CREATE UNIQUE INDEX UX_ClockOutRequests_OnePending ON dbo.ClockOutRequests (AttendanceId) WHERE Status = N'PENDING';
CREATE INDEX IX_ClockOutRequests_Status ON dbo.ClockOutRequests (Status, CreatedUtc);
GO
