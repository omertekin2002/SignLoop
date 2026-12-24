// Apart from dispatch.ts, so that reading a turn loads no Workflow code.

/** For a run `r`. An owner wait is never due, and a wait without an end stores 'infinity'. */
export const TURN_DUE = `r.runtime_version>=4 AND r.completed_at IS NULL AND r.status<>'needs_input'
  AND (r.status<>'waiting' OR r.next_wake_at<=clock_timestamp()) AND r.recover_at<=clock_timestamp()
  AND (r.delivery_until IS NULL OR r.delivery_until<=clock_timestamp())
  AND (r.lease_until IS NULL OR r.lease_until<=clock_timestamp())`;
