// Run from this package directory: node --test gui/quote-model.test.mjs
// gui/ is CommonJS for the Rune host while package.json says "module", so the
// model is loaded through a small wrapper.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

const module = { exports: {} }
new Function("module", "exports", "require", readFileSync(new URL("./quote-model.js", import.meta.url), "utf8"))(module, module.exports, () => {
  throw new Error("the model must not import anything")
})
const M = module.exports
const at = (doc, words) => {
  for (const b of doc.blocks) if (b.vis.includes(words)) return b.at + b.vis.indexOf(words)
  throw new Error("not on screen: " + words)
}
const tapped = (text, ...words) => {
  const doc = M.prepare(text)
  return M.passages(doc, words.reduce((sel, w) => M.tap(doc, sel, at(doc, w)), M.empty()))
}
const dragged = (text, from, to) => {
  const doc = M.prepare(text)
  return M.passages(doc, M.drag(doc, M.empty(), at(doc, from), at(doc, to)))
}
const LIST = `Intro line.

1. **Example point.** The text holds \`01/02/2099\` and \`2099-02-01\`.
   Second line here.
   - 30 words are *marked*
     - deeper point
   - the last sub point
2. See [the notes](https://example.com/a_(b)?id=7).
* [x] Task done`
const TABLE = `| Name | Count | Note |
|---|---:|:--|
| Alpha | 100 | Sample |
| **Örnek** | 1.000 | \`a|b\` here |

After.`

test("a tapped passage is its source without the list marker", () => {
  assert.deepEqual(tapped(LIST, "Example point"), ["**Example point.** The text holds `01/02/2099` and `2099-02-01`.\nSecond line here."])
  assert.deepEqual(tapped(LIST, "marked"), ["30 words are *marked*"])
  assert.deepEqual(tapped(LIST, "the notes"), ["See [the notes](https://example.com/a_(b)?id=7)."])
  assert.deepEqual(tapped(LIST, "Task done"), ["Task done"])
})

test("neighbouring list items stay a list; others stay apart, in reading order", () => {
  assert.deepEqual(tapped(LIST, "deeper", "marked"), ["  - 30 words are *marked*\n    - deeper point"])
  assert.deepEqual(tapped(LIST, "the last", "Intro"), ["Intro line.", "the last sub point"])
})

test("tapping again lets go", () => {
  assert.deepEqual(tapped(LIST, "Intro", "Intro"), [])
})

test("table rows bring their header once", () => {
  assert.deepEqual(tapped(TABLE, "Örnek"), ["| Name | Count | Note |\n|---|---:|:--|\n| **Örnek** | 1.000 | `a|b` here |"])
  assert.deepEqual(tapped(TABLE, "Alpha", "Örnek"), [TABLE.split("\n\n")[0]])
  assert.equal(M.prepare(TABLE).blocks[2].vis, "Örnek | 1.000 | a|b here")
})

test("code stays whole, blank lines and all", () => {
  const code = "```sh\n./example --part 2 \\\n\n  --show | less\n```"
  assert.deepEqual(tapped("Before\n\n" + code + "\nAfter", "--show"), [code])
  assert.deepEqual(dragged(code, "part", "show"), ["part 2 \\\n\n  --show"])
})

test("a heading takes its section", () => {
  const text = "# Top\n\nOne.\n\n## Sub\n\n- a1\n- b1\n\n## Next\n\nTwo."
  assert.deepEqual(tapped(text, "Sub"), ["## Sub\n\n- a1\n- b1"])
  assert.deepEqual(tapped(text, "Top"), [text])
})

test("dragged words are exactly what the screen shows", () => {
  assert.deepEqual(dragged("Let's take **Example**: the second part is here.", "Example", "Example"), ["Example"])
  assert.deepEqual(dragged("Let's take **Example**: the second part is here.", "econd", "ake"), ["take Example: the second"])
  assert.deepEqual(dragged("Open `/tmp/a-b/c.js` now", "tmp", "tmp"), ["/tmp/a-b/c.js".slice(1)])
  assert.deepEqual(dragged("Örnek cümle için önce şurada birkaç sözcük, sonra çıkış.", "şurada", "sözc"), ["şurada birkaç sözcük"])
  assert.deepEqual(dragged(LIST, "30", "deeper"), ["30 words are marked\ndeeper"])
})

test("a full stop or an opening quote brings its word", () => {
  const text = "He said “hello there” and left. Then (maybe) back."
  assert.deepEqual(dragged(text, ". Then", ". Then"), ["left."])
  assert.deepEqual(dragged(text, "“", "“"), ["“hello"])
  assert.deepEqual(dragged("a | b", "|", "|"), ["|"])
})

