// Box capacity history (task dev-box-capacity-history). Additive: one table, no change to an existing one.
//  - device_stats: at most one sample every 5 minutes per box, taken from the heartbeats the box already sends
//    (src/cloud/services/device-stats.ts). host_free_mb is the LOWEST free memory and load1 the HIGHEST one-minute load seen
//    since the previous stored sample, so a short peak between two samples is not lost; browsers_running is the most
//    heartbeat accounts with a running browser in that span. Only numbers are stored: no account id, name or anything else
//    from the heartbeat's accounts list. Samples older than 90 days are deleted by the cloud's daily sweep.
//  - Tenant and dealership ids are on every row, like every table.
export const sql = `
CREATE TABLE device_stats (
  device_id         text NOT NULL REFERENCES devices(device_id),
  tenant_id         text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id     text NOT NULL REFERENCES dealerships(dealership_id),
  at                timestamptz NOT NULL,
  host_free_mb      integer NOT NULL CHECK (host_free_mb >= 0),
  host_total_mb     integer NOT NULL CHECK (host_total_mb > 0),
  load1             real NOT NULL CHECK (load1 >= 0),
  worker_rss_mb     integer CHECK (worker_rss_mb IS NULL OR worker_rss_mb >= 0),
  busy_accounts     integer CHECK (busy_accounts IS NULL OR busy_accounts >= 0),
  browsers_running  integer NOT NULL CHECK (browsers_running >= 0),
  PRIMARY KEY (device_id, at)
);

CREATE INDEX device_stats_at ON device_stats (at);
CREATE INDEX device_stats_tenant ON device_stats (tenant_id, dealership_id);
`;
