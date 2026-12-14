import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// The page is driven by getElementById, so a renamed or misspelt id kills a
// feature without an error. These checks are static and cost nothing to run.
const read = name => readFileSync(new URL("../public/practice/" + name, import.meta.url), "utf8");
const html = read("index.html");
const live = read("live.js");

// A personal app has no business in an index, and the page repeats what
// /robots.txt already says.
assert.match(html, /<meta name="robots" content="noindex, nofollow">/);

const all = [...html.matchAll(/ id="([\w-]+)"/g)].map(([, id]) => id);
const ids = new Set(all);
assert.deepEqual(all.filter((id, at) => all.indexOf(id) !== at), [], "duplicate ids");

const used = [...new Set([...live.matchAll(/\$\('([\w-]+)'\)/g)].map(([, id]) => id))];
assert.deepEqual(used.filter(id => !ids.has(id)), [], "ids live.js reaches for that the page lacks");

for (const [, name, value] of html.matchAll(/(aria-controls|aria-describedby|aria-labelledby)="([^"]+)"/g)) {
  assert.deepEqual(value.split(/\s+/).filter(id => !ids.has(id)), [], name + " points at a missing element");
}

for (const [, attrs, text] of html.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)) {
  assert.ok(/\baria-label=/.test(attrs) || /[^<\s]/.test(text), "a button has no name: " + attrs.trim());
}
for (const name of ["index.html", "live.js"]) {
  const text = read(name);
  for (const ending of ["습니다", "됩니다", "합니다", "입니다", "십시오"]) {
    assert.ok(!text.includes(ending), name + " fell out of 해요체: " + ending);
  }
}

for (const [, attrs] of html.matchAll(/<img([^>]*)>/g)) {
  assert.ok(/\balt=/.test(attrs), "an image has no alt: " + attrs.trim());
}

// The caption box leans on this wrapper: it takes the auto top margin that
// parks a short exchange at the bottom, so both lines must stay inside it.
const captions = html.match(/<div id="captions"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/)?.[1] || "";
assert.match(captions, /<div id="captionInner">[\s\S]*id="user"[\s\S]*id="tutor"/, "captions lost their wrapper");

