// Test which spellings and source locations count as accessibility declarations.

import test from "node:test";
import assert from "node:assert/strict";
import { detect } from "../src/detector.ts";

// Scan a short example and return its declarations.
function read(ext: string, source: string) {
  const r = detect("example." + ext, source);
  assert.deepEqual(r.issues, []);
  return r.declarations;
}

// Get just the property names so tests can compare spellings and counts.
const names = (s: string, ext = "tsx") => read(ext, s).map((d) => d.name);

// Check that all five ways of writing aria-label give the same name and keep their own locations.
test("One property, one declaration across five ways to set it", () => {
  const x = read(
    "tsx",
    [
      '<><button aria-label="Open"/><Button ariaLabel={text}/></>;',
      'el.setAttribute("aria-label", value);el.ariaLabel="Open";',
      '<Input inputProps={{"aria-label":"Open"}}/>;',
    ].join("\n"),
  );
  assert.deepEqual(
    x.map((d) => d.name),
    Array(5).fill("aria-label"),
  );
  assert.deepEqual(
    x.map((d) => d.via),
    ["native", "component", "script", "script", "object"],
  );
  assert.deepEqual(
    x.map((d) => d.line),
    [1, 1, 2, 2, 3],
  );
  assert.equal(x[1].spelling, "ariaLabel");
  assert.deepEqual(
    names('<Button ariaLabel="menu" aria-expanded={false} ariaControls="m"/>'),
    ["aria-label", "aria-expanded", "aria-controls"],
  );
});

// Count a property where it is written. Reusing the same props object adds no new declaration.
test("Shared component definition, forwarding and literal configurations have independent locations", () => {
  const defs = 'function Close(){return <button aria-label="Close"/>}';
  assert.deepEqual(names(defs + "; <><Close/><Close/><Close/></>"), [
    "aria-label",
  ]);
  assert.deepEqual(
    names(
      'function A({ariaLabel}){return <button aria-label={ariaLabel}/>} <A ariaLabel="label"/>',
    ),
    ["aria-label", "aria-label"],
  );
  const x = names(
    'const p={ariaLabel:caption}; const other={ariaLabel:"ignored"}; const config={alt:"ignored"}; <><A {...p}/><A {...p}/><A {...unknown}/><A {...{ariaLive:"polite"}}/><A data={{alt:3}}/><X slotProps={{input:{"aria-label":"name"}}}/></>',
  );
  assert.deepEqual(x, ["aria-label", "aria-live", "aria-label"]);
  // Stop at one reference and skip a name shared by a variable and a parameter.
  assert.deepEqual(names("const p={alt:x};const q=p; <X {...q}/>"), []);
  assert.deepEqual(
    names("const p={ariaLabel:x}; function C(p){return <X {...p}/> }"),
    [],
  );
});

// Check examples that look like accessibility code but never set a supported property.
test("No credit for comments, generic keys, made-up aliases, removals or selectors", () => {
  assert.deepEqual(
    names(
      '/* <Button ariaLabel="x"/> */ const msg="<img alt>"; <X accessibleName="no" ariaLabelId="id" ariaTitle="no" aria-bogus="no" altText="no" ariaLabel={undefined} onKeyUp={false}/>',
    ),
    [],
  );
  assert.deepEqual(
    names(
      'el.removeAttribute("aria-label");el.attr("aria-label");el.ariaLabel=null; el.setAttribute("aria-live",null);el.removeEventListener("keyup",f);el.toggleAttribute("aria-hidden");el.classList.remove("sr-only");',
    ),
    [],
  );
  assert.deepEqual(
    names(
      '@code { // <img alt="x"/>\n void A(){string s="}";} }\n<label for="y"></label>',
      "razor",
    ),
    ["for"],
  );
  assert.deepEqual(
    names("/* .sr-only {} */ .sr-only {position:absolute}", "css"),
    [],
  );
});

// Check that the DOM and component parsers agree and count each createElement prop once.
test("JS writes, native bindings and listeners share categories without double-counting createElement", () => {
  assert.deepEqual(
    names(
      'React.createElement("img",{alt:src});React.createElement(Button,{ariaLabel:text,onKeyUp:cb});el.addEventListener("keydown",f);el.onkeypress=f;el.ariaLabelledByElements=[label];el.alt="alt";el.htmlFor="name";',
    ),
    [
      "alt",
      "aria-label",
      "keyup",
      "keydown",
      "keypress",
      "aria-labelledby",
      "alt",
      "for",
    ],
  );
  assert.deepEqual(
    names(
      '<><label htmlFor="f"/><input aria-describedby="id" /><img alt=""/><img alt={x}/></>',
    ),
    ["for", "aria-describedby", "alt", "alt"],
  );
  assert.deepEqual(names('el.innerHTML="<button aria-label=hi></button>"'), [
    "aria-label",
  ]);
});

// Match sr-only as a whole class name, including when a framework binds the class.
test("Recognize exact sr-only class tokens and preserve other binding syntax", () => {
  assert.deepEqual(
    names(
      '<><X className="other sr-only" /><b className="not-sr-only"/><i className="sr-only-ish"/></>',
    ),
    ["sr-only"],
  );
  assert.deepEqual(
    names(
      'el.classList.add("sr-only");el.className="a sr-only";el.setAttribute("class","sr-only");',
    ),
    Array(3).fill("sr-only"),
  );
  assert.deepEqual(
    names(
      '<template><X :ariaLabel="msg" :inputProps="{ariaHidden:false}" /><div @keydown.enter="go" class="sr-only"/></template>',
      "vue",
    ),
    ["aria-label", "aria-hidden", "keydown", "sr-only"],
  );
  assert.deepEqual(
    names(
      '<x-button [ariaLabel]="text" (keyup)="fn()"></x-button><input [attr.aria-label]="text">',
      "html",
    ),
    ["aria-label", "keyup", "aria-label"],
  );
});

// Distinguish a stylesheet with no matches from a component with no styles.
test("Availability of inline CSS is independent of matches", () => {
  for (const [ext, text] of [
    ["html", "<style>.a{color:red}</style>"],
    ["vue", "<style>.b{}</style>"],
    ["css", ".c{}"],
  ]) {
    const result = detect("x." + ext, text);
    assert.equal(result.styleSource, true);
    assert.equal(result.focusSelectors.length + result.motion.length, 0);
  }
  assert.equal(
    detect("x.vue", "<template><button/></template>").styleSource,
    false,
  );
  assert.deepEqual(names("el.onkeydown=false;"), []);
});
