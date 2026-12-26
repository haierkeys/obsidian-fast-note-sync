const MiB = 1024 * 1024;
const toHex = (data: ArrayBuffer) => Array.from(new Uint8Array(data), b => b.toString(16).padStart(2,"0")).join("");
const digest = async (data: ArrayBuffer) => toHex(await crypto.subtle.digest("SHA-256", data));

type Pending = { start: number; cached?: ArrayBuffer };
type Connection = { saveData?: boolean; effectiveType?: string };

// All downloads share the renderer thread. Sample while replenishing credits
// only, with at most one outstanding timer and no session references.
let sampling = false;
let busyUntil = 0;
function sampleRenderer() {
  const timerHost = typeof window !== "undefined" ? window : { setTimeout };
  if (sampling || typeof timerHost.setTimeout !== "function") return;
  sampling = true;
  const due = performance.now() + 16;
  timerHost.setTimeout(() => {
    sampling = false;
    const now = performance.now();
    if (now - due > 16) busyUntil = now + 1000;
  }, 16);
}

export class DownloadWindow {
  private pending = new Map<number,Pending>();
  private next = 0;
  private width = 2;
  private pumping = false;
  private sampleStart?: number;
  private samples = 0;
  private previousRate = 0;
  private holdUntil = 0;
  private baseline = Infinity;
  private stopped = false;
  private slowWrites = 0;
  private slowUntil = 0;

  constructor(private size: number, private chunk: number, private mobile: boolean,
    private load: (index:number) => Promise<ArrayBuffer | undefined>,
    private send: (index:number,hash?:string) => boolean,
    private fail: (e:unknown) => void,
    private pressure: () => boolean,
    private active: () => number = () => 1) {}

  private limit() {
    const nav: (Navigator & { connection?: Connection; deviceMemory?: number }) | undefined =
      typeof window !== "undefined" ? window.navigator : undefined;
    const connection = nav?.connection;
    if (this.pressure() || connection?.saveData || /2g/.test(connection?.effectiveType ?? "")) return 1;
    const small = this.mobile || (nav?.deviceMemory ?? 8) <= 4 || (nav?.hardwareConcurrency ?? 8) <= 2;
    // Divide credits and bytes fairly, keeping one chunk for forward progress.
    // Existing requests drain normally when a new file joins.
    const count = Math.max(1, this.active());
    const now = performance.now();
    if (now < busyUntil) return 1;
    return Math.max(1, Math.floor(Math.min(
      now < this.slowUntil ? 2 : (small ? 3 : 4),
      (small ? 4 : 6) / count,
      (small ? 4 : 6) * MiB / (this.chunk * count)
    )));
  }

  stop() { this.stopped = true; this.pending.clear(); }

  async pump() {
    if (this.pumping || this.stopped) return;
    sampleRenderer();
    this.pumping = true;
    try {
      while (!this.stopped && this.next < Math.ceil(this.size / this.chunk) &&
          this.pending.size < Math.min(this.width,this.limit())) {
        const index = this.next++;
        let cached: ArrayBuffer | undefined, hash: string | undefined;
        try {
          cached = await this.load(index);
          if (cached && cached.byteLength === this.length(index)) hash = await digest(cached);
          else cached = undefined;
        } catch { cached = undefined; }
        if (this.stopped) return;
        this.pending.set(index,{start:performance.now(),cached});
        if (!this.send(index,hash)) throw new Error("Download request interrupted");
      }
    } catch (e) { this.stop(); this.fail(e); }
    finally { this.pumping = false; }
  }

  private length(i:number) { return Math.min(this.chunk,this.size-i*this.chunk); }

  resolve(index:number, bytes:ArrayBuffer) {
    const entry = this.pending.get(index);
    if (!entry) throw new Error("Unexpected chunk " + index);
    // Empty payload is an explicit SHA-256 match from a negotiated server.
    const result = bytes.byteLength ? bytes : entry.cached;
    if (!result || result.byteLength !== this.length(index)) throw new Error("Invalid chunk length " + index);
    entry.cached = undefined;
    return result;
  }

  private resetSample() {
    this.samples = 0;
    this.sampleStart = undefined;
    this.previousRate = 0;
  }

  // Compare two complete windows at each width. More bytes queued on the same
  // socket are only worthwhile if the completed full chunks arrive faster.
  private probe(now: number, limit: number) {
    if (this.width === 1) {
      this.width = Math.min(2, limit);
      return;
    }
    if (now < this.holdUntil) return;
    if (this.sampleStart === undefined) {
      this.sampleStart = now;
      return;
    }
    if (++this.samples < 2 * this.width) return;
    const duration = now - this.sampleStart;
    const rate = this.samples / Math.max(1, duration);
    this.samples = 0;
    this.sampleStart = now;
    if (this.previousRate && rate < this.previousRate * 1.1) {
      this.width--;
      this.holdUntil = now + 4000;
      this.resetSample();
    } else if (this.width < limit) {
      this.previousRate = rate;
      this.width++;
    } else {
      this.previousRate = 0;
    }
  }

  // Replenish only after disk commit. Back off on slow storage, congestion
  // or UI pressure; probe one extra slot after a clean window.
  committed(index:number, writeMs:number, reused = false) {
    const entry = this.pending.get(index);
    if (!entry || this.stopped) return;
    this.pending.delete(index);
    const now = performance.now();
    const elapsed = Math.max(1,now-entry.start);
    // Two credits overlap the next request with a moderately slow write.
    // Avoid growing an unproductive queue behind the per-file writer.
    this.slowWrites = writeMs > 32 ? this.slowWrites + 1 : 0;
    if (this.slowWrites >= 2) this.slowUntil = now + 1000;
    this.baseline = Math.min(elapsed,this.baseline*1.05);
    const limit = this.limit();
    if (writeMs > 120 || elapsed > Math.max(450,this.baseline*3)) {
      this.width = Math.min(limit, Math.max(1, Math.floor(this.width / 2)));
      this.resetSample();
    } else if (this.width > limit || this.pending.size >= this.width) {
      this.width = Math.min(limit, this.width);
      this.resetSample();
    } else if (reused || this.length(index) !== this.chunk) {
      this.resetSample();
    } else {
      this.probe(now, limit);
    }
    void this.pump();
  }
}
