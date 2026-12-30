// Scan one source file and record where it defines accessibility features.

import ts from "typescript";
import { declarations, objectReader, vueObject } from "./declarations.ts";
import { parse as vue, type TemplateChildNode } from "@vue/compiler-dom";
import { isHTMLTag, isSVGTag, isMathMLTag } from "@vue/shared";
import { Tokenizer, TokenizerMode } from "parse5";
import postcss from "postcss";
import { parse as scss } from "postcss-scss";
import { readOperation, absent, type Operation } from "./dom.ts";

type Attrs = Record<string, string | null>;
type Site = {
  line: number;
  column: number;
  tag: string;
  kind: string;
  attrs: Attrs;
  spread: boolean;
  labelLines?: number[];
  origin?: "injected";
};
const events = /^(?:click|keydown|keyup|keypress|focus|blur)$/;
const allowed =
  /^(?:id|for|asp-for|type|alt|role|aria-[a-z][\w-]*|tabindex|title|disabled|hidden|autofocus|inert|accesskey|lang|scope|headers|href|controls)$/;

// Save the attributes and event names used later to measure coverage on a tag.
function add(a: Attrs, key: string, value: string | null) {
  key = key.toLowerCase();
  if (/^\[.*\]$|^\(.*\)$/.test(key)) {
    key = key.slice(1, -1).replace(/^attr\./, "");
    value = null;
  }
  if (key === "htmlfor") key = "for";
  if (/^@on/.test(key)) key = key.slice(1);
  const handler = key
    .replace(/^on/, "")
    .replace(/capture$/, "")
    .split(".")[0];
  if (events.test(handler) && (key.startsWith("on") || value === null)) {
    a[handler] = null;
  } else if (allowed.test(key)) {
    a[key] =
      key === "href" && value !== null && !value.startsWith("#")
        ? "present"
        : value;
  }
}
const marker = "\ue000";

// Hide template code and comments so the HTML parser skips them without shifting later tags.
function mask(text: string, ext: string) {
  let token = 0;
  // Replace each expression with a marker of equal length and keep its line breaks.
  const masked = (s: string) => {
    const key = marker + (token++).toString(36) + marker;
    const block = /^(?:\{%|<%[^=-]|@\*)/.test(s);
    // Leave spaces at the edges of code blocks so adjacent attributes stay separate.
    return s.replace(/[^\n\r]/g, (_, i) =>
      block && (i === 0 || i === s.length - 1)
        ? " "
        : (key[block ? i - 1 : i] ?? marker),
    );
  };
  let output = text.replace(
    /<%#[\s\S]*?%>|\{\{!--[\s\S]*?--\}\}|\{\{![\s\S]*?\}\}|\{#[\s\S]*?#\}|\{%\s*comment\s*%\}[\s\S]*?\{%\s*endcomment\s*%\}/g,
    masked,
  );
  if (ext === "php")
    output = output.replace(/<\?(?:php\b|=)[\s\S]*?(?:\?>|$)/gi, masked);
  if (ext === "cshtml" || ext === "razor") {
    // Ignore braces in strings and comments when looking for the end of a Razor code block.
    const block = /@(?:code|functions)\s*\{/g;
    const tokens =
      /\/\/[^\n]*|\/\*[\s\S]*?\*\/|@"(?:""|[^"])*"|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[{}]/g;
    let start;
    while ((start = block.exec(output))) {
      let depth = 1,
        token;
      tokens.lastIndex = block.lastIndex;
      while (depth && (token = tokens.exec(output))) {
        if (token[0] === "{") depth++;
        if (token[0] === "}") depth--;
      }
      if (depth) break;
      output =
        output.slice(0, start.index) +
        masked(output.slice(start.index, tokens.lastIndex)) +
        output.slice(tokens.lastIndex);
      block.lastIndex = tokens.lastIndex;
    }
    output = output.replace(/@\*[\s\S]*?\*@|@[\w.]*\([^()\n]*\)/g, masked);
  }
  return output.replace(
    /<%[\s\S]*?%>|\{[%][\s\S]*?[%]\}|\{\{\{?[\s\S]*?\}\}\}?/g,
    masked,
  );
}

