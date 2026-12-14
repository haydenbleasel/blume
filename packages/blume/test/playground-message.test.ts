import { describe, expect, it } from "bun:test";

import {
  asyncSampleLanguages,
  webSocketUrl,
} from "../src/components/openapi/async-snippets.ts";
import type { NamedMessage } from "../src/components/openapi/async.ts";
import type { ParameterLike } from "../src/components/openapi/helpers.ts";
import { messageModel } from "../src/components/openapi/message-model.ts";
import {
  buildMessage,
  defaultMessageValues,
  messageFrame,
} from "../src/components/openapi/message.ts";
import type { AsyncApiSpecValue } from "../src/openapi/asyncapi.ts";

/**
 * The event composer's shared model: derivation from a spec
 * (`message-model.ts`) and the one builder the samples, the connect URL, and
 * the live frame all consume (`message.ts`). The equivalence test is the
 * load-bearing one — it proves a copied `wscat` command carries the same URL
 * and the same payload bytes the panel would put on the wire.
 */

type ModelArgs = Parameters<typeof messageModel>[0];

const named = (
  message: NamedMessage["message"],
  key = "message"
): NamedMessage => ({ key, message });

/** A message model with boring defaults, so tests state only what matters. */
const buildModel = (overrides: Partial<ModelArgs> = {}) =>
  messageModel({
    action: "receive",
    address: "user/signedup",
    messages: [],
    parameters: [],
    protocol: "ws",
    schemas: {},
    servers: [{ host: "events.test", protocol: "wss" }],
    ...overrides,
  });

const WSCAT = /^wscat -c '(?<url>[^']+)'\n> (?<payload>[\s\S]*)$/u;

