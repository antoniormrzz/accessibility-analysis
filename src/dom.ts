// Find DOM changes, event listeners and inserted HTML in JavaScript and TypeScript.

import ts from "typescript";

export type Operation = {
  line: number;
  column: number;
  action: string;
  name: string;
  value: string | null;
};
const attributes =
  /^(?:aria-[a-z][a-z-]*|role|alt|tabindex|title|autofocus|hidden|inert|accesskey|for|lang|disabled|scope|headers)$/;
const event = /^(?:click|keydown|keyup|keypress|focus|blur)$/;

// Read a property or event name only when the code gives it as a string.
const literal = (e: ts.Expression | undefined) =>
  e && ts.isStringLiteralLike(e) ? e.text : undefined;

// Treat null, undefined and void expressions as missing values.
export const absent = (n: ts.Node | undefined) =>
  !!n &&
  (n.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isIdentifier(n) && n.text === "undefined") ||
    ts.isVoidExpression(n));

// Read simple strings, numbers and booleans without evaluating expressions.
function value(n: ts.Expression | undefined) {
  if (!n) return null;
  if (ts.isNumericLiteral(n) || ts.isStringLiteralLike(n)) return n.text;
  if (
    ts.isPrefixUnaryExpression(n) &&
    n.operator === ts.SyntaxKind.MinusToken &&
    ts.isNumericLiteral(n.operand)
  )
    return "-" + n.operand.text;
  if (n.kind === ts.SyntaxKind.TrueKeyword) return "true";
  if (n.kind === ts.SyntaxKind.FalseKeyword) return "false";
  return null;
}

// Check one syntax node for a DOM operation. Pass inserted HTML to the markup parser.
export function readOperation(
  n: ts.Node,
  record: (
    node: ts.Node,
    action: string,
    name: string,
    value: string | null,
  ) => void,
  fragment: (v: ts.Expression) => void,
) {
  if (ts.isCallExpression(n)) {
    const method = ts.isPropertyAccessExpression(n.expression)
      ? n.expression.name.text
      : ts.isIdentifier(n.expression)
        ? n.expression.text
        : "";
    const [a, b, c] = n.arguments;
    // React can pass props directly to createElement without using JSX.
    if (
      method === "createElement" &&
      literal(a) &&
      b &&
      ts.isObjectLiteralExpression(b)
    ) {
      for (const prop of b.properties) {
        if (
          !ts.isPropertyAssignment(prop) ||
          ts.isComputedPropertyName(prop.name) ||
          absent(prop.initializer)
        )
          continue;
        const key = prop.name.text.toLowerCase();
        const name = key === "htmlfor" ? "for" : key;
        if (
          attributes.test(name) ||
          (/^on/.test(name) && event.test(name.slice(2)))
        )
          record(prop, "elementProp", name, value(prop.initializer));
      }
    }
    if (method === "htmlSafe" && a) fragment(a);
    if (["addEventListener", "removeEventListener"].includes(method)) {
      const name = literal(a);
      if (name && event.test(name) && b && !absent(b))
        record(n.expression, method, name, null);
    }
    if (!ts.isPropertyAccessExpression(n.expression)) return;
    if (
      [
        "setAttribute",
        "removeAttribute",
        "toggleAttribute",
        "setAttributeNS",
        "removeAttributeNS",
        "attr",
        "removeAttr",
      ].includes(method)
    ) {
      const ns = method.endsWith("NS"),
        key = ns ? b : a,
        v = ns ? c : b;
      const name = literal(key)?.toLowerCase();
      if (name && attributes.test(name)) {
        if (
          !method.startsWith("remove") &&
          !method.startsWith("toggle") &&
          (!v || absent(v))
        )
          return; // Skip reads and calls with no value to record.
        record(n.expression, method, name, value(v));
      }
    }
    if (method === "insertAdjacentHTML" && b) fragment(b);
    if (["append", "prepend", "html", "before", "after"].includes(method) && a)
      fragment(a);
  } else if (
    ts.isBinaryExpression(n) &&
    n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    ts.isPropertyAccessExpression(n.left)
  ) {
    const key = n.left.name.text;
    if (/^on/i.test(key) && n.right.kind === ts.SyntaxKind.FalseKeyword) return;
    if (key === "innerHTML" || key === "outerHTML") {
      fragment(n.right);
      return;
    }
    const name = /^aria[A-Z]/.test(key)
      ? "aria-" + key.slice(4).toLowerCase()
      : key === "htmlFor"
        ? "for"
        : key.toLowerCase();
    if (
      attributes.test(name) ||
      (/^on/.test(name) && event.test(name.slice(2)))
    )
      record(
        n.left,
        absent(n.right) ? "clearProperty" : "setProperty",
        name,
        value(n.right),
      );
  }
}
