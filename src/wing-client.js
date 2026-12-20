import dgram from "node:dgram";
import { decodeOscMessage, encodeOscMessage } from "./osc.js";

// Built-in default verify tolerances, per parameter type. After a set, the desk is
// read back and the value is considered "landed" if it is within this tolerance of
// the target. Units match the parameter: fader/reverb/delay in dB or ms, pan in the
// WING's -100..+100 units, mute as an on/off step (0/1). Each is overridable via an
// environment variable (see wingToleranceFor).
export const WING_DEFAULT_TOLERANCES = {
  fader: 0.15, // dB
  pan: 1, //     WING pan units
  mute: 0.5, //  0/1 step — anything < 0.5 confirms the exact state
  delay: 1, //   ms
  reverb: 0.15,
  default: 0.15
};

function toNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

// Classify a WING OSC address into a parameter type for tolerance lookup.
export function wingParameterType(address = "") {
  const a = String(address).toLowerCase();
  if (/\/mute$/.test(a)) return "mute";
  if (/\/pan$/.test(a)) return "pan";
  if (/\/fdr$/.test(a) || /\/mix\/fader$/.test(a) || a.includes("fader")) return "fader";
  if (a.includes("dly") || a.includes("delay")) return "delay";
  if (a.includes("/fx/") || a.includes("reverb") || a.includes("decay")) return "reverb";
  return "default";
}

// Resolve the verify tolerance for an address. Precedence: explicit override >
// per-parameter env var (WING_TOLERANCE_<TYPE>) > built-in default. Environment
// variable names: WING_TOLERANCE_FADER, WING_TOLERANCE_PAN, WING_TOLERANCE_MUTE,
// WING_TOLERANCE_DELAY, WING_TOLERANCE_REVERB, WING_TOLERANCE_DEFAULT.
export function wingToleranceFor(address = "", override) {
  if (override !== undefined && override !== null && Number.isFinite(Number(override))) {
    return Number(override);
  }
  const type = wingParameterType(address);
  const envKey = `WING_TOLERANCE_${type.toUpperCase()}`;
  return toNumber(process.env[envKey], WING_DEFAULT_TOLERANCES[type] ?? WING_DEFAULT_TOLERANCES.default);
}

// A WING GET reply comes back as a tuple: [displayString, normalizedFloat, value].
// A WING *set*, however, expects a single scalar (the value only) — replaying the
// whole 3-element reply tuple is silently ignored by the desk (verified live: the
// fader does not move). When a stored command's args still look like a GET reply
// tuple, collapse them to the final numeric value and send that as a single
// argument: an integer for on/off params like mute, a float otherwise.
export function toWingSetArgs(command = {}) {
  const address = command.address || "";
  const args = Array.isArray(command.args) ? command.args : [];
  const isMute = /\/mute$/i.test(address);

  const looksLikeGetTuple =
    args.length === 3 &&
    typeof args[0] === "string" &&
    typeof args[1] === "number" &&
    typeof args[2] === "number";

  if (looksLikeGetTuple) {
    const value = args[2];
    return [{ type: isMute ? "i" : "f", value: isMute ? Math.round(value) : value }];
  }

  // Already a scalar / hand-authored command: pass through, but keep mute as int.
  if (isMute && args.length === 1 && typeof args[0] === "number") {
    return [{ type: "i", value: Math.round(args[0]) }];
  }

  return args;
}

export class WingClient {
  constructor({
    host = process.env.WING_IP,
    port = process.env.WING_PORT || 2223,
    timeoutMs = process.env.WING_TIMEOUT_MS || 2000,
    retries = process.env.WING_RETRIES ?? 2
  } = {}) {
    if (!host) {
      throw new Error("A WING IP address is required. Set WING_IP or pass --wing-host.");
    }

    this.host = host;
    this.port = Number(port);
    this.timeoutMs = Number(timeoutMs);
    this.retries = Number(retries);
    this.socket = dgram.createSocket("udp4");
    this._messageHandlers = [];
    this._keepAliveTimer = null;
    this._ready = false;

    this.socket.on("message", (message) => {
      let decoded;
      try {
        decoded = decodeOscMessage(message);
      } catch {
        return;
      }
      for (const handler of [...this._messageHandlers]) {
        handler(decoded);
      }
    });

    // The WING answers plain OSC GET queries on UDP 2223 immediately, with no
    // subscription required. (The X32 "/xremote" verb is NOT understood by the
    // WING and is silently ignored.) "/?" is the WING-native discovery/keep-alive
    // verb: the desk replies with an identity message, which both confirms
    // reachability and keeps any NAT/socket mapping warm between pulls.
    this._sendRaw("/?");
    this._ready = true;
    this._readyPromise = Promise.resolve();
    this._keepAliveTimer = setInterval(() => this._sendRaw("/?"), 8000);
  }

