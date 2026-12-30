// Recognize accessibility properties in tags, component props and JavaScript objects.

import ts from "typescript";
import { absent } from "./dom.ts";

type Channel =
  | "native"
  | "component"
  | "foreign"
  | "injected"
  | "object"
  | "script";

// Keep both the spelling in the file and the name used to group equivalent properties.
export type Declaration = {
  line: number;
  column: number;
  name: string;
  spelling: string;
  via: Channel;
};

// Accept only listed ARIA names, including grabbed and dropeffect for older code.
const aria = new Set(
  (
    "activedescendant atomic autocomplete braillelabel brailleroledescription busy checked " +
    "colcount colindex colindextext colspan controls current describedby description details disabled dropeffect " +
    "errormessage expanded flowto grabbed haspopup hidden invalid keyshortcuts label labelledby level live modal " +
    "multiline multiselectable orientation owns placeholder posinset pressed readonly relevant required roledescription " +
    "rowcount rowindex rowindextext rowspan selected setsize sort valuemax valuemin valuenow valuetext"
  ).split(" "),
);

// DOM properties such as ariaLabelledByElements point to other elements.
const references = new Set([
  "activedescendantelement",
  "controlselements",
  "describedbyelements",
  "detailselements",
  "errormessageelements",
  "flowtoelements",
  "labelledbyelements",
  "ownselements",
]);
const keyEvent = /^(keydown|keyup|keypress)$/;

// Map spellings such as ariaLabel and aria-label to the same name where supported.
export function propertyName(
  spelling: string,
  via: Channel,
  value: string | null,
  label = false,
) {
  let name = spelling.replace(/^\[(?:attr\.)?([^\]]+)\]$/i, "$1").toLowerCase();
  if (name.startsWith("aria-"))
    return aria.has(name.slice(5)) ? name : undefined;
  if (
    (via === "component" || via === "object" || via === "script") &&
    name.startsWith("aria")
  ) {
    let tail = name.slice(4);
    if (references.has(tail)) tail = tail.replace(/elements?$/, "");
    if (aria.has(tail)) return "aria-" + tail;
  }
  if (name === "alt" || name === "role") return name;
  if (name === "htmlfor" || name === "for" || name === "asp-for") {
    if (label || name === "htmlfor" || via === "script") return "for";
  }
  if (
    ["class", "classname"].includes(name) &&
    value?.split(/\s+/).includes("sr-only")
  )
    return "sr-only";
  // Strip event modifiers before checking for keydown, keyup or keypress.
  const event = name
    .replace(/^@on/, "on")
    .replace(/^\((.+)\)$/, "on$1")
    .replace(/capture$/, "")
    .split(".")[0];
  if (event.startsWith("on") && keyEvent.test(event.slice(2)))
    return event.slice(2);
  if (keyEvent.test(event) && value === null) return event;
}

// Collect properties for one file, keeping each source location once.
export function declarations(
  loc: (at: number) => { line: number; column: number },
) {
  const rows: Declaration[] = [];
  const seen = new Set<string>();

  // Store the original spelling and the common name at this line and column.
  function record(
    at: number,
    via: Channel,
    spelling: string,
    value: string | null,
    label = false,
  ) {
    const name = propertyName(spelling, via, value, label);
    if (!name) return;
    const id = at + ":" + name;
    if (seen.has(id)) return;
    seen.add(id);
    rows.push({ ...loc(at), via, name, spelling });
  }
  return { rows, record };
}
type RecordProperty = ReturnType<typeof declarations>["record"];

// Look through parentheses and TypeScript type annotations to find the expression.
function unwrap(x: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(x) ||
    ts.isAsExpression(x) ||
    ts.isSatisfiesExpression(x) ||
    ts.isTypeAssertionExpression(x)
  )
    x = x.expression;
  return x;
}

// Return the text of a string literal or null for anything else.
export function literalValue(x: ts.Expression | undefined) {
  return x && ts.isStringLiteralLike(x) ? x.text : null;
}
const propsKey =
  /^(?:props|attrs|attributes|slotProps|componentsProps|[a-zA-Z_$][\w$]*Props)$/;

