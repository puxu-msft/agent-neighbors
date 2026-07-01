// Hand-rolled ULID — zero-dependency (repo posture, ADR-017/ADR-023).
// 26-char Crockford base32 = 48-bit millisecond timestamp (10 chars) + 80-bit
// randomness (16 chars). Lexicographically sortable by time; monotonic within a
// millisecond by incrementing the random component. `now`/`rng` are injectable so
// tests get deterministic output without a fixed counter (spec P0-2).

const ENCODING = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // Crockford base32 (no I L O U)
const ENCODING_LEN = 32;
const TIME_LEN = 10;
const RANDOM_LEN = 16;
const MAX_TIME = 2 ** 48 - 1;

type Rng = () => number; // uniform in [0, 1)

function defaultRng(): number {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return buf[0] / 0x100000000;
}

function encodeTime(time: number, len: number): string {
  if (!Number.isFinite(time) || Math.floor(time) !== time || time < 0 || time > MAX_TIME) {
    throw new Error(`ulid: time out of range: ${time}`);
  }
  let out = "";
  for (let i = len - 1; i >= 0; i--) {
    const mod = time % ENCODING_LEN;
    out = ENCODING[mod] + out;
    time = (time - mod) / ENCODING_LEN;
  }
  return out;
}

function randomChars(len: number, rng: Rng): number[] {
  const out: number[] = [];
  for (let i = 0; i < len; i++) {
    let n = Math.floor(rng() * ENCODING_LEN);
    if (n >= ENCODING_LEN) n = ENCODING_LEN - 1; // rng() could theoretically return ~1
    out.push(n);
  }
  return out;
}

// Increment a base-32 digit array (most-significant first), with carry.
function incrementRandom(digits: number[]): number[] {
  const out = digits.slice();
  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i] < ENCODING_LEN - 1) {
      out[i]++;
      return out;
    }
    out[i] = 0; // carry into the next-higher digit
  }
  throw new Error("ulid: random overflow within a millisecond");
}

/**
 * A monotonic ULID generator. Within a single millisecond, successive ids share
 * the time prefix and increment the random suffix, so ids are strictly increasing.
 */
export function monotonicFactory(opts?: { now?: () => number; rng?: Rng }): () => string {
  const now = opts?.now ?? Date.now;
  const rng = opts?.rng ?? defaultRng;
  let lastTime = -1;
  let lastRandom: number[] = [];
  return (): string => {
    const t = now();
    if (t <= lastTime) {
      lastRandom = incrementRandom(lastRandom);
    } else {
      lastTime = t;
      lastRandom = randomChars(RANDOM_LEN, rng);
    }
    return encodeTime(lastTime, TIME_LEN) + lastRandom.map((d) => ENCODING[d]).join("");
  };
}

/** Default process-wide monotonic ULID (real clock + crypto entropy). */
export const ulid: () => string = monotonicFactory();
