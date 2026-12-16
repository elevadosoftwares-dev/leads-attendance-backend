-- 008_multi_office_teams.sql: several offices, admins scoped to offices, teams, and tasks with several assignees.

-- ---------- Company settings ----------
-- The timezone was stored on "the" office. With several offices it becomes one company-wide setting
-- (work dates, lateness and the job schedules all use it).
CREATE TABLE dbo.CompanySettings (
    Id          TINYINT       NOT NULL CONSTRAINT PK_CompanySettings PRIMARY KEY
                                       CONSTRAINT CK_CompanySettings_SingleRow CHECK (Id = 1),
    Timezone    NVARCHAR(64)  NOT NULL CONSTRAINT DF_CompanySettings_Timezone DEFAULT N'Asia/Singapore',
    UpdatedUtc  DATETIME2(0)  NOT NULL CONSTRAINT DF_CompanySettings_UpdatedUtc DEFAULT SYSUTCDATETIME()
);
GO

INSERT INTO dbo.CompanySettings (Id, Timezone)
SELECT 1, COALESCE((SELECT TOP (1) Timezone FROM dbo.Offices ORDER BY OfficeId), N'Asia/Singapore');
GO

ALTER TABLE dbo.Offices DROP CONSTRAINT DF_Offices_Timezone;
GO
ALTER TABLE dbo.Offices DROP COLUMN Timezone;
GO

-- ---------- Offices ----------
-- Offices are retired rather than deleted, so attendance recorded there keeps its office.
ALTER TABLE dbo.Offices ADD IsActive BIT NOT NULL CONSTRAINT DF_Offices_IsActive DEFAULT 1;
GO

-- Users.OfficeId stays the home office. These are the other offices a user is linked to:
-- for an employee, where they may also clock in; for an admin, other offices they manage.
CREATE TABLE dbo.UserOffices (
    UserId      INT           NOT NULL CONSTRAINT FK_UserOffices_Users REFERENCES dbo.Users (UserId),
    OfficeId    INT           NOT NULL CONSTRAINT FK_UserOffices_Offices REFERENCES dbo.Offices (OfficeId),
    CreatedUtc  DATETIME2(0)  NOT NULL CONSTRAINT DF_UserOffices_CreatedUtc DEFAULT SYSUTCDATETIME(),
    CONSTRAINT PK_UserOffices PRIMARY KEY (UserId, OfficeId)
);
CREATE INDEX IX_UserOffices_OfficeId ON dbo.UserOffices (OfficeId);
CREATE INDEX IX_Users_OfficeId ON dbo.Users (OfficeId) INCLUDE (Role, IsActive, Name);
GO

-- The office whose geofence a shift was clocked in at. Existing shifts get the user's home office.
ALTER TABLE dbo.Attendance ADD OfficeId INT NULL CONSTRAINT FK_Attendance_Offices REFERENCES dbo.Offices (OfficeId);
GO
UPDATE a SET a.OfficeId = u.OfficeId FROM dbo.Attendance a JOIN dbo.Users u ON u.UserId = a.UserId;
GO

-- ---------- Teams ----------
CREATE TABLE dbo.Teams (
    TeamId      INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_Teams PRIMARY KEY,
    Name        NVARCHAR(100)     NOT NULL,
    OfficeId    INT               NOT NULL CONSTRAINT FK_Teams_Offices REFERENCES dbo.Offices (OfficeId),
    IsActive    BIT               NOT NULL CONSTRAINT DF_Teams_IsActive DEFAULT 1,
    CreatedBy   INT               NOT NULL CONSTRAINT FK_Teams_CreatedBy REFERENCES dbo.Users (UserId),
    CreatedUtc  DATETIME2(0)      NOT NULL CONSTRAINT DF_Teams_CreatedUtc DEFAULT SYSUTCDATETIME(),
    UpdatedUtc  DATETIME2(0)      NOT NULL CONSTRAINT DF_Teams_UpdatedUtc DEFAULT SYSUTCDATETIME()
);
CREATE INDEX IX_Teams_OfficeId ON dbo.Teams (OfficeId) WHERE IsActive = 1;
GO

CREATE TABLE dbo.TeamMembers (
    TeamId      INT           NOT NULL CONSTRAINT FK_TeamMembers_Teams REFERENCES dbo.Teams (TeamId),
    UserId      INT           NOT NULL CONSTRAINT FK_TeamMembers_Users REFERENCES dbo.Users (UserId),
    CreatedUtc  DATETIME2(0)  NOT NULL CONSTRAINT DF_TeamMembers_CreatedUtc DEFAULT SYSUTCDATETIME(),
    CONSTRAINT PK_TeamMembers PRIMARY KEY (TeamId, UserId)
);
CREATE INDEX IX_TeamMembers_UserId ON dbo.TeamMembers (UserId);
GO

-- ---------- Tasks with several assignees ----------
-- Each assignee has their own progress and due date (carry-over moves only that person's part).
-- Tasks.Status / CompletedUtc become the roll-up: COMPLETED once every assignee has finished.
CREATE TABLE dbo.TaskAssignees (
    TaskId        INT           NOT NULL CONSTRAINT FK_TaskAssignees_Tasks REFERENCES dbo.Tasks (TaskId),
    UserId        INT           NOT NULL CONSTRAINT FK_TaskAssignees_Users REFERENCES dbo.Users (UserId),
    Status        NVARCHAR(20)  NOT NULL CONSTRAINT DF_TaskAssignees_Status DEFAULT N'TODO'
                                CONSTRAINT CK_TaskAssignees_Status
                                CHECK (Status IN (N'TODO', N'IN_PROGRESS', N'COMPLETED', N'CARRIED_OVER')),
    DueUtc        DATETIME2(0)  NOT NULL,
    DueWorkDate   DATE          NOT NULL,
    CompletedUtc  DATETIME2(0)  NULL,
    CreatedUtc    DATETIME2(0)  NOT NULL CONSTRAINT DF_TaskAssignees_CreatedUtc DEFAULT SYSUTCDATETIME(),
    UpdatedUtc    DATETIME2(0)  NOT NULL CONSTRAINT DF_TaskAssignees_UpdatedUtc DEFAULT SYSUTCDATETIME(),
    CONSTRAINT PK_TaskAssignees PRIMARY KEY (TaskId, UserId),
    CONSTRAINT CK_TaskAssignees_CompletedUtc CHECK ((Status = N'COMPLETED' AND CompletedUtc IS NOT NULL)
                                                   OR (Status <> N'COMPLETED' AND CompletedUtc IS NULL))
);
CREATE INDEX IX_TaskAssignees_User_DueWorkDate ON dbo.TaskAssignees (UserId, DueWorkDate) INCLUDE (Status, DueUtc);
GO

INSERT INTO dbo.TaskAssignees (TaskId, UserId, Status, DueUtc, DueWorkDate, CompletedUtc)
SELECT TaskId, AssigneeId, Status, DueUtc, DueWorkDate, CompletedUtc FROM dbo.Tasks;
GO

-- The team a task was assigned through, if any (its members were copied into TaskAssignees).
ALTER TABLE dbo.Tasks ADD TeamId INT NULL CONSTRAINT FK_Tasks_Teams REFERENCES dbo.Teams (TeamId);
GO

DROP INDEX IX_Tasks_Assignee_DueWorkDate ON dbo.Tasks;
ALTER TABLE dbo.Tasks DROP CONSTRAINT FK_Tasks_Assignee;
GO
ALTER TABLE dbo.Tasks DROP COLUMN AssigneeId;
GO
