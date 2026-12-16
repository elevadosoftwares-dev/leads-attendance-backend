-- 009_notifications_attendance_edits.sql: an in-app notification inbox, and who last corrected an attendance record.

-- ---------- Notifications ----------
-- Every push the server sends is also kept here, so people can read what they missed (pushes can be switched
-- off, dismissed, or never arrive). Rows are per recipient; ReadUtc is set when they open or clear them.
CREATE TABLE dbo.Notifications (
    NotificationId  BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_Notifications PRIMARY KEY,
    UserId          INT                  NOT NULL CONSTRAINT FK_Notifications_Users REFERENCES dbo.Users (UserId),
    Title           NVARCHAR(200)        NOT NULL,
    Body            NVARCHAR(1000)       NOT NULL,
    -- data.type of the push (TASK, LEAVE, ANNOUNCEMENT, ...), for the icon and where a tap goes.
    Type            NVARCHAR(40)         NULL,
    -- The push's data payload as a JSON object of strings.
    Data            NVARCHAR(2000)       NULL,
    CreatedUtc      DATETIME2(0)         NOT NULL CONSTRAINT DF_Notifications_CreatedUtc DEFAULT SYSUTCDATETIME(),
    ReadUtc         DATETIME2(0)         NULL
);
CREATE INDEX IX_Notifications_User ON dbo.Notifications (UserId, NotificationId DESC) INCLUDE (ReadUtc);
GO

-- ---------- Attendance corrections ----------
-- An admin may correct the times of any record (geofence or manual). The latest correction is kept on the row.
ALTER TABLE dbo.Attendance ADD
    EditedBy    INT           NULL CONSTRAINT FK_Attendance_EditedBy REFERENCES dbo.Users (UserId),
    EditedUtc   DATETIME2(0)  NULL,
    EditReason  NVARCHAR(500) NULL;
GO
