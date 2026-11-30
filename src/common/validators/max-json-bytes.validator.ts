import { ValidateBy, ValidationOptions, buildMessage } from 'class-validator';
import { callsHardeningOn } from '../utils/calls-flag.util';

/**
 * Calls C0 (study G4): a real SDP offer/answer is 2-10 KB (flutter_webrtc audio+video with trickle ICE); 32 KB leaves
 * room for many codecs and non-trickle offers while still stopping a socket from relaying megabytes to another user.
 */
export const CALL_SIGNAL_MAX_BYTES = 32 * 1024;

/** The UTF-8 size of a value as JSON, or -1 when it is not a string, a plain object or an array (or cannot be serialized). */
export function jsonBytes(value: unknown): number {
  if (
    typeof value !== 'string' &&
    (typeof value !== 'object' || value === null)
  )
    return -1;
  try {
    const json = JSON.stringify(value);
    return json === undefined ? -1 : Buffer.byteLength(json, 'utf8');
  } catch {
    return -1; // a cycle or a BigInt: not something a client sends as JSON
  }
}

/**
 * The value is a string, an object or an array whose JSON is at most `max` bytes. Relayed opaque payloads (WebRTC
 * signals) must not let one socket push megabytes through the server to another user.
 */
export function MaxJsonBytes(
  max: number,
  validationOptions?: ValidationOptions,
): PropertyDecorator {
  return ValidateBy(
    {
      name: 'maxJsonBytes',
      constraints: [max],
      validator: {
        validate: (value: unknown): boolean => {
          // server flag off: as before C0 (any defined signal is relayed)
          if (!callsHardeningOn()) return true;
          const n = jsonBytes(value);
          return n >= 0 && n <= max;
        },
        defaultMessage: buildMessage(
          () =>
            `The call signal is invalid or too large!||ទិន្នន័យការហៅមិនត្រឹមត្រូវ ឬធំពេក!`,
          validationOptions,
        ),
      },
    },
    validationOptions,
  );
}