test("words inside a taken passage narrow it; a tap widens again", () => {
  const doc = M.prepare("Alpha beta gamma.\n\nDelta.")
  let sel = M.tap(doc, M.empty(), 0)
  sel = M.drag(doc, sel, 6, 6)
  assert.deepEqual(M.passages(doc, sel), ["beta"])
  assert.deepEqual(M.passages(doc, M.tap(doc, sel, 7)), [])
  assert.deepEqual(M.passages(doc, M.tap(doc, sel, 0)), ["Alpha beta gamma."])
})

test("a long paragraph is taken by sentence, with its markers", () => {
  const s = ["Dr. Example read **the sample text** on 1. Mayıs and found nothing in it but words for a test.", "Şimdi [bir örnek](https://x.y) geliyor, çünkü bu cümle yalnızca deneme için yazıldı ve uzun olmalı.", "İkinci örnek ise sayı içeriyor: 1.000,00 birim var. Bu da kısa bir soru mu?", "The last sentence is only here to make this paragraph long enough for the test."]
  const text = s.join(" ")
  assert.ok(text.length > 280)
  assert.deepEqual(tapped(text, "sample text"), [s[0]])
  assert.deepEqual(tapped(text, "bir örnek"), [s[1]])
  assert.deepEqual(tapped(text, "sample text", "bir örnek"), [s[0] + " " + s[1]])
})

test("card code is never offered", () => {
  const card = '<!--betterui\nroot = Card("Weekly", "", [x])\n-->'
  assert.equal(M.prepare("Here it is.\n\n" + card).source, "Here it is.")
  assert.equal(M.prepare(card).blocks.length, 0)
  assert.equal(M.prepare('Pick.\n\n```oc-panel\n{"id":"a"}\n```\n\nThanks.').source, "Pick.\n\nThanks.")
  assert.equal(M.prepare("A\n\n```ui\nroot = Card()\n```").source, "A")
  assert.ok(M.prepare("```ui\nrow A B\n```").blocks.length)
})

test("odd characters survive", () => {
  for (const text of ["2 * 3 * 4 = 24", "snake_case_name and __init__.py", "a \\*literal\\* star", "price ~5 to ~6", "[ ] not a link (really)", "`unclosed and **open", "👩🏽‍🚀 emoji ok", "x < y > z", "| lonely pipe"]) {
    assert.deepEqual(tapped(text, M.prepare(text).blocks[0].vis.slice(0, 3)), [text])
  }
  assert.equal(M.prepare("snake_case_name").blocks[0].vis, "snake_case_name")
  assert.equal(M.prepare("2 * 3 * 4").blocks[0].vis, "2 * 3 * 4")
})

test("all passages together are the whole message", () => {
  for (const text of ["# T\n\nOne.\n\n- a\n- b\n\n```\nx\n```\n\nEnd.", "Only one."]) {
    const doc = M.prepare(text)
    assert.deepEqual(M.passages(doc, { units: new Set(doc.units.keys()), words: null }), [text])
  }
})

test("every line fits, and every drawn character is found again", () => {
  const doc = M.prepare(LIST + "\n\n" + TABLE + "\n\n" + "averyveryverylongwordwithoutanybreak".repeat(4))
  const lay = M.layout(doc, 390)
  for (const l of lay.lines) {
    const b = doc.blocks[l.b]
    assert.ok(l.x + M.widthOf(b, l.from, b.vis[l.to - 1] === " " ? l.to - 1 : l.to) <= 390.01)
    for (let i = l.from; i < l.to; i++) {
      const w = M.widthOf(b, i, i + 1)
      if (w) assert.equal(M.hit(doc, lay, l.x + M.widthOf(b, l.from, i) + w / 2, l.top + l.gap + 2), b.at + i)
    }
  }
  const p = M.point(doc, lay, at(doc, "Örnek"))
  assert.equal(M.hit(doc, lay, p.x + 1, p.y + 1), at(doc, "Örnek"))
})

test("a very long answer opens at once", () => {
  const text = Array.from({ length: 1500 }, (_, i) => `## Part ${i}\n\nThis is **paragraph** ${i} with [a link](https://x.y/${i}) and enough words to wrap over two lines on a phone.\n\n- one\n- two`).join("\n\n")
  const t = performance.now()
  const doc = M.prepare(text)
  M.layout(doc, 390)
  assert.ok(performance.now() - t < 1500, "took " + (performance.now() - t))
  assert.equal(M.passages(doc, M.tap(doc, M.empty(), at(doc, "Part 700")))[0].startsWith("## Part 700\n\nThis is **paragraph** 700"), true)
})
