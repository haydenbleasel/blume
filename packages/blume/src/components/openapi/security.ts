/**
 * Security (authorization) resolution for the OpenAPI components. An operation
 * enforces its own `security` when declared — an empty array explicitly makes
 * it public — and inherits the document's root `security` otherwise. Within the
 * resolved list, each requirement object is one way to authorize (OR between
 * entries), and every scheme named inside a single requirement is needed
 * together (AND). Pure and dependency-free like `helpers.ts`, so it runs in the
 * browser build with no server-only imports.
 */

import type { ReferenceStrings } from "./strings.ts";

/** A permissive view of an OpenAPI security scheme — only the fields we render. */
export interface SecuritySchemeLike {
  type?: string;
  description?: string;
  /** `apiKey`: the parameter name the key is sent as. */
  name?: string;
  /** `apiKey`: where the key goes — `header`, `query`, or `cookie`. */
  in?: string;
  /** `http`: the HTTP auth scheme, e.g. `bearer` or `basic`. */
  scheme?: string;
  /** `http` bearer: a hint at the token format, e.g. `JWT`. */
  bearerFormat?: string;
}

/** One security requirement: scheme name -> required scopes (empty outside OAuth). */
export type SecurityRequirementLike = Record<string, string[]>;

/** A scheme resolved out of `components.securitySchemes`, with its scopes. */
export interface ResolvedScheme {
  /** The scheme's component name, e.g. `bearerAuth`. */
  key: string;
  /** The scheme object; undefined when the requirement names an unknown one. */
  scheme?: SecuritySchemeLike;
  scopes: string[];
  /**
   * AsyncAPI: the servers that declare this scheme, set only when the
   * channel's servers don't all declare the same ones.
   */
  servers?: string[];
}

/** The security state one operation renders. */
export interface OperationSecurity {
  /** Ways to authorize (OR); every scheme within one entry is required (AND). */
  alternatives: ResolvedScheme[][];
  /** True when an empty requirement also allows unauthenticated calls. */
  optional: boolean;
  /**
   * AsyncAPI: the servers that declare no security while others do, so the
   * schemes apply on the other servers only.
   */
  unauthenticatedServers?: string[];
}

/**
 * The requirement list an operation actually enforces: its own `security` when
 * declared — the OpenAPI override rule, where `[]` removes the default and
 * makes the operation public — else the document's root `security`. A webhook
 * takes only its own: the API sends it, so the root requirements, which guard
 * calls to the API, say nothing about what the receiving endpoint checks.
 */
export const effectiveSecurity = (
  operation?: SecurityRequirementLike[],
  document?: SecurityRequirementLike[],
  webhook = false
): SecurityRequirementLike[] => operation ?? (webhook ? [] : document) ?? [];

/**
 * Resolve requirement names against `components.securitySchemes`. A name with
 * no matching component is kept (with `scheme` undefined) so an inconsistent
 * spec still renders the requirement instead of silently dropping it. An empty
 * requirement object — the spec idiom for "auth optional" — contributes no
 * alternative and flips `optional` instead.
 */
export const resolveSecurity = (
  requirements: SecurityRequirementLike[],
  schemes: Record<string, SecuritySchemeLike> | undefined
): OperationSecurity => {
  const alternatives: ResolvedScheme[][] = [];
  let optional = false;

  for (const requirement of requirements) {
    const entries = Object.entries(requirement ?? {});

    if (entries.length === 0) {
      optional = true;
      continue;
    }

    alternatives.push(
      entries.map(([key, scopes]) => ({
        key,
        scheme: schemes?.[key],
        scopes: Array.isArray(scopes)
          ? scopes.filter((scope): scope is string => typeof scope === "string")
          : [],
      }))
    );
  }

  return { alternatives, optional };
};

/**
 * One AsyncAPI 3.x security entry: a `$ref` into
 * `components.securitySchemes`, or an inline scheme object (the shape the
 * official 2.x converter emits for scoped requirements, `scopes` on the
 * scheme itself).
 */
export interface AsyncApiSecurityEntryLike {
  $ref?: string;
  type?: string;
  scopes?: unknown;
}

const SECURITY_SCHEME_REF = /^#\/components\/securitySchemes\/(?<name>[^/]+)$/u;

/** Runtime string check for spec fields a hand-written document may corrupt. */
const isSpecString = (value: string | undefined): value is string =>
  typeof value === "string";

/** Parsed YAML can put anything in a security list; keep only real objects. */
const isSecurityEntryObject = (
  entry: AsyncApiSecurityEntryLike
): entry is AsyncApiSecurityEntryLike =>
  typeof entry === "object" && entry !== null;

