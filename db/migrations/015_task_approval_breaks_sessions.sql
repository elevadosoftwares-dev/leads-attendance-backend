-- ---------- Task completion approval ----------
-- When an assignee marks their part COMPLETED it waits for approval (ReviewStatus = PENDING) by their admin (the
-- super admin for admins). Approving sets APPROVED; sending it back returns the part to IN_PROGRESS with a note.
-- NULL on a COMPLETED part means it was finished before approvals existed, and counts as approved.
ALTER TABLE dbo.TaskAssignees ADD
    ReviewStatus NVARCHAR(10)  NULL
        CONSTRAINT CK_TaskAssignees_ReviewStatus CHECK (ReviewStatus IN (N'PENDING', N'APPROVED')),
    ReviewedBy   INT           NULL CONSTRAINT FK_TaskAssignees_ReviewedBy REFERENCES dbo.Users (UserId),
    ReviewedUtc  DATETIME2(0)  NULL,
    ReviewNote   NVARCHAR(500) NULL;
GO
CREATE INDEX IX_TaskAssignees_ReviewPending ON dbo.TaskAssignees (TaskId) WHERE ReviewStatus = N'PENDING';
GO

-- ---------- Stepping out during a shift ----------
-- A break (permission, lunch, personal, official work) inside an open shift. The shift stays open; break time is
-- not counted as worked. Attendance.BreakMinutes is the total of the shift's finished breaks.
CREATE TABLE dbo.AttendanceBreaks (
    BreakId         INT           IDENTITY(1, 1) NOT NULL CONSTRAINT PK_AttendanceBreaks PRIMARY KEY,
    AttendanceId    INT           NOT NULL CONSTRAINT FK_AttendanceBreaks_Attendance REFERENCES dbo.Attendance (AttendanceId)
                                  ON DELETE CASCADE,
    UserId          INT           NOT NULL CONSTRAINT FK_AttendanceBreaks_Users REFERENCES dbo.Users (UserId),
    Reason          NVARCHAR(20)  NOT NULL
        CONSTRAINT CK_AttendanceBreaks_Reason CHECK (Reason IN (N'PERMISSION', N'LUNCH', N'PERSONAL', N'OFFICIAL')),
    Note            NVARCHAR(500) NULL,
    StartUtc        DATETIME2(0)  NOT NULL,
    EndUtc          DATETIME2(0)  NULL,
    -- Where the person came back from (back in must be inside the geofence).
    EndLat          DECIMAL(9, 6) NULL,
    EndLng          DECIMAL(9, 6) NULL,
    EndAccuracy     DECIMAL(9, 2) NULL,
    EndDistanceMeters DECIMAL(12, 2) NULL,
    -- How the break ended: the person came back, clocked out while out, or the shift was closed for them.
    EndedBy         NVARCHAR(12)  NULL
        CONSTRAINT CK_AttendanceBreaks_EndedBy CHECK (EndedBy IN (N'BACK_IN', N'CLOCK_OUT', N'AUTO', N'ADMIN')),
    CONSTRAINT CK_AttendanceBreaks_Order CHECK (EndUtc IS NULL OR EndUtc >= StartUtc)
);
CREATE INDEX IX_AttendanceBreaks_Attendance ON dbo.AttendanceBreaks (AttendanceId);
-- At most one open break per person.
CREATE UNIQUE INDEX UX_AttendanceBreaks_OpenPerUser ON dbo.AttendanceBreaks (UserId) WHERE EndUtc IS NULL;
GO

ALTER TABLE dbo.Attendance ADD BreakMinutes INT NOT NULL CONSTRAINT DF_Attendance_BreakMinutes DEFAULT 0;
GO

-- ---------- One device per login ----------
-- Bumped on every sign-in; access tokens carry it, so a token from an older sign-in stops working at once.
ALTER TABLE dbo.Users ADD SessionVersion INT NOT NULL CONSTRAINT DF_Users_SessionVersion DEFAULT 0;
GO
