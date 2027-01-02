import { describe, expect, it } from 'vitest';
import { ESPLoader } from 'esptool-js';
import { FollowingPort, followBoardInDialog, retryLostConnects, type Port } from '$lib/usbReconnect';

const lost = () => new DOMException('The device has been lost.', 'NetworkError');

class FakePort implements Port {
  readable: ReadableStream<Uint8Array> | null = null;
  writable: WritableStream<Uint8Array> | null = null;
  dead = false;
  constructor(private pid = 0x1001) {}
  async open() {
    if (this.dead) throw lost();
    if (this.readable) throw new DOMException('already open', 'InvalidStateError');
    this.readable = new ReadableStream();
  }
  async close() {
    if (!this.readable) throw new DOMException('already closed', 'InvalidStateError');
    this.readable = null;
  }
  async setSignals() { if (!this.readable) throw lost(); }
  getInfo() { return { usbVendorId: 0x303a, usbProductId: this.pid }; }
  unplug() { this.dead = true; this.readable = null; }
}

describe('USB installer: a board that drops off USB', () => {
  it('opens the port the board came back as', async () => {
    const old = new FakePort(), back = new FakePort();
    let ports: Port[] = [old, new FakePort(0x7523)];
    const port = new FollowingPort(old, async () => ports);
    await new Promise((r) => setTimeout(r));
    old.unplug();
    ports = [];
    setTimeout(() => { ports = [back]; }, 150);
    await port.close(); // a dead port closes without complaint
    await port.open({});
    expect(back.readable).not.toBeNull();
    expect(port.readable).toBe(back.readable);
  });

  it('never moves to another board of the same kind that was there all along', async () => {
    const old = new FakePort(), other = new FakePort();
    const port = new FollowingPort(old, async () => [old, other]);
    old.dead = true;
    const opening = port.open({}).catch((e) => e.name);
    await new Promise((r) => setTimeout(r, 300));
    expect(other.readable).toBeNull();
    await port.close(); // also gives up on the open
    expect(await opening).toBe('AbortError');
  });

  it('connects again when the board is lost meanwhile, but not for other errors', async () => {
    let calls = 0;
    let errors: unknown[] = [lost(), lost()];
    class Fake extends ESPLoader {}
    Fake.prototype.connect = async function () { calls++; if (errors.length) throw errors.shift(); };
    retryLostConnects(Fake);
    const loader = Object.create(Fake.prototype);
    loader.transport = { device: new FollowingPort(new FakePort(), async () => []) };
    await loader.connect();
    expect(calls).toBe(3);
    errors = [new Error('Failed to connect with the device')];
    await expect(loader.connect()).rejects.toThrow('Failed to connect');
    expect(calls).toBe(4);
  });

  it('gets the dialog past "Connecting" with its port closed', async () => {
    class Dialog extends EventTarget {
      port: Port = new FakePort(); _manifest = {}; _client: unknown = undefined; _state = 'DASHBOARD';
      _installState?: { state: string };
      async _initialize() {}
      willUpdate(_: Map<string, unknown>) {}
    }
    followBoardInDialog(Dialog, async () => []);
    const d = new Dialog();
    await d._initialize();
    expect(d._client).toBeNull();
    expect(d.port).toBeInstanceOf(FollowingPort);
    d._client = undefined;
    d._installState = { state: 'finished' };
    d.willUpdate(new Map());
    expect(d._client).toBeNull();
  });
});