// Index line breaks once so every parser can report positions in the original file.
function sourcePositions(source: string) {
  const lineStarts = [0];
  for (let i = 0; i < source.length; i++)
    if (source[i] === "\n") lineStarts.push(i + 1);

  // Find the line containing an offset and return its line and column, both starting at one.
  function loc(offset: number) {
    let i = 0,
      j = lineStarts.length;
    while (i + 1 < j) {
      const k = (i + j) >> 1;
      if (lineStarts[k] <= offset) i = k;
      else j = k;
    }
    return { line: i + 1, column: offset - lineStarts[i] + 1 };
  }
  const lines = source.length ? lineStarts.length - Number(source.endsWith("\n")) : 0;
  return { loc, lines };
}

// Distinguish HTML, components, SVG or MathML, and markup inserted by a script.
function channel(tag: string, component = false, injected = false) {
  if (injected) return "injected";
  if (component) return "component";
  if (isHTMLTag(tag.toLowerCase())) return "native";
  return isSVGTag(tag) || isMathMLTag(tag) ? "foreign" : "component";
}

// Link a control to its labels only when its ID or Razor model identifies one target.
function linkLabels(sites: Site[]) {
  const labels = new Map<string, number[]>(),
    ids = new Map<string, number>();
  for (const s of sites) {
    const ref = s.attrs.id;
    if (ref) ids.set(ref, (ids.get(ref) ?? 0) + 1);
    const model = s.attrs["asp-for"];
    if (model && /^(input|select|textarea)$/.test(s.tag))
      ids.set("asp:" + model, (ids.get("asp:" + model) ?? 0) + 1);
  }
  for (const s of sites)
    if (
      s.kind === "html" &&
      s.tag === "label" &&
      (s.attrs.for || s.attrs["asp-for"])
    ) {
      const id = s.attrs.for || "asp:" + s.attrs["asp-for"];
      if (!labels.has(id)) labels.set(id, []);
      labels.get(id)!.push(s.line);
    }
  for (const s of sites) {
    const target = s.attrs["asp-for"]
      ? "asp:" + s.attrs["asp-for"]
      : s.attrs.id;
    if (
      s.kind === "html" &&
      /^(input|select|textarea)$/.test(s.tag) &&
      target &&
      ids.get(target) === 1 &&
      labels.has(target)
    )
      s.labelLines = labels.get(target);
  }
}

