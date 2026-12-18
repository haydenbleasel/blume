import { describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import type { ClientRequest } from "node:http";
import { Readable } from "node:stream";

import {
  fetchAsset,
  publicAssetAddress,
  requestAsset,
} from "../src/core/sources/asset-fetch.ts";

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
});

// Return an in-memory HTTP response. No test needs an external connection.
const responding = (statusCode: number, headers: Record<string, string>) => {
  // oxlint-disable-next-line unicorn/prefer-event-target -- emulate Node ClientRequest events
  const request = new EventEmitter();

  const response = Object.assign(Readable.from([Buffer.from("abc")]), {
    headers,
    statusCode,
  });

  queueMicrotask(() => request.emit("response", response));

  // SAFETY: requestAsset only subscribes to response and error events.
  return request as ClientRequest;
};

describe("media transport", () => {
  it("connects to the checked IP and keeps the original host and signed path", async () => {
    const url = new URL("https://cdn.example:8443/file.png?sig=abc");

    const response = await requestAsset(
      url,
      signal,
      (options) => {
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
