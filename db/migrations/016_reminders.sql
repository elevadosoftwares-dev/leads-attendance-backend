-- ---------- Reminders ----------
-- Each person is reminded once before a task part is due and once when it becomes overdue. The columns hold the due
-- time the reminder was sent for, so a part whose due time moves (carried over, edited, reassigned) is reminded again.
ALTER TABLE dbo.TaskAssignees ADD
    DueSoonRemindedFor DATETIME2(0) NULL,
    OverdueRemindedFor DATETIME2(0) NULL;
GO

-- An open shift whose person is past their shift end is reminded to clock out once.
ALTER TABLE dbo.Attendance ADD
    ClockOutRemindedUtc DATETIME2(0) NULL;
GO
