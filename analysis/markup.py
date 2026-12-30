"""Count HTML tags and check their labels, alternative text, ARIA attributes and key handlers."""

from collections import Counter

CONTROLS = {"input", "textarea", "select"}
BUTTON_TYPES = set("hidden button submit reset image".split())
KEYS = {"keydown", "keyup", "keypress"}


def interactive(tag, attrs):
    """Check whether the HTML tag and its attributes already make the element interactive."""
    if tag in ("a", "area"):
        return "href" in attrs
    if tag in ("video", "audio"):
        return "controls" in attrs
    if tag == "input":
        return (attrs.get("type") or "").strip().lower() != "hidden"
    return tag in {"button", "select", "textarea", "summary", "details", "iframe", "embed", "label"}


def markup(c, sites):
    """Count tags in one source file, then match controls to labels after reading the whole file."""
    # Count each opening tag once, even inside a loop.
    native = []
    ids = Counter()
    models = Counter()
    labels = set()
    model_labels = set()
    for s in sites:
        if s.get("origin") == "injected":
            continue
        if s["kind"] != "html":
            c["components"] += int(s["kind"] == "component")
            continue
        a, tag = s["attrs"], s["tag"].lower()
        # A tag with spread props counts toward size. Its full set of attributes is unknown.
        c["native_elements"] += 1
        c["all_images"] += int(tag == "img")
        c["all_controls"] += int(tag in CONTROLS)
        natural = interactive(tag, a)
        handler = "click" in a or not KEYS.isdisjoint(a)
        c["interactive_elements"] += int(natural or (handler and tag != "input"))
        # A duplicate ID makes a label ambiguous, even if one tag has spread props.
        if a.get("id"):
            ids[a["id"]] += 1
        if tag in CONTROLS and a.get("asp-for"):
            models[a["asp-for"]] += 1
        if s["spread"]:
            c["spread_sites"] += 1
            continue
        if tag == "label":
            if (a.get("for") or "").strip():
                labels.add(a["for"])
            if (a.get("asp-for") or "").strip():
                model_labels.add(a["asp-for"])
        native.append((tag, a))

    for tag, a in native:
        c["measurable_elements"] += 1
        c["aria_elements"] += int(any(k.startswith("aria-") for k in a))
        if "click" in a and not interactive(tag, a) and tag not in {"input", "option", "optgroup"}:
            c["click_targets"] += 1
            c["key_pairs"] += int(bool(KEYS.intersection(a)))

        if tag == "img":
            c["images"] += 1
            if "alt" not in a:
                c["alt_absent"] += 1
            else:
                # A bound alt attribute is present even if its value depends on data at runtime.
                c["alt_explicit"] += 1
                if a["alt"] is None:
                    c["alt_bound"] += 1
                elif a["alt"].strip():
                    c["alt_text"] += 1
                else:
                    c["alt_empty"] += 1
        if tag not in CONTROLS:
            continue
        if tag == "input":
            if "type" in a and a["type"] is None:
                c["skipped_type"] += 1
                continue
            if a.get("type", "").lower().strip() in BUTTON_TYPES:
                continue
        c["form_controls"] += 1
        # Only link a label to a unique ID or Razor model in this file.
        ref, model = a.get("id"), a.get("asp-for")
        linked = (ref in labels and ids[ref] == 1) or (model in model_labels and models[model] == 1)
        names = [a[k] for k in ("aria-label", "aria-labelledby") if k in a]
        aria = any(v is None or v.strip() for v in names)
        c["label_ref"] += int(linked)
        c["label_aria"] += int(aria)
        c["label_bound"] += int(
            not linked and None in names and not any((v or "").strip() for v in names)
        )
        # A dynamic ID might match a label at runtime. Leave unresolved cases out of the percentage.
        if not (linked or aria) and any(k in a and a[k] is None for k in ("id", "asp-for")):
            c["label_unresolved"] += 1
            c["form_controls"] -= 1
            continue
        c["labelled"] += int(linked or aria)
