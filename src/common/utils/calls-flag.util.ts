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

/**
 * Calls C1 server flag (CEO T8 Yes + calls D1-D5 Yes): CHAT_CALLS=on turns on what the web's 1:1 voice calls add on
 * the server: the conversation hash on call payloads (optional field), the missed-call notice to the OMS api (the bell)
 * and the trusted client's call audit read (GET v1/server/calls, 404 while off). Off (the default, anything but "on")
 * = the call module answers exactly as before C1, so the installed app (1.3.1) sees nothing new.
 */
export function callsC1On(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CHAT_CALLS?.trim().toLowerCase() === 'on';
}
