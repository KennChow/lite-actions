ALTER TABLE device_occupancy_readings ADD COLUMN occupants_json TEXT;
ALTER TABLE device_occupancy_intervals ADD COLUMN occupants_json TEXT;
ALTER TABLE device_group_states ADD COLUMN occupants_json TEXT;
ALTER TABLE device_group_states ADD COLUMN cards_json TEXT;

CREATE TABLE host_runtime_states (
  pool_name TEXT NOT NULL,
  host_id TEXT NOT NULL,
  qrun_effective_timeout_sec INTEGER,
  qrun_policy_json TEXT,
  reported_at INTEGER NOT NULL,
  PRIMARY KEY (pool_name, host_id)
);

DROP TRIGGER IF EXISTS device_occupancy_first_reading;
DROP TRIGGER IF EXISTS device_occupancy_next_reading;

CREATE TRIGGER device_occupancy_first_reading
AFTER INSERT ON device_occupancy_readings
WHEN NEW.state='busy'
BEGIN
  INSERT INTO device_occupancy_intervals(worker_id,pool_name,host_id,devices_json,started_at,last_busy_at,occupants_json)
  VALUES (NEW.worker_id,NEW.pool_name,NEW.host_id,NEW.devices_json,NEW.observed_at,NEW.observed_at,NEW.occupants_json);
END;

CREATE TRIGGER device_occupancy_next_reading
AFTER UPDATE ON device_occupancy_readings
BEGIN
  -- A gap longer than two 120-second polls plus probe time breaks the evidence.
  -- A change in attributed occupants closes the current interval cleanly and starts a new one.
  UPDATE device_occupancy_intervals
  SET ended_at=CASE WHEN NEW.observed_at-OLD.observed_at<=300 AND (
        NEW.state='idle' OR (NEW.state='busy' AND COALESCE(NEW.occupants_json,'')<>COALESCE(OLD.occupants_json,''))
      ) THEN NEW.observed_at END,
      close_reason=CASE WHEN NEW.observed_at-OLD.observed_at<=300 AND (
        NEW.state='idle' OR (NEW.state='busy' AND COALESCE(NEW.occupants_json,'')<>COALESCE(OLD.occupants_json,''))
      ) THEN 'idle' ELSE 'unobserved' END
  WHERE worker_id=NEW.worker_id AND pool_name=NEW.pool_name AND host_id=NEW.host_id AND devices_json=NEW.devices_json
    AND close_reason IS NULL
    AND (NEW.state<>'busy' OR NEW.observed_at-OLD.observed_at>300 OR COALESCE(NEW.occupants_json,'')<>COALESCE(OLD.occupants_json,''));

  UPDATE device_occupancy_intervals SET last_busy_at=NEW.observed_at
  WHERE worker_id=NEW.worker_id AND pool_name=NEW.pool_name AND host_id=NEW.host_id AND devices_json=NEW.devices_json
    AND close_reason IS NULL AND NEW.state='busy';

  INSERT INTO device_occupancy_intervals(worker_id,pool_name,host_id,devices_json,started_at,last_busy_at,occupants_json)
  SELECT NEW.worker_id,NEW.pool_name,NEW.host_id,NEW.devices_json,NEW.observed_at,NEW.observed_at,NEW.occupants_json
  WHERE NEW.state='busy' AND NOT EXISTS (
    SELECT 1 FROM device_occupancy_intervals
    WHERE worker_id=NEW.worker_id AND pool_name=NEW.pool_name AND host_id=NEW.host_id AND devices_json=NEW.devices_json
      AND close_reason IS NULL
  );
END;
