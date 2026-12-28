/**
 * Reading the accounts once for a whole answer.
 *
 * What accounts there are, and which is in use, is read from disk each time
 * it is asked: a sign-in changes it at any moment, from outside. Asked for
 * every chat of a list, that was a second in which the daemon did nothing
 * else. Within `inOneLook` a thing is read once and remembered to its end.
 */
let seen: Map<object, Map<string, unknown>> | null = null;

/** Runs `answer`, which must be synchronous: nothing may change while things are remembered. */
export function inOneLook<T>(answer: () => T): T {
  if (seen) return answer();
  seen = new Map();
  try {
    return answer();
  } finally {
    seen = null;
  }
}

/** `read`, or within one look what it said before, for this `owner` and `what`. */
export function look<T>(owner: object, what: string, read: () => T): T {
  if (!seen) return read();
  let known = seen.get(owner);
  if (!known) seen.set(owner, (known = new Map()));
  if (!known.has(what)) known.set(what, read());
  return known.get(what) as T;
}