// Find properties in objects passed to components, including simple references to local constants.
export function objectReader(
  file: ts.SourceFile,
  base: number,
  record: RecordProperty,
) {
  const pending: { id: ts.Identifier; slots: boolean }[] = [];
  const declarations = new Map<
    string,
    (ts.VariableDeclaration | undefined)[]
  >();
  // Convert a position inside a script block to a position in the original file.
  const at = (n: ts.Node) => base + n.getStart(file);
  const visited = new Set<number>();

  // Track names that could refer to more than one variable or parameter.
  function note(n: ts.Node) {
    if (
      !ts.isVariableDeclaration(n) &&
      !ts.isParameter(n) &&
      !ts.isBindingElement(n)
    )
      return;
    if (!ts.isIdentifier(n.name)) return;
    const name = n.name.text,
      entries = declarations.get(name) ?? [];
    entries.push(ts.isVariableDeclaration(n) ? n : undefined);
    declarations.set(name, entries);
  }

  // Read an object literal, including nested props and slot settings. Save names to resolve later.
  function inspect(expr: ts.Expression, slots = false, allowRef = true) {
    const obj = unwrap(expr);
    if (ts.isIdentifier(obj) && allowRef) {
      pending.push({ id: obj, slots });
      return;
    }
    if (!ts.isObjectLiteralExpression(obj) || visited.has(obj.pos)) return;
    visited.add(obj.pos);
    for (const p of obj.properties) {
      if (!ts.isPropertyAssignment(p) && !ts.isShorthandPropertyAssignment(p))
        continue;
      const key = ts.isComputedPropertyName(p.name)
        ? literalValue(p.name.expression)
        : p.name.text;
      if (!key) continue;
      const value = ts.isShorthandPropertyAssignment(p)
        ? p.name
        : unwrap(p.initializer);
      if (
        absent(value) ||
        (/^on/i.test(key) && value.kind === ts.SyntaxKind.FalseKeyword)
      )
        continue;
      record(at(p), "object", key, literalValue(value));
      if (slots || propsKey.test(key))
        inspect(value, /^(slotProps|componentsProps)$/.test(key), false);
    }
  }

  // Follow a reference only when one local const defines it in an enclosing scope.
  function finish() {
    for (const { id, slots } of pending) {
      const matches = declarations.get(id.text);
      if (matches?.length !== 1) continue;
      const d = matches[0];
      if (
        !d?.initializer ||
        !ts.isVariableDeclarationList(d.parent) ||
        !(d.parent.flags & ts.NodeFlags.Const)
      )
        continue;
      const block = d.parent.parent.parent;
      if (!ts.isBlock(block) && !ts.isSourceFile(block)) continue;
      let node: ts.Node | undefined = id;
      while (node && node !== block) node = node.parent;
      if (node === block) inspect(d.initializer, slots, false);
    }
  }

  // Look inside props such as inputProps and slotProps for nested attributes.
  function prop(name: string, expr: ts.Expression) {
    if (propsKey.test(name))
      inspect(expr, /^(slotProps|componentsProps)$/.test(name));
  }

  // Check each script node for variable definitions, createElement props and class changes.
  function visit(n: ts.Node) {
    note(n);
    if (ts.isCallExpression(n)) {
      const method = ts.isPropertyAccessExpression(n.expression)
        ? n.expression.name.text
        : ts.isIdentifier(n.expression)
          ? n.expression.text
          : "";
      const [a, b] = n.arguments;
      if (
        method === "createElement" &&
        a &&
        b &&
        (ts.isStringLiteralLike(a) ||
          ts.isIdentifier(a) ||
          ts.isPropertyAccessExpression(a))
      )
        inspect(b);
      if (
        ts.isPropertyAccessExpression(n.expression) &&
        method === "add" &&
        ts.isPropertyAccessExpression(n.expression.expression) &&
        n.expression.expression.name.text === "classList"
      ) {
        // classList.add can receive several class names in one call.
        if (n.arguments.some((v) => literalValue(v) === "sr-only"))
          record(at(n.expression), "script", "class", "sr-only");
      }
      if (
        ["setAttribute", "setAttributeNS", "attr"].includes(method) &&
        ts.isPropertyAccessExpression(n.expression)
      ) {
        const i = method === "setAttributeNS" ? 1 : 0;
        if (literalValue(n.arguments[i])?.toLowerCase() === "class")
          record(
            at(n.expression),
            "script",
            "class",
            literalValue(n.arguments[i + 1]),
          );
      }
    }
    if (
      ts.isBinaryExpression(n) &&
      n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(n.left) &&
      n.left.name.text === "className"
    )
      record(at(n.left), "script", "className", literalValue(n.right));
  }
  return { visit, prop, inspect, finish };
}

// Parse a Vue object binding as TypeScript and keep its position in the template.
export function vueObject(
  text: string,
  offset: number,
  name: string | undefined,
  record: RecordProperty,
) {
  if (!/^\s*\{/.test(text)) return;
  const file = ts.createSourceFile(
    "binding.ts",
    "(" + text + ")",
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  if (
    (file as ts.SourceFile & { parseDiagnostics: unknown[] }).parseDiagnostics
      .length
  )
    return;
  const stmt = file.statements[0];
  if (!stmt || !ts.isExpressionStatement(stmt)) return;
  // The extra opening parenthesis shifts each position by one character.
  const reader = objectReader(file, offset - 1, record);
  if (name) reader.prop(name, stmt.expression);
  else reader.inspect(stmt.expression);
}
