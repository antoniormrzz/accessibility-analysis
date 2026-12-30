// Test the scanner on small examples of markup, scripts, styles and component templates.

import test from "node:test";
import assert from "node:assert/strict";
import { detect } from "../src/detector.ts";
import { scope } from "../src/source-blobs.ts";

// Check what the scanner can tell from an explicit JSX attribute and what stays unknown.
test("JSX distinguishes native sites, custom components, dynamic names, empty alt and spreads", () => {
  const input = `// <img alt="comment"/>
 const view = <main><Button aria-label="save" onClick={save}/>
 <img alt=""/><img alt={name}/><img {...props}/><img alt={'photo'}/>
 <div tabIndex={2} onClick={save} onKeyDown={key}/></main>
 const s = '<img alt="string"/>'; dialog?.focus();`;
  const result = detect("test.tsx", input);
  assert.deepEqual(result, detect("test.tsx", input));
  assert.deepEqual(result.issues, []);
  assert.deepEqual(
    result.sites.map((s) => s.tag),
    ["main", "Button", "img", "img", "img", "img", "div"],
  );
  assert.equal(result.sites[1].kind, "component");
  // The four images have empty, dynamic, unknown and literal alt values in that order.
  assert.deepEqual(
    result.sites.slice(2, 6).map((s) => s.attrs.alt),
    ["", null, undefined, "photo"],
  );
  assert.equal(result.sites[4].spread, true);
  assert.deepEqual(result.sites[6].attrs, {
    tabindex: "2",
    click: null,
    keydown: null,
  });
  assert.deepEqual(result.focus, [5]);
});

// Make sure line numbers refer to the whole Vue file, even inside separate blocks.
test("Vue script, template bindings and scoped style use original source lines", () => {
  const x = detect(
    "card.vue",
    `<template>
 <label for="qty">Count</label><input id="qty" @keydown.enter="save"/>
 <img :alt="caption" /><Card :aria-label="name" @click="save"/>
 </template>
 <script setup lang="ts">field.focus()</script>
 <style scoped>.field:focus-visible {outline: 1px solid} @media (prefers-reduced-motion: reduce){}</style>`,
  );
  assert.deepEqual(x.issues, []);
  assert.deepEqual(x.sites[1].labelLines, [2]);
  assert.deepEqual(x.sites[2].attrs, { alt: null });
  assert.deepEqual(x.sites[3].attrs, { "aria-label": null, click: null });
  assert.deepEqual(x.focus, [5]);
  assert.equal(x.motion[0].line, 6);
  assert.equal(x.focusSelectors[0].line, 6);
});

// Read Angular event bindings and literal templates directly from the source.
test("Angular bindings and literal inline templates retain locations without executing code", () => {
  const x = detect(
    "app.component.ts",
    `@Component({template: '<button [attr.aria-label]="label" (click)="go()" (keydown.enter)="go()">OK</button>'})
 class App{}; throw Error('never run')`,
  );
  assert.deepEqual(x.issues, []);
  assert.deepEqual(x.sites[0].attrs, {
    "aria-label": null,
    click: null,
    keydown: null,
  });
  assert.equal(x.sites[0].line, 1);
});

// Keep HTML around template expressions and flag attributes that appear in competing branches.
test("Server templates mask expressions, preserve static tags and flag conditional duplicates", () => {
  for (const [ext, expr] of [
    ["php", "<?php echo $name; ?>"],
    ["erb", "<%= name %>"],
    ["ejs", "<%= name %>"],
    ["cshtml", "@Model.Name"],
    ["html", "{{ name }}"],
    ["hbs", "{{@name}}"],
  ]) {
    const x = detect(
      "page." + ext,
      '<!-- <img> -->\n<img alt="' +
        expr +
        '"><script>const s="<img>"</script>',
    );
    assert.deepEqual(
      x.sites.map((s) => s.tag),
      ["img", "script"],
    );
    assert.equal(x.sites[0].attrs.alt, null);
    assert.equal(x.sites[0].line, 2);
  }
  const x = detect(
    "view.html",
    '<span {% if x %}role="status"{% else %} role="alert"{% endif %}></span>',
  );
  assert.equal(x.sites[0].attrs.role, null);
  assert.deepEqual(x.issues, ["duplicate-attribute:1"]);
  const h = detect(
    "menu.hbs",
    '<button {{on "click" this.save}} aria-pressed={{this.on}}>X</button>',
  );
  assert.deepEqual(h.sites[0].attrs, { click: null, "aria-pressed": null });
});

