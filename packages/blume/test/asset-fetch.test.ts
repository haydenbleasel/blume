import { afterAll, describe, expect, it, mock } from "bun:test";
import { EventEmitter, getEventListeners } from "node:events";
import { readdir, readFile } from "node:fs/promises";
import type { ClientRequest } from "node:http";
import { Readable } from "node:stream";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";

import { join } from "pathe";

import {
  fetchAsset,
  publicAssetAddress,
  requestAsset,
} from "../src/core/sources/asset-fetch.ts";
import { materializeAssets } from "../src/core/sources/assets.ts";
import { hashText } from "../src/core/sources/cache.ts";
import { cleanupTempDirs, tempDir } from "./cms-fixtures.ts";

afterAll(cleanupTempDirs);

const { signal } = new AbortController();
const address = "93.184.216.34";

describe("media destinations", () => {
  it("allows public addresses and refuses special-use networks", () => {
    expect(publicAssetAddress(address)).toBe(true);
    expect(publicAssetAddress("2606:4700:4700::1111")).toBe(true);

    for (const ip of [
      "0.0.0.0",
      "10.1.2.3",
      "100.64.0.1",
      "127.0.0.1",
      "169.254.0.1",
      "172.31.0.1",
      "192.168.0.1",
      "198.18.0.1",
      "224.0.0.1",
      "::1",
      "::ffff:127.0.0.1",
      "fc00::1",
      "fe80::1",
      "2001:db8::1",
      "2002::1",
    ]) {
      expect(publicAssetAddress(ip)).toBe(false);
    }
  });

  it("rejects credentials, non-web URLs and non-public hosts", async () => {
    const urls = [
      "file:///image.png",
      "https://user@images.example",
      "http://localhost",
      "https://sub.localhost",
      "https://127.0.0.1",
      "http://[::1]",
    ];

    await Promise.all(
      urls.map(async (url) => {
        await expect(fetchAsset(url, signal)).rejects.toThrow(
          /HTTP|public address/u
        );
      })
    );
  });

  it("rejects non-public DNS answers before connecting", async () => {
    const url = new URL("https://cdn.example/pic.png");

    await expect(
      requestAsset(url, signal, undefined, () =>
        Promise.resolve({ address: "10.0.0.1", family: 4 })
      )
    ).rejects.toThrow("public address");
  });

  it("checks for cancellation before opening a socket", async () => {
    await expect(
      fetchAsset(`http://${address}`, AbortSignal.abort())
    ).rejects.toThrow();
  });

  it("skips DNS when the download is already canceled", async () => {
    const resolve = mock(() => Promise.resolve({ address, family: 4 }));
    const url = new URL("https://cdn.example/pic.png");
    const reason = new Error("canceled");
    await expect(
      requestAsset(url, AbortSignal.abort(reason), undefined, resolve)
    ).rejects.toBe(reason);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("stops waiting for DNS at the deadline and ignores a late answer", async () => {
    const lookup = Promise.withResolvers<{ address: string; family: number }>();

    const connect = mock(() => {
      throw new Error("Unexpected connection");
    });

    const deadline = AbortSignal.timeout(10);

    const response = requestAsset(
      new URL("https://cdn.example/pic.png"),
      deadline,
      connect,
      () => lookup.promise
    );

    await expect(response).rejects.toMatchObject({ name: "TimeoutError" });
    expect(getEventListeners(deadline, "abort")).toHaveLength(0);
    lookup.resolve({ address, family: 4 });
    await lookup.promise;
    expect(connect).not.toHaveBeenCalled();
  });

  it("removes the deadline listener on DNS failure", async () => {
    const url = new URL("https://cdn.example/pic.png");
    const reason = new Error("lookup failed");
    const controller = new AbortController();
    await expect(
      requestAsset(url, controller.signal, undefined, () =>
        Promise.reject(reason)
      )
    ).rejects.toBe(reason);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });
});

// Return an in-memory HTTP response. No test needs an external connection.
const responding = (
  statusCode: number,
  headers: Record<string, string>,
  chunks: Uint8Array[] = [Buffer.from("abc")]
) => {
  // oxlint-disable-next-line unicorn/prefer-event-target -- emulate Node ClientRequest events
  const request = new EventEmitter();

  const response = Object.assign(Readable.from(chunks), {
    headers,
    statusCode,
  });

  queueMicrotask(() => request.emit("response", response));

  // SAFETY: requestAsset only subscribes to response and error events.
  return request as ClientRequest;
};

describe("media transport", () => {
  const svg = `<svg><title>${"title".repeat(100)}</title></svg>`;
  const svgUrl = new URL(`https://${address}/diagram.svg`);

  const compressed = (encoding: string, bytes: Buffer) =>
    requestAsset(svgUrl, signal, () =>
      responding(
        200,
        {
          "content-encoding": encoding,
          "content-length": String(bytes.length),
          "content-type": "image/svg+xml",
        },
        [bytes.subarray(0, 2), bytes.subarray(2)]
      )
    );

  it("writes decoded SVGs and applies download limits to the expanded bytes", async () => {
    const assetsDir = await tempDir("encoded-media");
    const markdown = `![diagram](${svgUrl.href})`;
    const bytes = gzipSync(svg);

    const assets = {
      assetsBaseUrl: "/assets",
      assetsDir,
      fetchImpl: Object.assign(() => compressed("GZip", bytes), {
        preconnect: fetch.preconnect,
      }),
    };

    const limited = await materializeAssets(markdown, {
      ...assets,
      maxBytes: bytes.length,
    });

    expect(limited.diagnostics[0]?.message).toContain("size limit");
    expect(await readdir(assetsDir)).toEqual([]);

    const saved = await materializeAssets(markdown, assets);
    expect(saved.diagnostics).toEqual([]);
    const file = `${hashText(svgUrl.href)}.svg`;
    expect(saved.markdown).toBe(`![diagram](/assets/${file})`);
    expect(await readFile(join(assetsDir, file), "utf-8")).toBe(svg);
  });

  it("drops wire lengths and decodes other common HTTP content encodings", async () => {
    const deflated = await compressed("deflate", deflateSync(svg));
    expect(deflated.headers.has("content-length")).toBe(false);
    expect(await deflated.text()).toBe(svg);
    const brotli = await compressed("br", brotliCompressSync(svg));
    expect(await brotli.text()).toBe(svg);
  });

  it("refuses unsupported encodings and surfaces corrupt gzip data", async () => {
    await expect(compressed("unknown", Buffer.from("xyz"))).rejects.toThrow(
      "Unsupported media content encoding"
    );
    const bad = await compressed("gzip", Buffer.from("broken"));
    await expect(bad.text()).rejects.toThrow();
  });

  it("connects to the checked IP and keeps the original host and signed path", async () => {
    const url = new URL("https://cdn.example:8443/file.png?sig=abc");

    const response = await requestAsset(
      url,
      signal,
      (options) => {
        expect(getEventListeners(signal, "abort")).toHaveLength(0);
        expect(options).toMatchObject({
          agent: false,
          headers: { host: url.host },
          hostname: address,
          path: "/file.png?sig=abc",
          port: "8443",
          servername: url.hostname,
          signal,
        });

        return responding(200, {
          "content-type": "image/png",
          "content-length": "3",
        });
      },
      (host) => {
        expect(host).toBe(url.hostname);

        return Promise.resolve({ address, family: 4 });
      }
    );

    expect(response.headers.get("content-type")).toBe("image/png");
    expect(await response.text()).toBe("abc");
  });

  it("discards the redirect body and passes through the location", async () => {
    const response = await requestAsset(
      new URL(`https://${address}`),
      signal,
      () => responding(302, { location: "/next" })
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/next");
    expect(response.body).toBeNull();
  });
});
