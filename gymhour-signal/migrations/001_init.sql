-- Un error distinto. Las repeticiones suman en `occurrences`.
CREATE TABLE error_groups (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  app           TEXT        NOT NULL,
  fingerprint   TEXT        NOT NULL UNIQUE,
  kind          TEXT        NOT NULL CHECK (kind IN ('http', 'network', 'crash', 'js')),
  severity      TEXT        NOT NULL CHECK (severity IN ('FAILURE', 'VALIDATION')),
  method        TEXT,
  endpoint      TEXT,
  status        INTEGER,
  message       TEXT        NOT NULL,
  state         TEXT        NOT NULL DEFAULT 'OPEN' CHECK (state IN ('OPEN', 'RESOLVED')),
  occurrences   INTEGER     NOT NULL DEFAULT 0,
  first_seen    TIMESTAMPTZ NOT NULL,
  last_seen     TIMESTAMPTZ NOT NULL,
  resolved_at   TIMESTAMPTZ,
  resolved_by   TEXT,
  last_alert_at TIMESTAMPTZ
);
CREATE INDEX error_groups_list ON error_groups (state, severity, last_seen DESC);

-- Cada reporte recibido. El ID lo genera el navegador: reintentar no duplica.
CREATE TABLE error_events (
  id          UUID        PRIMARY KEY,
  group_id    BIGINT      NOT NULL REFERENCES error_groups (id) ON DELETE CASCADE,
  occurred_at TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  repeats     INTEGER     NOT NULL DEFAULT 1,
  -- Informados por el navegador, sin verificar.
  tenant_id   INTEGER,
  tenant_name TEXT,
  user_id     INTEGER,
  role        TEXT,
  screen      TEXT,
  path        TEXT,
  message     TEXT,
  stack       TEXT,
  request_id  TEXT,
  release     TEXT,
  user_agent  TEXT
);
CREATE INDEX error_events_group ON error_events (group_id, occurred_at DESC);
CREATE INDEX error_events_tenant ON error_events (tenant_id, group_id);
CREATE INDEX error_events_received ON error_events (received_at);

-- Mensajes de los usuarios. Copia su contexto: el evento se borra a los 90 días y el mensaje queda.
CREATE TABLE feedback (
  id          UUID        PRIMARY KEY,
  group_id    BIGINT      NOT NULL REFERENCES error_groups (id) ON DELETE CASCADE,
  event_id    UUID        NOT NULL,
  message     TEXT        NOT NULL,
  contact     TEXT,
  tenant_id   INTEGER,
  tenant_name TEXT,
  user_id     INTEGER,
  role        TEXT,
  screen      TEXT,
  created_at  TIMESTAMPTZ NOT NULL,
  read_at     TIMESTAMPTZ
);
CREATE INDEX feedback_group ON feedback (group_id, created_at DESC);
CREATE INDEX feedback_unread ON feedback (group_id) WHERE read_at IS NULL;

-- Contadores por ventana de tiempo: reportes por IP (hasheada), mails por hora y limpieza diaria.
CREATE TABLE counters (
  key          TEXT        NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  hits         INTEGER     NOT NULL,
  PRIMARY KEY (key, window_start)
);