// Choose the parser by file type and return tags, declarations and any parsing problems.
export function detect(path: string, source: string) {
  const ext = path.split(".").pop()!.toLowerCase();
  const sites: Site[] = [],
    focus: number[] = [],
    motion: { line: number; query: string }[] = [],
    focusSelectors: { line: number; selector: string }[] = [];
  const issues: string[] = [];
  let styleSource = false;
  const operations: Operation[] = [];
  const helpers: { line: number; column: number; name: string }[] = [];
  const { loc, lines } = sourcePositions(source);
  const { rows: written, record } = declarations(loc);

  // Save an opening tag and flag attributes supplied through a spread.
  function emit(
    offset: number,
    tag: string,
    attrs: Attrs,
    spread: boolean,
    component = false,
  ) {
    const via = channel(tag, component);
    const kind = via === "native" ? "html" : via;
    sites.push({ ...loc(offset), tag, kind, attrs, spread });
  }

  // Parse JavaScript, TypeScript or JSX without running it. Report syntax errors by source line.
  function script(text: string, lang: string, base = 0, inline = false) {
    const kind =
      lang === "tsx"
        ? ts.ScriptKind.TSX
        : /^(?:ts|mts|cts)$/.test(lang)
          ? ts.ScriptKind.TS
          : ts.ScriptKind.JSX;
    const file = ts.createSourceFile(
      "input." + lang,
      text,
      ts.ScriptTarget.Latest,
      true,
      kind,
    );
    const diagnostics = (
      file as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }
    ).parseDiagnostics;
    if (diagnostics.length) {
      issues.push(
        "script-syntax:" + loc(base + (diagnostics[0].start ?? 0)).line,
      );
      return;
    }
    const objects = objectReader(file, base, record);

    // Visit each node to find component props, DOM operations, inline templates and focus calls.
    function walk(n: ts.Node) {
      objects.visit(n);
      readOperation(
        n,
        // Keep the operation for review and record supported property writes and key listeners.
        (node, action, name, value) => {
          // The object reader already handles createElement props.
          if (
            [
              "setAttribute",
              "setAttributeNS",
              "attr",
              "setProperty",
              "addEventListener",
            ].includes(action)
          ) {
            const key =
              action === "setProperty" && ts.isPropertyAccessExpression(node)
                ? node.name.text
                : name;
            if (
              action !== "addEventListener" ||
              ["keydown", "keyup", "keypress"].includes(name)
            )
              record(base + node.getStart(file), "script", key, value);
          }
          operations.push({
            ...loc(base + node.getStart(file)),
            action,
            name,
            value,
          });
        },
        // Read HTML from string literals and skip the expressions inside template strings.
        (expr) => {
          if (!ts.isStringLiteralLike(expr) && !ts.isTemplateExpression(expr))
            return;
          const offset = expr.getStart(file) + 1;
          let raw = text.slice(offset, expr.end - 1);
          if (ts.isTemplateExpression(expr)) {
            let start = expr.head.end - 2;
            for (const span of expr.templateSpans) {
              const end = span.literal.getStart(file) + 1;
              raw =
                raw.slice(0, start - offset) +
                text.slice(start, end).replace(/[^\n\r]/g, marker) +
                raw.slice(end - offset);
              start = span.literal.end - 2;
            }
          }
          if (/<[A-Za-z]/.test(raw)) markup(raw, base + offset, true);
        },
      );
      // Only parse an inline Angular template when its text matches the original source.
      if (
        !inline &&
        ts.isCallExpression(n) &&
        ts.isIdentifier(n.expression) &&
        n.expression.text === "Component"
      ) {
        const config = n.arguments[0];
        if (config && ts.isObjectLiteralExpression(config))
          for (const item of config.properties) {
            if (
              !ts.isPropertyAssignment(item) ||
              item.name.getText(file) !== "template"
            )
              continue;
            const v = item.initializer;
            if (
              ts.isStringLiteralLike(v) &&
              v.getText(file).slice(1, -1) === v.text
            )
              markup(v.text, base + v.getStart(file) + 1);
            else issues.push("inline-template-unscanned");
          }
      }
      if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
        const tag = n.tagName.getText(file),
          attrs: Attrs = {};
        let spread = false;
        for (const a of n.attributes.properties) {
          if (ts.isJsxSpreadAttribute(a)) {
            objects.inspect(a.expression);
            spread = true;
            continue;
          }
          let v = a.initializer;
          let expr = v && ts.isJsxExpression(v) ? v.expression : v;
          if (
            absent(expr) ||
            (/^on[A-Z]/.test(a.name.getText(file)) &&
              expr?.kind === ts.SyntaxKind.FalseKeyword)
          )
            continue;
          let value: string | null = null;
          if (
            expr &&
            (ts.isStringLiteralLike(expr) || ts.isNumericLiteral(expr))
          )
            value = expr.text;
          else if (
            expr &&
            ts.isPrefixUnaryExpression(expr) &&
            expr.operator === ts.SyntaxKind.MinusToken &&
            ts.isNumericLiteral(expr.operand)
          )
            value = "-" + expr.operand.text;
          const key = a.name.getText(file);
          const via = channel(tag, /^[A-Z]|[.]/.test(tag));
          record(
            base + a.getStart(file),
            via,
            key,
            value,
            tag.toLowerCase() === "label",
          );
          if (expr) objects.prop(key, expr);
          add(attrs, key, value);
        }
        emit(
          base + n.getStart(file),
          tag,
          attrs,
          spread,
          /^[A-Z]|[.]/.test(tag),
        );
      }
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === "focus"
      )
        focus.push(loc(base + n.expression.name.getStart(file)).line);
      ts.forEachChild(n, walk);
    }
    walk(file);
    objects.finish();
  }

  // Find reduced-motion queries and focus selectors in CSS or SCSS.
  function style(text: string, lang: string, base = 0) {
    // An existing stylesheet can have zero matches.
    if (text.trim()) styleSource = true;
    try {
      const root = lang === "scss" ? scss(text) : postcss.parse(text);
      // Find the line of a CSS rule in the original file.
      const line = (n: postcss.Node) =>
        loc(base + (n.source?.start?.offset ?? 0)).line;
      // Save the full media query so the motion preference can be checked later.
      root.walkAtRules(/^media$/i, (n) => {
        if (/\bprefers-reduced-motion\b/i.test(n.params))
          motion.push({ line: line(n), query: n.params });
      });
      // Keep focus selectors for review. A selector alone cannot show that focus is visible.
      root.walkRules((n) => {
        if (/:focus(?:-visible|-within)?\b/i.test(n.selector))
          focusSelectors.push({ line: line(n), selector: n.selector });
      });
    } catch {
      issues.push("style-syntax:" + loc(base).line);
    }
  }

  // Read the template, script and style blocks of a Vue component with their own parsers.
  function vueComponent() {
    const doc = vue(source, {
      parseMode: "sfc",
      // Save the line where Vue reported a syntax problem.
      onError: (e) => {
        issues.push("vue-syntax:" + (e.loc?.start.line ?? 0));
      },
    });

    // Read the attributes and event bindings on a Vue tag, then visit its children.
    function walk(n: TemplateChildNode) {
      if (n.type !== 1) return;
      const attrs: Attrs = {};
      let spread = false;
      const via = channel(n.tag, /^[A-Z]/.test(n.tag));
      for (const p of n.props) {
        if (p.type === 6) {
          record(
            p.loc.start.offset,
            via,
            p.name,
            p.value?.content ?? "",
            n.tag === "label",
          );
          add(attrs, p.name, p.value?.content ?? "");
        } else if (p.name === "bind" || p.name === "on") {
          const key =
            p.arg?.type === 4 && p.arg.isStatic ? p.arg.content : undefined;
          if (p.name === "bind" && p.exp?.type === 4)
            vueObject(p.exp.content, p.exp.loc.start.offset, key, record);
          if (key) {
            const name = (p.name === "on" ? "on" : "") + key;
            if (
              !/^(?:null|undefined|false)$/.test(
                p.exp?.loc.source.trim() ?? "",
              ) ||
              (p.name === "bind" && p.exp?.loc.source.trim() === "false")
            ) {
              const value =
                p.name === "bind"
                  ? (p.exp?.loc.source.match(/^['"]([^'"]*)['"]$/)?.[1] ?? null)
                  : null;
              record(p.loc.start.offset, via, name, value, n.tag === "label");
            }
            add(attrs, name, null);
          } else spread = true;
        }
      }
      emit(n.loc.start.offset, n.tag, attrs, spread, /^[A-Z]/.test(n.tag));
      n.children.forEach(walk);
    }
    for (const block of doc.children) {
      if (block.type !== 1) continue;
      // Choose the parser from the lang attribute.
      const attr = block.props.find((p) => p.type === 6 && p.name === "lang");
      const lang = attr?.type === 6 ? attr.value?.content : undefined;
      // An external block leaves part of the component outside this file.
      if (block.props.some((p) => p.type === 6 && p.name === "src"))
        issues.push("external-block");
      const first = block.children[0]?.loc;
      if (block.tag === "template" && (!lang || lang === "html"))
        block.children.forEach(walk);
      else if (
        block.tag === "script" &&
        first &&
        (!lang || /^[jt]sx?$/.test(lang))
      )
        script(first.source, lang || "js", first.start.offset);
      else if (
        block.tag === "style" &&
        first &&
        (!lang || /^(css|scss)$/.test(lang))
      )
        style(first.source, lang || "css", first.start.offset);
      else if (first && /^(?:template|script|style)$/.test(block.tag))
        issues.push("unsupported-block:" + lang);
    }
  }

  // Read HTML tags and pass embedded scripts and styles to their own parsers.
  function markup(text = source, base = 0, injected = false) {
    const html = mask(text, ext);
    let embedded: { tag: string; start: number } | undefined;
    const ambiguous = new Set<number>();
    // Skip text, comments and other tokens that cannot declare an attribute.
    const ignore = () => {};
    const tokenizer = new Tokenizer(
      { sourceCodeLocationInfo: true },
      {
        // Read tag attributes and mark the start of embedded scripts and styles.
        onStartTag(t) {
          const pos = t.location!,
            raw = text.slice(pos.startOffset, pos.endOffset);
          const original = raw.slice(1, 1 + t.tagName.length);
          const attrs: Attrs = {};
          let spread = false;
          const isComponent =
            /^(?:hbs|handlebars|razor)$/.test(ext) && /^[A-Z]/.test(original);
          const via = channel(t.tagName, isComponent, injected);
          for (const a of t.attrs) {
            if (
              a.name.startsWith(marker) ||
              a.name === "...attributes" ||
              a.name.startsWith("v-bind")
            )
              spread = true;
            const dynamic =
              a.value.includes(marker) ||
              (/^(?:razor|cshtml)$/.test(ext) && a.value.includes("@"));
            const offset = pos.attrs?.[a.name]?.startOffset ?? pos.startOffset;
            const key = html.slice(offset, offset + a.name.length);
            record(
              base + offset,
              via,
              key,
              dynamic ? null : a.value,
              t.tagName === "label",
            );
            add(attrs, a.name, dynamic ? null : a.value);
          }
          if (ext === "hbs" || ext === "handlebars")
            for (const m of raw.matchAll(
              /\{\{\s*on(?:-([a-z]+)|\s+["']([a-z]+)["'])/gi,
            )) {
              const key = "on" + (m[1] || m[2]);
              record(base + pos.startOffset + m.index, via, key, null);
              add(attrs, key, null);
            }
          // Template branches may repeat an attribute. Treat its value as unknown.
          if (ambiguous.size) {
            for (const offset of ambiguous) {
              const key = html
                .slice(pos.startOffset, offset)
                .match(/([^\s=<>]+)$/)?.[1];
              if (key && Object.hasOwn(attrs, key.toLowerCase()))
                attrs[key.toLowerCase()] = null;
            }
            ambiguous.clear();
          }
          emit(
            base + pos.startOffset,
            isComponent ? original : t.tagName,
            attrs,
            spread,
            isComponent,
          );
          if (injected) sites[sites.length - 1].origin = "injected";
          if (!injected && /^(script|style)$/.test(t.tagName)) {
            // Check the type before treating block contents as JavaScript or CSS.
            const type = t.attrs.find((a) => a.name === "type")?.value;
            if (
              !type ||
              /^(?:module|(?:text|application)\/(?:javascript|css|ecmascript))$/i.test(
                type,
              )
            )
              embedded = { tag: t.tagName, start: pos.endOffset };
          }
          if (t.tagName === "script")
            tokenizer.state = TokenizerMode.SCRIPT_DATA;
          if (t.tagName === "style") tokenizer.state = TokenizerMode.RAWTEXT;
          if (t.tagName === "textarea" || t.tagName === "title")
            tokenizer.state = TokenizerMode.RCDATA;
        },
        onComment: ignore,
        onDoctype: ignore,
        // Parse the text between the opening and closing tags of an embedded block.
        onEndTag(t) {
          if (!embedded || embedded.tag !== t.tagName) return;
          const { tag, start } = embedded;
          embedded = undefined;
          const body = text.slice(start, t.location!.startOffset);
          if (!body.trim()) return;
          if (tag === "script") script(body, "js", base + start, true);
          else style(body, "css", base + start);
        },
        onEof: ignore,
        onCharacter: ignore,
        onWhitespaceCharacter: ignore,
        onNullCharacter: ignore,
        // Flag incomplete tags, unfinished comments and repeated attributes for review.
        onParseError: (e) => {
          if (e.code === "duplicate-attribute") ambiguous.add(e.startOffset);
          if (
            ["eof-in-tag", "eof-in-comment", "duplicate-attribute"].includes(
              e.code,
            )
          )
            issues.push(e.code + ":" + loc(base + e.startOffset).line);
        },
      },
    );
    tokenizer.write(html, true);
  }
  try {
    if (ext === "erb") {
      for (const block of source.matchAll(/<%[=-]?([\s\S]*?)%>/g)) {
        if (block[0].startsWith("<%#")) continue;
        for (const hit of block[1].matchAll(
          /\b(image_tag|link_to|button_to|form_for|form_with|label_tag|text_field_tag|select_tag|text_area_tag)\b/g,
        ))
          helpers.push({
            ...loc(block.index! + block[0].indexOf(block[1]) + hit.index!),
            name: hit[1],
          });
      }
    }
    if (ext === "vue") vueComponent();
    else if (/^(?:[cm]?[jt]s|[jt]sx)$/.test(ext)) script(source, ext);
    else if (ext === "css" || ext === "scss") style(source, ext);
    else markup();
  } catch (e) {
    issues.push("parse-failed:" + (e instanceof Error ? e.name : "unknown"));
  }
  linkLabels(sites);
  return {
    styleSource,
    // Sort by line and column because some object references were resolved later.
    declarations: written.sort(
      (a, b) => a.line - b.line || a.column - b.column,
    ),
    lines,
    issues,
    operations,
    helpers,
    sites,
    focus,
    motion,
    focusSelectors,
  };
}