/** Decode a JSON-pointer token: `kafka~1sasl` -> `kafka/sasl`. */
const unescapePointer = (token: string): string =>
  token.replaceAll("~1", "/").replaceAll("~0", "~");

/**
 * Resolve an AsyncAPI 3.x security list. Unlike OpenAPI's requirement maps,
 * each entry names a single scheme and any one entry satisfies the operation
 * — so every entry becomes its own one-scheme "or" alternative. A `$ref`
 * pointing at an undeclared scheme is kept (with `scheme` undefined),
 * matching {@link resolveSecurity}'s render-don't-drop rule.
 */
export const resolveAsyncApiSecurity = (
  entries: AsyncApiSecurityEntryLike[],
  schemes: Record<string, SecuritySchemeLike> | undefined
): OperationSecurity => {
  const alternatives: ResolvedScheme[][] = [];

  for (const entry of entries) {
    if (!isSecurityEntryObject(entry)) {
      continue;
    }

    const pointer = SECURITY_SCHEME_REF.exec(entry.$ref ?? "")?.groups?.name;
    const name = pointer === undefined ? undefined : unescapePointer(pointer);
    const inline = name === undefined && !isSpecString(entry.$ref);
    const scheme = inline ? entry : schemes?.[name ?? ""];
    alternatives.push([
      {
        key:
          name ??
          (isSpecString(entry.type) && entry.type !== ""
            ? entry.type
            : "security"),
        scheme,
        scopes:
          inline && Array.isArray(entry.scopes)
            ? entry.scopes.filter(
                (scope): scope is string => typeof scope === "string"
              )
            : [],
      },
    ]);
  }

  return { alternatives, optional: false };
};

/** The labels {@link schemeLabel} names a scheme with. */
export type SchemeStrings = Pick<
  ReferenceStrings,
  | "apiKey"
  | "asymmetricEncryption"
  | "basicAuth"
  | "bearerToken"
  | "httpAuth"
  | "mutualTls"
  | "oauth2Token"
  | "openIdConnectToken"
  | "symmetricEncryption"
  | "userPassword"
  | "x509Certificate"
>;

/**
 * Labels for scheme types with no per-scheme variation. Covers both OpenAPI's
 * types and the broker-auth types AsyncAPI adds; `http` is handled separately
 * (its label depends on the scheme/bearerFormat fields). The SASL mechanisms
 * are named as their standards spell them, in every language.
 */
const typeLabels = (strings: SchemeStrings) =>
  new Map<string, string>([
    ["X509", strings.x509Certificate],
    ["apiKey", strings.apiKey],
    ["asymmetricEncryption", strings.asymmetricEncryption],
    ["gssapi", "SASL/GSSAPI"],
    ["httpApiKey", strings.apiKey],
    ["mutualTLS", strings.mutualTls],
    ["oauth2", strings.oauth2Token],
    ["openIdConnect", strings.openIdConnectToken],
    ["plain", "SASL/PLAIN"],
    ["scramSha256", "SASL/SCRAM-SHA-256"],
    ["scramSha512", "SASL/SCRAM-SHA-512"],
    ["symmetricEncryption", strings.symmetricEncryption],
    ["userPassword", strings.userPassword],
  ]);

/** A short human label for a scheme row, e.g. `Bearer token` or `API key`. */
export const schemeLabel = (
  resolved: ResolvedScheme,
  strings: SchemeStrings
): string => {
  const { scheme } = resolved;

  if (scheme?.type === "http") {
    const kind = (scheme.scheme ?? "").toLowerCase();

    if (kind === "bearer") {
      return scheme.bearerFormat
        ? `${strings.bearerToken} (${scheme.bearerFormat})`
        : strings.bearerToken;
    }

    if (kind === "basic") {
      return strings.basicAuth;
    }

    return kind ? `HTTP ${kind}` : strings.httpAuth;
  }

  // Unknown scheme ref: the component name is the best label available.
  return typeLabels(strings).get(scheme?.type ?? "") ?? resolved.key;
};

/**
 * Where the credential travels: the header/query/cookie parameter it occupies.
 * Undefined for schemes with no request parameter (mutual TLS) and for unknown
 * refs, where guessing a location would be misleading.
 */
export const schemeCarrier = (
  resolved: ResolvedScheme
): { name: string; in: string } | undefined => {
  const { scheme } = resolved;

  switch (scheme?.type) {
    case "http":
    case "oauth2":
    case "openIdConnect": {
      return { in: "header", name: "Authorization" };
    }

    case "apiKey":
    case "httpApiKey": {
      return { in: scheme.in ?? "header", name: scheme.name ?? resolved.key };
    }

    default: {
      return undefined;
    }
  }
};