// Report broken code and ignore the reduced-motion rule inside the CSS comment.
test("Parser failures are explicit and CSS comments do not create accessibility observations", () => {
  assert.ok(detect("bad.tsx", "const v = <button").issues.length);
  const s = detect(
    "a.scss",
    "/* @media (prefers-reduced-motion: reduce){} */\na { &:focus-visible {color: red;} }",
  );
  assert.equal(s.motion.length, 0);
  assert.equal(s.focusSelectors.length, 1);
  assert.ok(detect("bad.css", "a { ").issues.length);
});

// Check which paths to skip and distinguish unsupported formats from excluded files.
test("Scope is consistent across source roots, fixtures and unsupported syntax", () => {
  for (const p of [
    "vendor/js/app.js",
    "src/__tests__/x.tsx",
    "app/x.spec.js",
    "src/x.min.js",
    "app/locales/en.js",
    "dist/bundle.js",
    "app/a.stories.tsx",
  ])
    assert.equal(scope(p), "excluded");
  assert.equal(scope("app/routes/main.svelte"), "unsupported");
  assert.equal(scope("app/pages/x.vue", ["app/pages/"]), "scan");
  assert.equal(scope("app/pages-old/x.vue", ["app/pages/"]), "outside");
});

// Check that changing an attribute, removing it and inserting markup produce different records.
test("DOM writes, removals, listeners and HTML insertion have separate evidence", () => {
  const x = detect(
    "a.js",
    [
      "// el.setAttribute('aria-fake','no')",
      "el.setAttribute('aria-label', translate('name')); el.ariaExpanded='true'",
      "el.addEventListener('keydown', handle); el.removeAttribute('aria-label');",
      "el.innerHTML='<input aria-required=true>'; React.createElement('img',{alt:'tree'})",
    ].join("\n"),
  );
  assert.deepEqual(
    x.operations.map((o) => [o.line, o.action, o.name]),
    [
      [2, "setAttribute", "aria-label"],
      [2, "setProperty", "aria-expanded"],
      [3, "addEventListener", "keydown"],
      [3, "removeAttribute", "aria-label"],
      [4, "elementProp", "alt"],
    ],
  );
  assert.equal(x.sites[0].origin, "injected");
  assert.equal(x.sites[0].attrs["aria-required"], "true");
  assert.deepEqual(
    detect("app.html", "<script>input.focus()</script>").focus,
    [1],
  );
});

// Check label links, helper calls and event handlers, including cases with no assigned value.
test("Razor bindings, Rails helpers, capture handlers and absent props", () => {
  const page = detect(
    "page.cshtml",
    '<label asp-for="Password">PW</label>\n<input asp-for="Password"/><button @onclick="go">go</button>',
  );
  assert.deepEqual(page.sites[1].labelLines, [1]);
  assert.deepEqual(page.sites[2].attrs, { click: null });
  assert.equal(
    detect("view.erb", '<%= image_tag "path" %>').helpers[0].name,
    "image_tag",
  );
  const jsx = detect(
    "view.tsx",
    "<div onClick={null} onKeyDownCapture={go} onKeyUp={undefined}/>",
  );
  assert.deepEqual(jsx.sites[0].attrs, { keydown: null });
  // A repeated ID makes it unclear which input the label belongs to.
  const html = detect(
    "view.html",
    '<label for="n">n</label><input id="n"><input id="n">',
  );
  assert.equal(html.sites[1].labelLines, undefined);
});

// Only the last call has both a real statement and a known attribute name.
test("Dynamically generated ARIA names and comments do not create explicit declarations", () => {
  const result = detect(
    "widget.ts",
    `// button.setAttribute("aria-busy","true")
 button.setAttribute(name, value)
 button.setAttribute("aria-label", label)`,
  );
  assert.deepEqual(
    result.declarations.map((d) => d.name),
    ["aria-label"],
  );
});
