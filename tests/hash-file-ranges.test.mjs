// 大附件按头、中、尾三段计算哈希：模拟各平台对 Range 请求的不同应答，结果须与整份内容的哈希一致，且不整份读入内存（无网络、不写盘）。
// Large attachments are hashed from their head, middle and tail. The platforms' different answers to Range
// requests are simulated; the hash must equal the one computed from the whole content, without loading the
// whole file into memory (no network, nothing written to disk).
import assert from "node:assert/strict";
import { createTsLoader } from "./helpers/load_ts.mjs";

const MiB = 1024 * 1024;
const noop = () => {};
let respond;
let requests = [];
const loader = createTsLoader({
  fallbackEmpty: true,
  globals: {
    window: { setTimeout: (fn, ms) => (ms > 0 ? 0 : setImmediate(fn)), clearTimeout: noop },
  },
  mocks: (id) => {
    if (id.includes("helpers_obsidian_bypass")) {
      return {
        dump: noop,
        logLevel: {},
        nativeFetch: async (_url, init) => {
          const [, from, to] = /bytes=(\d+)-(\d+)/.exec(init.headers.Range);
          requests.push([Number(from), Number(to) - Number(from) + 1]);
          return respond(Number(from), Number(to) - Number(from) + 1);
        },
      };
    }
    if (id.includes("common_utils")) return { formatFileSize: String };
    return undefined;
  },
});
const { hashArrayBuffer, hashFileAsync, StreamingFileHash } = loader.load("src/lib/utils/hash_utils.ts");

const makeFile = (size) => {
  const bytes = new Uint8Array(size);
  let x = 12345;
  for (let i = 0; i < size; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    bytes[i] = x >> 16;
  }
  return bytes;
};
const streamOf = (bytes, step) => {
  let at = 0;
  return new ReadableStream({
    pull(c) {
      if (at >= bytes.length) return c.close();
      c.enqueue(bytes.slice(at, at + step));
      at += step;
    },
  }, { highWaterMark: 0 });
};
const platforms = {
  "range with status 206": (b) => (o, n) => new Response(streamOf(b.subarray(o, o + n), 700_001), {
    status: 206, headers: { "Content-Range": `bytes ${o}-${o + n - 1}/${b.length}` },
  }),
  "range with status 200 (desktop)": (b) => (o, n) => new Response(streamOf(b.subarray(o, o + n), 700_001), { status: 200 }),
  "whole file with status 200 (iOS)": (b) => () => new Response(streamOf(b, 700_001), { status: 200 }),
  "whole file in one piece": (b) => () => new Response(streamOf(b, b.length), { status: 200 }),
  "whole file, no stream support": (b) => () => ({ status: 200, body: null, headers: new Headers(), arrayBuffer: async () => b.slice().buffer }),
};
const appFor = (bytes) => ({
  vault: {
    adapter: {
      stat: async () => ({ type: "file", size: bytes.length, mtime: 1 }),
      getResourcePath: (p) => "app://" + p,
      readBinary: async () => { throw new Error("must not read the whole file"); },
    },
  },
});

(async () => {
  const feedStreamed = (bytes, steps) => {
    const stream = new StreamingFileHash(bytes.length);
    let at = 0, i = 0;
    while (at < bytes.length) {
      const len = Math.min(bytes.length - at, steps[i++ % steps.length]);
      stream.update(bytes.subarray(at, at + len));
      at += len;
    }
    return stream.digest();
  };
  for (const size of [1024, 5 * MiB + 123, 10 * MiB + 1, 12 * MiB, 19 * MiB + 262_833]) {
    const bytes = makeFile(size);
    const expected = await hashArrayBuffer(bytes.buffer);
    assert.equal(feedStreamed(bytes, [700_001, 1_234_567, 555_555]), expected, `streaming hash, ${size} bytes`);
    assert.equal(feedStreamed(bytes, [bytes.length]), expected, `streaming hash single chunk, ${size} bytes`);
    if (size < 10 * MiB) continue;
    for (const [name, server] of Object.entries(platforms)) {
      requests = [];
      respond = server(bytes);
      assert.equal(await hashFileAsync(appFor(bytes), "a.pdf"), expected, `${name}, ${size} bytes`);
      if (name.startsWith("whole") && size > 15 * MiB) assert.equal(requests.length, 1, `${name}: one request is enough`);
    }
  }
  console.log("hash file ranges tests passed");
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
