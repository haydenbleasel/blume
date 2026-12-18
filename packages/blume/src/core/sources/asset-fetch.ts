import { lookup } from "node:dns/promises";
import { get as httpGet } from "node:http";
import type { ClientRequest, IncomingMessage } from "node:http";
import { get as httpsGet } from "node:https";
import type { RequestOptions } from "node:https";
import { BlockList, isIP } from "node:net";
import { Readable } from "node:stream";
import { DecompressionStream } from "node:stream/web";

// Content authors may link to public media, but do not get the build
// machine's access to local, private, or special-purpose networks.
const reserved = new BlockList();

for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) {
  reserved.addSubnet(network, prefix);
}

// Limit IPv6 to global unicast, excluding special assignments, transition
// mechanisms and documentation ranges. This also excludes IPv4-mapped IPv6.
const globalV6 = new BlockList();

globalV6.addSubnet("2000::", 3, "ipv6");

reserved.addSubnet("2001::", 23, "ipv6");

reserved.addSubnet("2001:db8::", 32, "ipv6");

reserved.addSubnet("2002::", 16, "ipv6");

reserved.addSubnet("3fff::", 20, "ipv6");

export const publicAssetAddress = (address: string): boolean =>
  isIP(address) === 4
    ? !reserved.check(address)
    : globalV6.check(address, "ipv6") && !reserved.check(address, "ipv6");

const MAX_REDIRECTS = 5;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

const DECODERS = new Map<string, "brotli" | "deflate" | "gzip">([
  ["br", "brotli"],
  ["deflate", "deflate"],
  ["gzip", "gzip"],
  ["x-gzip", "gzip"],
]);

const hostname = (url: URL) => url.hostname.replaceAll(/^\[|\]$/gu, "");
const resolveHost = (host: string) => lookup(host, { order: "ipv4first" });

// dns.lookup cannot cancel the OS resolver. Stop waiting at the download
// deadline and keep the connection outside the race so a late answer is inert.
const resolveBeforeDeadline = async (
  host: string,
  signal: AbortSignal,
  resolveAddress: typeof resolveHost
) => {
  signal.throwIfAborted();
  let rejectAbort: (reason: Error) => void;

  // oxlint-disable-next-line promise/avoid-new -- adapt the abort event
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });

  const onAbort = () => rejectAbort(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    return await Promise.race([resolveAddress(host), aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
};

/** Connect to the checked address without resolving it again. Keep the
 * original host for virtual hosting, TLS certificate checks and signed URLs. */
export const requestAsset = async (
  url: URL,
  signal: AbortSignal,
  get: (options: RequestOptions) => ClientRequest = url.protocol === "https:"
    ? httpsGet
    : httpGet,
  resolveAddress = resolveHost
): Promise<Response> => {
  const host = hostname(url);
  const { address } = await resolveBeforeDeadline(host, signal, resolveAddress);

  if (!publicAssetAddress(address)) {
    throw new Error("Media downloads require a public address.");
  }

  signal.throwIfAborted();

  const request = get({
    agent: false,
    headers: { host: url.host },
    hostname: address,
    path: url.pathname + url.search,
    port: url.port || undefined,
    servername: isIP(host) ? undefined : host,
    signal,
  });

  // Keep the error listener after headers arrive. An abort during the body
  // can emit errors on both the request and the response stream.
  // oxlint-disable-next-line promise/avoid-new -- adapt ClientRequest events
  const res = await new Promise<IncomingMessage>((resolve, reject) => {
    request.once("error", reject);
    request.once("response", resolve);
  });

  const headers = new Headers();

  for (const key of ["location", "content-type", "content-length"] as const) {
    const value = res.headers[key];

    if (value) {
      headers.set(key, value);
    }
  }

  const status = res.statusCode ?? 502;

  if (status !== 200) {
    res.destroy();

    return new Response(null, { headers, status });
  }

  // Unlike fetch, node:http returns the encoded bytes. Decode before the
  // file and source limits are applied, without buffering the entire asset.
  const encoding = res.headers["content-encoding"]?.trim().toLowerCase();
  const format = encoding && DECODERS.get(encoding);

  if (encoding && encoding !== "identity" && !format) {
    res.destroy();
    throw new Error(`Unsupported media content encoding: ${encoding}`);
  }

  const raw = Readable.toWeb(res, {
    strategy: { highWaterMark: 1 },
  });

  if (format) {
    headers.delete("content-length");
  }

  const body: unknown = format
    ? raw.pipeThrough(new DecompressionStream(format), { signal })
    : raw;

  // SAFETY: IncomingMessage yields byte chunks. Node and DOM disagree on
  // the generic BYOB reader signature of the same Web stream.
  return new Response(body as ReadableStream<Uint8Array>, {
    headers,
  });
};

/** Check each redirect target under one deadline. Test transports never
 * open a socket, but go through the same URL and redirect checks. */
export const fetchAsset = async (
  source: string,
  signal: AbortSignal,
  fetchImpl?: typeof fetch,
  hops = 0
): Promise<Response> => {
  const url = new URL(source);

  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password
  ) {
    throw new Error("Expected an HTTP(S) media URL without credentials.");
  }

  const host = hostname(url);

  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    (isIP(host) && !publicAssetAddress(host))
  ) {
    throw new Error("Media downloads require a public address.");
  }

  const res = fetchImpl
    ? await fetchImpl(source, { redirect: "manual", signal })
    : await requestAsset(url, signal);

  const location = res.headers.get("location");

  if (!location || !REDIRECTS.has(res.status)) {
    return res;
  }

  await res.body?.cancel();

  if (hops >= MAX_REDIRECTS) {
    throw new Error("Too many redirects for media download.");
  }

  return await fetchAsset(
    new URL(location, url).href,
    signal,
    fetchImpl,
    hops + 1
  );
};
