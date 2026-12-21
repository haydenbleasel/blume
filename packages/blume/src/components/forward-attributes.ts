/**
 * The attributes a content component passes from its props to its outer
 * element. Components take named props and drop the rest, so without this an
 * author couldn't mark a `<Callout>` or a `<Tab>` for a browser agent:
 *
 * - `data-agent-*` marks (`data-agent-hidden`, `data-agent-secret`,
 *   `data-agent-confirm`) tell an agent bridge such as UI SDK's what to leave
 *   out, what to redact, and what a person has to approve. Every name passes,
 *   so a misspelled mark reaches the bridge's own typo warning instead of
 *   vanishing here.
 * - `aria-*` attributes, except the ones the component computes on that
 *   element itself (its `reserved` names), which the author can't replace.
 *
 * Nothing else passes, so a component's output only changes when an author
 * writes one of these attributes.
 */

/** A `data-agent-*` mark, as MDX hands a JSX attribute name over. */
const AGENT_MARK = /^data-agent-[a-z][a-z0-9-]*$/u;

/** An `aria-*` attribute; every ARIA attribute name is lowercase letters. */
const ARIA_ATTRIBUTE = /^aria-[a-z]+$/u;

/** The name of an attribute a content component forwards. */
export type ForwardedName = `aria-${string}` | `data-agent-${string}`;

/** The forwarded attributes, ready to spread onto an element. */
export interface ForwardedAttributes {
  [name: ForwardedName]: string;
}

/** Whether a prop is one a content component passes to its outer element. */
export const isForwardedAttribute = (name: string): name is ForwardedName =>
  AGENT_MARK.test(name) || ARIA_ATTRIBUTE.test(name);

/** A prop value an attribute can carry: not an object, array, or function. */
const isAttributeScalar = <Value>(
  value: Value
): value is Value & (boolean | number | string) =>
  typeof value === "boolean" ||
  typeof value === "number" ||
  typeof value === "string";

/**
 * The prop as the attribute's value, or undefined to leave it off. A mark is
 * read by its presence, so `true` renders it bare and `false` drops it, where
 * Astro would write `data-agent-hidden="false"`, which still marks the
 * element. ARIA states are the strings `"true"` and `"false"`.
 */
const attributeValue = (
  name: ForwardedName,
  value: boolean | number | string
): string | undefined => {
  const aria = ARIA_ATTRIBUTE.test(name);

  if (value === true) {
    return aria ? "true" : "";
  }

  if (value === false) {
    return aria ? "false" : undefined;
  }

  return String(value);
};

/**
 * The agent marks and ARIA attributes among a component's props, ready to
 * spread onto its outer element (`<aside {...forwardAttributes(Astro.props)}>`).
 * `reserved` names the attributes the component sets on that element itself.
 * An empty value renders as a bare attribute.
 */
export const forwardAttributes = <Props extends object>(
  props: Props,
  reserved: readonly string[] = []
): ForwardedAttributes => {
  const attributes: ForwardedAttributes = {};

  for (const [name, value] of Object.entries(props)) {
    if (
      isForwardedAttribute(name) &&
      !reserved.includes(name) &&
      isAttributeScalar(value)
    ) {
      const rendered = attributeValue(name, value);

      if (rendered !== undefined) {
        attributes[name] = rendered;
      }
    }
  }

  return attributes;
};

/**
 * Only the agent marks (`"mark"`) or only the ARIA attributes (`"aria"`)
 * among forwarded attributes, for a component that splits them: a
 * `<Tree.Folder>` wraps its row and its children in a `role="none"` element,
 * which ARIA on it would turn back into a group in the tree, so its marks go
 * on the wrapper and its ARIA on the row.
 */
export const forwardedOfKind = (
  attributes: ForwardedAttributes,
  kind: "aria" | "mark"
): ForwardedAttributes =>
  Object.fromEntries(
    Object.entries(attributes).filter(
      ([name]) => ARIA_ATTRIBUTE.test(name) === (kind === "aria")
    )
  );
