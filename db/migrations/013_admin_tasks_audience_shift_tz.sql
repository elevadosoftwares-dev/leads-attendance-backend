-- Announcements for admins only: the super admin can post to everyone (ALL) or to admins only (ADMINS).
ALTER TABLE dbo.Announcements ADD Audience NVARCHAR(10) NOT NULL
    CONSTRAINT DF_Announcements_Audience DEFAULT N'ALL'
    CONSTRAINT CK_Announcements_Audience CHECK (Audience IN (N'ALL', N'ADMINS'));
GO

-- The company timezone a shift was clocked in under (IANA name). Clock times are stored in UTC; this keeps a
-- shift's local times (and its 23:59 auto clock-out) as they were if the super admin later changes the timezone.
-- NULL for shifts recorded before this column existed: those use the current company timezone.
ALTER TABLE dbo.Attendance ADD Timezone NVARCHAR(64) NULL;
GO

-- Admins are not team members: teams hold employees, and a promoted employee leaves their teams.
DELETE tm FROM dbo.TeamMembers tm
  JOIN dbo.Users u ON u.UserId = tm.UserId
 WHERE u.Role <> N'EMPLOYEE';
GO
