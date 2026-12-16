-- 010_office_gps_accuracy.sql: the GPS accuracy needed to clock in becomes an office setting.
-- It was one server-wide value (MAX_GPS_ACCURACY_METERS, 50 m). Each office now has its own, starting at 50 m,
-- so the super admin can tune it next to the geofence radius (e.g. a little looser for a deep indoor site).

ALTER TABLE dbo.Offices
    ADD MaxAccuracyMeters INT NOT NULL
        CONSTRAINT DF_Offices_MaxAccuracyMeters DEFAULT 50
        CONSTRAINT CK_Offices_MaxAccuracyMeters CHECK (MaxAccuracyMeters BETWEEN 10 AND 200);