  _sendRaw(address, args = []) {
    const packet = encodeOscMessage(address, args);
    this.socket.send(packet, this.port, this.host);
  }

  send(address, args = []) {
    const packet = encodeOscMessage(address, args);
    return new Promise((resolve, reject) => {
      this.socket.send(packet, this.port, this.host, (error) => {
        if (error) { reject(error); return; }
        resolve({ bytes: packet.length, address, args });
      });
    });
  }

  // Send a value AND verify it landed. UDP set messages are fire-and-forget, so a
  // single dropped packet silently does nothing. This sends the value, reads the
  // address back, and confirms the desk now reports (approximately) the target
  // value, retrying a few times. Returns { confirmed, actual } — confirmed is
  // true/false when the value is numeric and verifiable, or null when the command
  // has no single numeric value to check (best-effort send only).
  async sendConfirmed(address, args = [], { attempts, tolerance } = {}) {
    const scalar = args.length === 1 && args[0] && typeof args[0].value === "number"
      ? args[0].value
      : null;

    if (scalar === null) {
      // Nothing to verify (multi-arg or non-numeric) — best-effort single send.
      await this.send(address, args);
      return { confirmed: null, actual: null };
    }

    const tol = wingToleranceFor(address, tolerance);
    const maxAttempts = Number(attempts ?? process.env.WING_SEND_ATTEMPTS ?? 3);
    let lastActual = null;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      await this.send(address, args);
      try {
        const reply = await this.request(address);
        const replyArgs = reply.message.args || [];
        const actual = replyArgs.length && typeof replyArgs[replyArgs.length - 1] === "number"
          ? replyArgs[replyArgs.length - 1]
          : null;
        if (actual !== null) {
          lastActual = actual;
          if (Math.abs(actual - scalar) <= tol) {
            return { confirmed: true, actual };
          }
        }
      } catch {
        // read-back dropped too — loop and resend
      }
    }

    return { confirmed: false, actual: lastActual };
  }

  async request(address, args = []) {
    if (!this._ready) await this._readyPromise;

    // UDP has no delivery guarantee: a single dropped query or reply (common on
    // Wi-Fi or when the desk is busy) would otherwise surface as a hard timeout.
    // Retry the GET a few times before giving up.
    let lastError;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      try {
        return await this._requestOnce(address, args);
      } catch (error) {
        lastError = error;
      }
    }

    throw lastError;
  }

  _requestOnce(address, args = []) {
    return new Promise((resolve, reject) => {
      const handler = (decoded) => {
        if (decoded.address.toLowerCase() === address.toLowerCase()) {
          cleanup();
          resolve({ remote: `${this.host}:${this.port}`, message: decoded });
        }
      };

      const cleanup = () => {
        clearTimeout(timer);
        this._messageHandlers = this._messageHandlers.filter((h) => h !== handler);
      };

      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Timed out waiting for ${address} from ${this.host}:${this.port}.`));
      }, this.timeoutMs);

      this._messageHandlers.push(handler);
      this.send(address, args).catch((error) => {
        cleanup();
        reject(error);
      });
    });
  }

  async pullSettings(settings = []) {
    const results = [];

    for (const setting of settings) {
      try {
        const response = await this.request(setting.address, setting.args || []);
        results.push({
          ...setting,
          ok: true,
          responseAddress: response.message.address,
          value: response.message.args
        });
      } catch (error) {
        results.push({
          ...setting,
          ok: false,
          error: error.message
        });
      }
    }

    return results;
  }

  close() {
    if (this._keepAliveTimer) {
      clearInterval(this._keepAliveTimer);
      this._keepAliveTimer = null;
    }
    try { this.socket.close(); } catch {}
  }
}

// Singleton — keeps the WING discovery (/?) keep-alive alive across requests
let _instance = null;

export function getWingClient(opts = {}) {
  const host = opts.host || process.env.WING_IP;
  const port = Number(opts.port || process.env.WING_PORT || 2223);
  const timeoutMs = Number(opts.timeoutMs ?? process.env.WING_TIMEOUT_MS ?? 2000);
  const retries = Number(opts.retries ?? process.env.WING_RETRIES ?? 2);
  if (
    _instance &&
    (_instance.host !== host ||
      _instance.port !== port ||
      _instance.timeoutMs !== timeoutMs ||
      _instance.retries !== retries)
  ) {
    _instance.close();
    _instance = null;
  }

  if (!_instance) {
    _instance = new WingClient({ ...opts, host, port, timeoutMs, retries });
  }
  return _instance;
}
