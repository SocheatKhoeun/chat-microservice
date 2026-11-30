/**
 * Calls C0 server flag (CEO rule 2026-11-30: calls work must never break or force an update of the installed mobile
 * app). CHAT_CALLS_HARDENING=on turns on the C0 call checks (block check, signal bound, call rate limits, ring timeout,
 * end calls on revoke). Off (the default, anything but "on") = the call module behaves exactly as before C0.
 */
export function callsHardeningOn(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.CHAT_CALLS_HARDENING?.trim().toLowerCase() === 'on';
}