describe("messageModel", () => {
  it("prefills channel parameters from default, example, then enum", () => {
    // Every parameter carries the `{ type: "string" }` schema
    // `channelParameters` actually lowers: the sampler literal for it is the
    // word "string", which must never leak into an address prefill.
    const parameters: ParameterLike[] = [
      {
        description: "Tenant slug.",
        in: "channel",
        name: "tenant",
        required: true,
        schema: { default: "acme", enum: ["acme", "globex"], type: "string" },
      },
      {
        example: "42",
        in: "channel",
        name: "userId",
        required: true,
        schema: { type: "string" },
      },
      {
        in: "channel",
        name: "env",
        required: true,
        schema: { enum: ["staging", "prod"], type: "string" },
      },
      { in: "channel", name: "region", required: true },
    ];

    expect(buildModel({ parameters }).params).toStrictEqual([
      {
        description: "Tenant slug.",
        enum: ["acme", "globex"],
        name: "tenant",
        value: "acme",
      },
      { description: undefined, enum: undefined, name: "userId", value: "42" },
      {
        description: undefined,
        enum: ["staging", "prod"],
        name: "env",
        value: "staging",
      },
      // Nothing declared: an empty prefill keeps the `{region}` template in
      // the address samples rather than junk like `user/string/signedup`.
      {
        description: undefined,
        enum: undefined,
        name: "region",
        value: "",
      },
    ]);
  });

  it("names a parameter-less entry rather than dropping it", () => {
    // `channelParameters` always sets a name; a hand-built model must still
    // produce a stable key instead of `undefined`.
    expect(
      buildModel({ parameters: [{ in: "channel", required: true }] }).params[0]
        ?.name
    ).toBe("");
  });

  it("prefers a declared payload example over a sampled one", () => {
    const model = buildModel({
      messages: [
        named({
          contentType: "application/json",
          examples: [{ payload: { id: "declared" } }],
          payload: { properties: { id: { type: "string" } }, type: "object" },
        }),
      ],
    });

    expect(model.payload.contentType).toBe("application/json");
    expect(JSON.parse(model.payload.example)).toStrictEqual({
      id: "declared",
    });
  });

  it("samples the payload schema when no example is declared, with a pruned validator", () => {
    const model = buildModel({
      messages: [
        named({
          payload: {
            properties: { id: { type: "string" } },
            required: ["id"],
            type: "object",
          },
        }),
      ],
    });

    expect(JSON.parse(model.payload.example)).toStrictEqual({ id: "string" });
    expect(model.payload.schema).toStrictEqual({
      properties: { id: { type: "string" } },
      required: ["id"],
      type: "object",
    });
  });

  it("leaves the payload empty when the operation has no message", () => {
    expect(buildModel().payload).toStrictEqual({ example: "" });
  });

  it("leaves the editor empty for a message with no example and no schema", () => {
    // `exampleValue(undefined)` returns null — the sampler's no-schema
    // sentinel, not a value — so the prefill must be empty (sampling `{}`
    // downstream), not the literal string "null".
    const model = buildModel({
      messages: [named({ contentType: "application/json" })],
    });

    expect(model.payload).toStrictEqual({
      contentType: "application/json",
      example: "",
      schema: undefined,
    });

    // A *declared* null example is a value the author wrote and stays `null`.
    const declared = buildModel({
      messages: [named({ examples: [{ payload: null }] })],
    });

    expect(declared.payload.example).toBe("null");
  });

  it("labels servers by protocol and path, falling back to the bare host", () => {
    expect(
      buildModel({
        servers: [
          { host: "events.test", pathname: "/mqtt", protocol: "wss" },
          { host: "broker:9092" },
        ],
      }).servers.map((option) => option.label)
    ).toStrictEqual(["wss://events.test/mqtt", "broker:9092"]);
  });

  it("offers a live connection for WebSocket bindings only", () => {
    expect(buildModel().connectable).toBeTrue();
    expect(buildModel({ protocol: "kafka" }).connectable).toBeFalse();
    expect(buildModel({ protocol: undefined }).connectable).toBeFalse();
  });

  it("samples a Kafka message key and resolves server security", () => {
    const components = {
      messageBindings: {
        keyed: { kafka: { key: { $ref: "#/components/schemas/OrderId" } } },
      },
      schemas: { OrderId: { examples: ["ord_7Hq2"], type: "string" } },
      securitySchemes: { scram: { type: "scramSha512" } },
    };

    const model = buildModel({
      components,
      messages: [
        named({
          bindings: { $ref: "#/components/messageBindings/keyed" },
          examples: [{ payload: { orderId: "ord_7Hq2" } }],
        }),
      ],
      protocol: "kafka",
      schemas: components.schemas,
      servers: [
        {
          host: "kafka.acme.example:9093",
          protocol: "kafka-secure",
          security: [{ $ref: "#/components/securitySchemes/scram" }],
        },
        { host: "localhost:9092", protocol: "kafka" },
      ],
    });

    expect(model.key).toBe("ord_7Hq2");
    expect(model.servers[0]?.server.security).toStrictEqual([
      { type: "scramSha512" },
    ]);
    // A server that declares no security gets no empty list.
    expect(model.servers[1]?.server).toStrictEqual({
      host: "localhost:9092",
      protocol: "kafka",
    });
    const [kcat] = asyncSampleLanguages([], "kafka");
    const values = defaultMessageValues(model);
    expect(kcat?.build(buildMessage(model, values))).toBe(
      [
        `echo 'ord_7Hq2|{"orderId":"ord_7Hq2"}' | kcat -b 'kafka.acme.example:9093' -t 'user/signedup' -P -K '|' \\`,
        "  -X security.protocol=SASL_SSL \\",
        "  -X sasl.mechanisms=SCRAM-SHA-512 \\",
        '  -X sasl.username="$KAFKA_USERNAME" \\',
        '  -X sasl.password="$KAFKA_PASSWORD"',
      ].join("\n")
    );
    // Picking the local broker drops the SASL flags and keeps the key.
    expect(kcat?.build(buildMessage(model, { ...values, server: 1 }))).toBe(
      `echo 'ord_7Hq2|{"orderId":"ord_7Hq2"}' | kcat -b 'localhost:9092' -t 'user/signedup' -P -K '|'`
    );
  });

  it("writes a non-string key as JSON and skips a key it can't sample", () => {
    const keyed = (key: AsyncApiSpecValue) =>
      buildModel({
        messages: [named({ bindings: { kafka: { key } } })],
        protocol: "kafka",
      }).key;

    expect(keyed({ type: "integer" })).toBe("0");
    expect(
      keyed({ properties: { id: { type: "string" } }, type: "object" })
    ).toBe('{"id":"string"}');
    // An unresolvable ref samples to nothing, so the sample stays unkeyed.
    expect(keyed({ $ref: "#/components/schemas/Missing" })).toBeUndefined();
    expect(buildModel({ protocol: "kafka" }).key).toBeUndefined();
  });
});

