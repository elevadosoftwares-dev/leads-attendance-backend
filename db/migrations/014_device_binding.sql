-- Device binding. Each clock-in and clock-out records the phone it was made on, and every employee has one
-- registered phone (the first one they clock in from, until an admin resets it). Clock-ins are never refused over
-- the device: a clock-in on someone else's phone, on a phone another person used the same day, or on a phone other
-- than the registered one is only flagged for admins (suspicious clock-ins report).
--
-- Phones are identified by a SHA-256 hash of the app's device id; the raw id is never stored.

ALTER TABLE dbo.Users ADD
    DeviceHash          CHAR(64)      NULL,
    DeviceName          NVARCHAR(100) NULL,
    DevicePlatform      NVARCHAR(10)  NULL,
    DeviceRegisteredUtc DATETIME2(0)  NULL;
GO

-- InDeviceCheck: how the clock-in phone compared with the person's registered phone at that moment.
--   MATCH       the registered phone
--   REGISTERED  first clock-in with device info: this phone became the registered one
--   MISMATCH    a different phone from the registered one
--   OTHER_USER  a phone registered to another active person
--   MISSING     the app sent no device info (an older app version, or a direct API call)
-- NULL for records made before device binding, and for records an admin entered by hand.
ALTER TABLE dbo.Attendance ADD
    InDeviceHash      CHAR(64)      NULL,
    InDeviceName      NVARCHAR(100) NULL,
    InDevicePlatform  NVARCHAR(10)  NULL,
    InDeviceCheck     NVARCHAR(12)  NULL
        CONSTRAINT CK_Attendance_InDeviceCheck
        CHECK (InDeviceCheck IN (N'MATCH', N'REGISTERED', N'MISMATCH', N'OTHER_USER', N'MISSING')),
    OutDeviceHash     CHAR(64)      NULL,
    OutDeviceName     NVARCHAR(100) NULL,
    OutDevicePlatform NVARCHAR(10)  NULL;
GO

-- "Which other people used this phone on this day" and "who is this phone registered to".
CREATE INDEX IX_Attendance_WorkDate_InDevice ON dbo.Attendance (WorkDate, InDeviceHash)
    INCLUDE (UserId, OutDeviceHash) WHERE InDeviceHash IS NOT NULL;
GO
CREATE INDEX IX_Attendance_WorkDate_OutDevice ON dbo.Attendance (WorkDate, OutDeviceHash)
    INCLUDE (UserId, InDeviceHash) WHERE OutDeviceHash IS NOT NULL;
GO
CREATE INDEX IX_Users_DeviceHash ON dbo.Users (DeviceHash) WHERE DeviceHash IS NOT NULL;
GO
