// A blank ESP32-S3/C3 on its built-in USB restarts over and over, and drops off USB each time.
// The browser then treats it as a new port, and the one the user picked is dead for good. Left
// alone, esp-web-tools answers that with "Serial port is not ready", or a "Connecting" spinner
// that never ends. This makes the installer follow the board when it comes back.
import type { ESPLoader } from 'esptool-js';

/** The parts of Web Serial's SerialPort used here. */
export interface Port {
  readonly readable: ReadableStream<Uint8Array> | null;
  readonly writable: WritableStream<Uint8Array> | null;
  open(options: object): Promise<void>;
  close(): Promise<void>;
  setSignals(signals: object): Promise<void>;
  getInfo(): { usbVendorId?: number; usbProductId?: number };
}
type GetPorts = () => Promise<Port[]>;

const OPEN_MS = 10_000;
const CONNECT_MS = 20_000;
const RETRY_MS = 100;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** True for the errors Web Serial gives when the board has gone away. */
export function isPortLost(err: unknown): boolean {
  const name = (err as { name?: string } | null)?.name;
  return name === 'NetworkError' || name === 'InvalidStateError';
}

/** Stands in for the picked port, and moves to the board's new port when it reconnects. */
export class FollowingPort implements Port {
  private ready: Promise<void>;
  private canFollow = false;
  private turn = 0;

  constructor(private port: Port, private getPorts: GetPorts) {
    // With another board of the same kind plugged in we couldn't tell which one came back, and
    // installing can erase a board. So then only the picked port will do.
    this.ready = this.lookalikes().then((p) => { this.canFollow = p.length === 0; }, () => {});
  }

  get readable() { return this.port.readable; }
  get writable() { return this.port.writable; }
  getInfo() { return this.port.getInfo(); }
  setSignals(signals: object) { return this.port.setSignals(signals); }

  private async lookalikes(): Promise<Port[]> {
    const { usbVendorId, usbProductId } = this.port.getInfo();
    if (usbVendorId === undefined) return [];
    return (await this.getPorts()).filter((p) => {
      const info = p.getInfo();
      return p !== this.port && info.usbVendorId === usbVendorId && info.usbProductId === usbProductId;
    });
  }

  /** Keeps trying for a while: the board may be between two restarts. */
  async open(options: object): Promise<void> {
    const turn = ++this.turn;
    await this.ready;
    const deadline = Date.now() + OPEN_MS;
    for (;;) {
      if (turn !== this.turn) throw new DOMException('Superseded.', 'AbortError');
      if (this.port.readable && !this.port.readable.locked) return; // already open
      const back = this.canFollow ? await this.lookalikes().catch(() => []) : [];
      let error: unknown;
      for (const port of back.length === 1 ? [back[0], this.port] : [this.port]) {
        try {
          await port.open(options);
          if (turn !== this.turn) { await port.close().catch(() => {}); break; }
          this.port = port;
          return;
        } catch (err) { error = err; }
      }
      if (turn === this.turn && Date.now() >= deadline) throw error;
      await sleep(RETRY_MS);
    }
  }

  /** Never fails: closing a port that is closed or gone is fine. */
  async close(): Promise<void> {
    this.turn++;
    await this.port.close().catch(() => {});
  }
}

type Loader = Pick<ESPLoader, 'connect' | 'transport'>;

/** Make esptool-js start connecting over when the board drops off USB meanwhile. Idempotent. */
export function retryLostConnects(LoaderClass: { prototype: Loader }): void {
  const proto = LoaderClass.prototype as Loader & { __retriesLost?: true };
  if (proto.__retriesLost) return;
  proto.__retriesLost = true;
  const { connect } = proto;
  proto.connect = async function (this: Loader, ...args) {
    const deadline = Date.now() + CONNECT_MS;
    for (;;) {
      try {
        return await connect.apply(this as ESPLoader, args);
      } catch (err) {
        if (!isPortLost(err)) throw err;
        const transport = this.transport as unknown as {
          device: Port; reader?: ReadableStreamDefaultReader;
        };
        try { transport.reader?.releaseLock(); } catch { /* already released */ }
        transport.reader = undefined;
        await transport.device.close().catch(() => {});
        if (Date.now() >= deadline) throw err;
        await sleep(RETRY_MS);
      }
    }
  };
}

/** The private parts of esp-web-tools' install dialog used here. */
interface Dialog extends EventTarget {
  port: Port;
  manifestPath: string;
  _manifest?: object;
  _client?: unknown;
  _info?: unknown;
  _state: string;
  _error?: string;
  _installState?: { state: string };
  _initialize(justInstalled?: boolean): Promise<void>;
  willUpdate(changed: Map<string, unknown>): void;
}

/**
 * Make the install dialog use a FollowingPort, and skip its search for Improv, a WiFi setup
 * protocol our firmware doesn't have. That search is what fails when the board drops off USB;
 * nothing else needs the port before the install starts. Idempotent.
 */
export function followBoardInDialog(
  DialogClass: { prototype: unknown },
  getPorts: GetPorts = () => (navigator as unknown as { serial: { getPorts: GetPorts } }).serial.getPorts(),
): void {
  const proto = DialogClass.prototype as Dialog & { __follows?: true };
  if (proto.__follows) return;
  proto.__follows = true;
  const { willUpdate } = proto;

  proto._initialize = async function (this: Dialog) {
    if (!(this.port instanceof FollowingPort)) {
      const port = new FollowingPort(this.port, getPorts);
      this.port = port;
      this.addEventListener('closed', () => { void port.close(); }, { once: true });
    }
    this._info = undefined;
    try {
      if (!this._manifest) {
        const r = await fetch(new URL(this.manifestPath, location.href));
        if (!r.ok) throw new Error(String(r.status));
        this._manifest = await r.json();
      }
      this._client = null; // no Improv
    } catch {
      this._state = 'ERROR';
      this._error = 'Failed to download manifest';
    }
  };
  // Once it's written it's done; don't wait for the port to open again.
  proto.willUpdate = function (this: Dialog, changed) {
    willUpdate.call(this, changed);
    if (this._installState?.state === 'finished' && this._client === undefined) this._client = null;
  };
}