describe("buildMessage", () => {
  it("fills the address template with encoded parameter values", () => {
    const model = buildModel({
      address: "tenants/{tenant}/users/{userId}",
      parameters: [
        { in: "channel", name: "tenant", required: true },
        { in: "channel", name: "userId", required: true },
      ],
    });

    expect(
      buildMessage(model, {
        ...defaultMessageValues(model),
        params: { tenant: "acme corp", userId: "42" },
      }).address
    ).toBe("tenants/acme%20corp/users/42");
  });

  it("keeps the template for a parameter left blank", () => {
    const model = buildModel({
      address: "tenants/{tenant}/events",
      parameters: [{ in: "channel", name: "tenant", required: true }],
    });

    expect(buildMessage(model, defaultMessageValues(model)).address).toBe(
      "tenants/{tenant}/events"
    );
  });

  it("picks a server by index and falls back to the first when out of range", () => {
    const model = buildModel({
      servers: [{ host: "one.test" }, { host: "two.test" }],
    });

    const values = defaultMessageValues(model);
    expect(buildMessage(model, { ...values, server: 1 }).server?.host).toBe(
      "two.test"
    );
    expect(buildMessage(model, { ...values, server: 9 }).server?.host).toBe(
      "one.test"
    );
  });

  it("has no server at all when the spec declares none", () => {
    const model = buildModel({ servers: [] });
    expect(
      buildMessage(model, defaultMessageValues(model)).server
    ).toBeUndefined();
  });

  it("lowers a custom URL onto the server shape, host-only when unparseable", () => {
    const model = buildModel();
    const values = defaultMessageValues(model);
    expect(
      buildMessage(model, { ...values, customUrl: " ws://local.test/socket " })
        .server
    ).toStrictEqual({
      host: "local.test",
      pathname: "/socket",
      protocol: "ws",
    });
    expect(
      buildMessage(model, { ...values, customUrl: "wss://bare.test/" }).server
    ).toStrictEqual({ host: "bare.test", pathname: "", protocol: "wss" });
    // `broker:9092` parses as a scheme plus path, `events.test` doesn't parse
    // at all — both are addresses, not URLs, and stay whole as the host.
    expect(
      buildMessage(model, { ...values, customUrl: "broker:9092" }).server
    ).toStrictEqual({ host: "broker:9092" });
    expect(
      buildMessage(model, { ...values, customUrl: "events.test" }).server
    ).toStrictEqual({ host: "events.test" });
  });

  it("carries a parsed payload, and none at all when the text is broken", () => {
    const model = buildModel();
    const values = defaultMessageValues(model);
    expect(
      buildMessage(model, { ...values, payload: '{"id":"1"}' }).payload
    ).toStrictEqual({ id: "1" });
    expect(
      buildMessage(model, { ...values, payload: "{oops" }).payload
    ).toBeUndefined();
  });
});

describe("messageFrame", () => {
  it("renders wscat samples that carry exactly the frame the composer sends", () => {
    const cases: { overrides: Partial<ModelArgs>; payload: string }[] = [
      {
        overrides: {
          address: "tenants/{tenant}/signedup",
          messages: [
            named({ examples: [{ payload: { note: "it's alive" } }] }),
          ],
          parameters: [{ in: "channel", name: "tenant", required: true }],
        },
        payload: '{"note":"it\'s alive"}',
      },
      {
        overrides: {
          messages: [named({ examples: [{ payload: [1, 2, 3] }] })],
          servers: [{ host: "events.test", pathname: "/v1", protocol: "ws" }],
        },
        payload: "[1,2,3]",
      },
      {
        // A documented empty payload is a value, not a missing one: it must not
        // fall back to a schema sample, and it travels as `null`.
        overrides: { messages: [named({ examples: [{ payload: null }] })] },
        payload: "null",
      },
      {
        // A message with no example and no payload schema degrades to `{}`,
        // exactly like an operation with no message at all — never `null`.
        overrides: { messages: [named({})] },
        payload: "{}",
      },
      { overrides: {}, payload: "{}" },
    ];

    for (const { overrides, payload } of cases) {
      const model = buildModel(overrides);
      const sample = buildMessage(model, defaultMessageValues(model));

      const [wscat] = asyncSampleLanguages(["wscat"], "ws").map((language) =>
        language.build(sample)
      );

      const parsed = WSCAT.exec(wscat ?? "")?.groups;
      // The URL the sample connects to is the URL the composer connects to,
      // and the payload it embeds is byte-identical to the sent frame.
      expect(parsed?.url).toBe(webSocketUrl(sample));
      expect(parsed?.payload).toBe(messageFrame(sample));
      expect(messageFrame(sample)).toBe(payload);
    }
  });
});
