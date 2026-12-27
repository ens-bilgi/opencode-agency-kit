// Turns a message's Markdown into text you can point at: blocks of visible
// characters that remember where they came from, the passages a tap takes, the
// lines they wrap into, and the text a selection stands for. Pure; no imports.
//
// Rules: a tapped passage gives back its source, character for character, minus
// its own list marker. Words picked by dragging give exactly what is on screen.
// Positions count visible characters through the whole message; every block
// starts at `at` and is followed by one position that belongs to no character.

const BOLD_ON = 1, ITALIC = 2, CODE = 4, LINK = 8, STRIKE = 16;
const LONG = 280; // a longer paragraph is offered sentence by sentence

// Advance widths of the app's Inter at weight 400 and 600, drawn at 16, in 1/1000 em:
// {width: characters}. The host has no text measuring call for plugins.
// Widths measured from Inter, © 2016 The Inter Project Authors (github.com/rsms/inter), SIL OFL 1.1. No font files are included.
const REGULAR = {"238": "ijlìíîïĩīĭįıĵĺļł", "253": "‘’", "265": "I¸ÌÍÎÏĨĪĬĮİ", "266": "¦", "278": "  ", "280": "!,.:·", "281": "¡", "293": ";", "295": "'", "299": "¹", "307": "ſ", "313": "`´", "325": "tţŧ", "329": "|", "336": "ľ", "356": "/\\ŀ", "357": "()[]", "363": "f", "371": "rŕŗř", "374": "ť", "377": "‹›", "402": "1", "410": "„", "422": "{}", "429": "“”", "436": "²", "441": "³", "450": "ª", "452": "°", "456": "_", "457": "-", "459": "\"", "467": "^", "470": "¯", "477": "ĳ", "479": "º", "498": "*", "500": "–", "513": "?¿", "521": "ĸ", "522": "sśŝşš", "542": "x", "544": "kzķźżž", "546": "¥", "556": "•", "557": "avyàáâãäåýÿāăąŷ", "559": "Ŀ", "561": "7", "562": "LĹĻĽ", "565": "§", "566": "c¢çćĉċč", "567": "JĴ", "576": "«»", "578": "eèéêëēĕėęě", "579": "ð", "582": "µ", "586": "Fhnu¨ñùúûüĥħńņňŋũūŭůűų", "590": "₺", "591": "5Ł", "594": "oòóôõöøōŏő", "598": "¶", "599": "EÈÉÊËĒĔĖĘĚ", "604": "2", "607": "bdpq£þđ™", "608": "gĝğġģ", "612": "ß", "615": "8", "616": "369", "627": "ZŹŻŽ", "629": "#0", "632": "Þ", "636": "P", "639": "$SŚŜŞŠ", "640": "&", "642": "RTŔŖŘŢŤŦ", "643": "4", "652": "B", "658": "+<=>~¬±×÷−≈≠≤≥", "662": "®", "663": "€", "667": "KĶ", "675": "YÝŶŸ", "678": "X", "686": "AVÀÁÂÃÄÅĀĂĄ", "705": "ď", "718": "DĎ", "721": "¤", "729": "CÇĆĈĊČ", "733": "ÐĐ", "739": "HĤ", "740": "UÙÚÛÜŨŪŬŮŰŲ", "744": "GĜĞĠĢ", "749": "NÑŃŅŇŊ", "763": "OQÒÓÔÕÖØŌŎŐ", "771": "Ħ", "793": "¼", "811": "wŵ", "831": "↑↓", "832": "Ĳ", "837": "½", "841": "…", "872": "m", "873": "¾", "880": "✓", "882": "✗", "898": "M", "911": "©", "913": "æ", "951": "←→", "967": "%@", "981": "WŴ", "991": "Æ", "992": "œ", "1000": "—", "1003": "Œ"};
const SEMIBOLD = {"249": "  ", "258": "ijlìíîïĩīĭįıĵĺļł", "273": "IÌÍÎÏĨĪĬĮİ", "285": "‘’", "310": ",.:·", "312": "!¡¦", "317": "¹", "319": "';", "329": "¸ſ", "343": "`´", "353": "tţŧ", "355": "|", "367": "()[]", "374": "ľ", "376": "/\\", "384": "f", "393": "rŕŗř", "410": "‹›", "416": "ŀ", "418": "1", "419": "ť", "446": "¯", "447": "²", "451": "{}", "455": "°", "457": "³", "458": "ª", "462": "-", "469": "_„", "479": "^", "484": "º", "490": "”", "495": "“", "498": "•", "500": "–", "515": "\"", "517": "ĳ", "537": "*", "544": "?s¿śŝşš", "560": "zźżž", "561": "¥", "562": "ĸ", "563": "LĹĻĽ", "564": "x", "565": "§", "566": "kķ", "570": "aàáâãäåāăąĿ", "572": "7", "577": "JĴ", "579": "c¢çćĉċč", "582": "v", "583": "yýÿŷ", "586": "F", "587": "eèéêëēĕėęě", "590": "ð", "597": "¶", "600": "Ł", "604": "EoÈÉÊËòóôõöøĒĔĖĘĚōŏő", "607": "n¨ñńņňŋ", "608": "huùúûüĥħũūŭůűų", "610": "5µ", "619": "2", "620": "bdpqþđ", "621": "gĝğġģ", "625": "₺", "626": "£", "627": "™", "629": "«»", "633": "3", "636": "689", "640": "ß", "641": "#", "643": "P", "649": "$SŚŜŞŠ", "650": "ZŹŻŽ", "651": "RŔŖŘ", "655": "Þ", "657": "0BTŢŤŦ", "659": "&", "661": "®", "664": "4", "670": "+<=>~¬±×÷−≈≠≤≥", "676": "€", "699": "KĶ", "709": "YÝŶŸ", "715": "X", "719": "DĎ", "723": "V", "724": "AÀÁÂÃÄÅĀĂĄ", "732": "UÙÚÛÜŨŪŬŮŰŲ", "735": "CÇĆĈĊČď", "742": "HĤ", "746": "¤", "748": "GĜĞĠĢ", "750": "ÐĐ", "755": "NÑŃŅŇŊ", "766": "OÒÓÔÕÖØŌŎŐ", "770": "Q", "793": "Ħ", "824": "¼", "834": "wŵ", "851": "Ĳ", "862": "½", "878": "↑↓", "880": "✓", "881": "✗", "897": "m", "901": "¾", "909": "æ", "911": "©", "918": "M", "929": "…", "951": "←→", "986": "œ", "993": "%", "999": "@", "1000": "—", "1012": "Æ", "1014": "Œ", "1016": "WŴ"};
const table = (groups) => {
  const out = Object.create(null);
  for (const w of Object.keys(groups)) for (const c of groups[w]) out[c] = Number(w) / 1000;
  return out;
};
const W400 = table(REGULAR);
const W600 = table(SEMIBOLD);
const MONO = 0.6;

// ---------------------------------------------------------------- cleaning
// Card programs and panel markers are drawn as cards, never read as text.
function clean(text) {
  return String(text || "")
    .replace(/\r\n?/g, "\n")
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .replace(/^[ \t]*(`{3,}|~{3,})oc-panel\b[^\n]*\n[\s\S]*?(?:\n[ \t]*\1[ \t]*$|$(?![\s\S]))/gm, "")
    .replace(/^[ \t]*(`{3,}|~{3,})ui\b[^\n]*\n(?=[\s\S]*?^\s*root\s*=)[\s\S]*?(?:\n[ \t]*\1[ \t]*$|$(?![\s\S]))/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ----------------------------------------------------------------- inline
// Visible characters of `raw`: {vis, map (index in raw), sty, spans}. A span
// remembers its markers, so a passage holding all of it keeps them.
function inline(raw) {
  const vis = [], map = [], sty = [], spans = [];
  const put = (c, i, s) => {
    vis.push(c);
    map.push(i);
    sty.push(s);
  };
  const word = (c) => !!c && /[\p{L}\p{N}]/u.test(c);
  function span(open, from, to, close, style) {
    const at = vis.length;
    walk(from, to, style);
    spans.push({ from: at, to: vis.length, open: [open, from], close: [to, close] });
  }
  function closing(mark, from, to) {
    for (let i = from + 1; i <= to - mark.length; i++) {
      if (raw[i] === "\\") i++;
      else if (raw[i] === "`") {
        const run = /^`+/.exec(raw.slice(i))[0];
        const end = raw.indexOf(run, i + run.length);
        if (end > 0 && end < to) i = end + run.length - 1;
      } else if (raw.startsWith(mark, i) && !/\s/.test(raw[i - 1])) {
        if (mark.length === 1 && raw[i + 1] === mark) {
          i++;
          continue;
        }
        if (mark[0] === "_" && word(raw[i + mark.length])) continue;
        return i;
      }
    }
    return -1;
  }
  function link(i, to) {
    let depth = 0;
    for (let j = i; j < to; j++) {
      if (raw[j] === "\\") j++;
      else if (raw[j] === "[") depth++;
      else if (raw[j] === "]" && --depth === 0) {
        if (raw[j + 1] !== "(") return null;
        let round = 0;
        for (let k = j + 1; k < to; k++) {
          if (raw[k] === "(") round++;
          else if (raw[k] === ")" && --round === 0) return [j, k + 1];
        }
        return null;
      }
    }
    return null;
  }
  function walk(i, to, s) {
    while (i < to) {
      const c = raw[i];
      if (c === "\\" && i + 1 < to && /[!-/:-@[-`{-~]/.test(raw[i + 1])) {
        put(raw[i + 1], i + 1, s);
        i += 2;
        continue;
      }
      if (c === "\n") {
        put(" ", i++, s);
        continue;
      }
      if (c === "`") {
        const run = /^`+/.exec(raw.slice(i, to))[0];
        const end = raw.indexOf(run, i + run.length);
        if (end > 0 && end < to) {
          const at = vis.length;
          for (let k = i + run.length; k < end; k++) put(raw[k] === "\n" ? " " : raw[k], k, s | CODE);
          spans.push({ from: at, to: vis.length, open: [i, i + run.length], close: [end, end + run.length] });
          i = end + run.length;
          continue;
        }
      }
      if (c === "[" || (c === "!" && raw[i + 1] === "[")) {
        const start = c === "!" ? i + 1 : i;
        const l = link(start, to);
        if (l && l[0] > start + 1) {
          span(i, start + 1, l[0], l[1], s | LINK);
          i = l[1];
          continue;
        }
      }
      if (c === "<") {
        const auto = /^<((?:https?:|mailto:)[^\s>]+)>/.exec(raw.slice(i, to));
        if (auto) {
          span(i, i + 1, i + 1 + auto[1].length, i + auto[0].length, s | LINK);
          i += auto[0].length;
          continue;
        }
        const br = /^<br\s*\/?>/i.exec(raw.slice(i, to));
        if (br) {
          put(" ", i, s);
          i += br[0].length;
          continue;
        }
      }
      if (c === "*" || c === "_" || c === "~") {
        const two = raw[i + 1] === c;
        const mark = two ? c + c : c;
        const next = raw[i + mark.length];
        if ((c !== "~" || two) && next && !/\s/.test(next) && !(c === "_" && word(raw[i - 1]))) {
          const end = closing(mark, i + mark.length, to);
          if (end > 0) {
            span(i, i + mark.length, end, end + mark.length, s | (c === "~" ? STRIKE : two ? BOLD_ON : ITALIC));
            i = end + mark.length;
            continue;
          }
        }
        for (const m of mark) put(m, i++, s);
        continue;
      }
      put(c, i++, s);
    }
  }
  walk(0, raw.length, 0);
  return { vis: vis.join(""), map, sty, spans };
}

// ----------------------------------------------------------------- blocks
const FENCE = /^(\s*)(`{3,}|~{3,})(.*)$/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])(?:\s+(.*)|\s*)$/;
const DIVIDER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

function cells(row) {
  const out = [];
  let from = 0, code = false;
  for (let i = 0; i <= row.length; i++) {
    if (row[i] === "\\") i++;
    else if (row[i] === "`") code = !code;
    else if (i === row.length || (row[i] === "|" && !code)) {
      out.push([from, i]);
      from = i + 1;
    }
  }
  if (out.length > 1 && !row.slice(...out[0]).trim()) out.shift();
  if (out.length > 1 && !row.slice(...out[out.length - 1]).trim()) out.pop();
  return out;
}
function rowText(raw) {
  const got = { vis: "", map: [], sty: [], spans: [] };
  cells(raw).forEach(([a, b], n) => {
    while (a < b && /\s/.test(raw[a])) a++;
    while (b > a && /\s/.test(raw[b - 1])) b--;
    if (n) {
      for (const c of " | ") {
        got.vis += c;
        got.map.push(a);
        got.sty.push(0);
      }
    }
    const cell = inline(raw.slice(a, b));
    got.vis += cell.vis;
    for (const i of cell.map) got.map.push(i + a);
    got.sty.push(...cell.sty);
  });
  return got;
}

function parse(text) {
  const lines = clean(text).split("\n");
  const blocks = [];
  let open = null; // the paragraph, item or quote that still takes lines
  let indents = []; // the open list levels
  const add = (b) => {
    blocks.push(b);
    return b;
  };
  const shut = () => (open = null);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) {
      shut();
      continue;
    }
    const indent = /^\s*/.exec(line)[0].replace(/\t/g, "    ").length;
    const depthAt = () => indents.filter((n) => n < indent).length;
    const fence = FENCE.exec(line);
    if (fence && !(fence[2][0] === "`" && fence[3].includes("`"))) {
      const body = [], from = i, shutBy = new RegExp("^\\s*\\" + fence[2][0] + "{" + fence[2].length + ",}\\s*$");
      while (++i < lines.length && !shutBy.test(lines[i])) body.push(lines[i]);
      const cut = (l) => l.replace(new RegExp("^\\s{0," + fence[1].length + "}"), "");
      const inner = body.map(cut).join("\n");
      add({ kind: "code", depth: depthAt(), raw: lines.slice(from, i + 1).map(cut).join("\n"), vis: inner, sty: null });
      shut();
      continue;
    }
    const head = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(line);
    if (head) {
      indents = [];
      add({ kind: "head", level: head[1].length, depth: 0, raw: line.trim(), text: head[2] });
      shut();
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      shut();
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && lines[i + 1].includes("-") && lines[i + 1].includes("|") && DIVIDER.test(lines[i + 1])) {
      const top = line.trim() + "\n" + lines[++i].trim();
      add({ kind: "top", depth: depthAt(), raw: line.trim(), table: top });
      while (i + 1 < lines.length && lines[i + 1].trim() && lines[i + 1].includes("|")) {
        add({ kind: "row", depth: depthAt(), raw: lines[++i].trim(), table: top });
      }
      shut();
      continue;
    }
    const quote = /^\s*(?:>\s?)+(.*)$/.exec(line);
    if (quote) {
      if (!quote[1].trim()) shut();
      else if (open && open.kind === "quote") open.raw += "\n" + quote[1].trim();
      else open = add({ kind: "quote", depth: 0, raw: quote[1].trim() });
      continue;
    }
    const item = ITEM.exec(line);
    if (item && (item[3] || !open)) {
      indents = indents.filter((n) => n < indent);
      const task = /^\[[ xX]\]\s+/.exec(item[3] || "");
      open = add({ kind: "item", depth: indents.length, marker: item[2] + (task ? " " + task[0].trim() : ""), raw: (item[3] || "").slice(task ? task[0].length : 0).trim() });
      indents.push(indent);
      continue;
    }
    if (open) {
      open.raw += "\n" + line.trim();
      continue;
    }
    if (!indent) indents = [];
    open = add({ kind: "text", depth: depthAt(), raw: line.trim() });
  }
  return blocks.filter((b) => b.kind === "code" ? b.vis.trim() : b.raw.trim());
}

function sentences(vis) {
  const cuts = [0];
  const re = /[.!?…]+["”’)\]]*\s+(?=["“‘«([]?[\p{Lu}\p{N}])/gu;
  let m;
  while ((m = re.exec(vis))) {
    const before = vis.slice(cuts[cuts.length - 1], m.index);
    const last = /[\p{L}\p{N}]*$/u.exec(before)[0];
    // "Dr. Example", "no. 4", "3. madde", "e.g. This" are not ends.
    if (m[0][0] === "." && /^(?:\p{L}|\p{Lu}\p{L}|\d{1,2}|[Bb]kz|[Öö]rn|[Vv]ol|[Aa]pprox|Prof|Mrs)$/u.test(last)) continue;
    if (before.trim().length < 12) continue;
    cuts.push(m.index + m[0].length);
  }
  return cuts.map((from, i) => [from, i + 1 < cuts.length ? cuts[i + 1] : vis.length]);
}

// The message as positions and passages.
// units: [{from, to, b, whole}]; a heading's tap takes its whole section.
function prepare(text) {
  const source = clean(text);
  const blocks = parse(source);
  const units = [];
  let at = 0;
  blocks.forEach((b, n) => {
    if (b.kind === "row" || b.kind === "top") Object.assign(b, rowText(b.raw));
    else if (b.kind !== "code") Object.assign(b, inline(b.kind === "head" ? b.text : b.raw));
    b.at = at;
    b.unit = units.length;
    const cut = b.vis.length > LONG && (b.kind === "text" || b.kind === "item" || b.kind === "quote") ? sentences(b.vis) : [[0, b.vis.length]];
    for (const [from, to] of cut) units.push({ from: at + from, to: at + to, b: n, whole: cut.length === 1 });
    b.units = cut.length;
    at += b.vis.length + 1;
  });
  return { source, blocks, units, end: at };
}

const blockAt = (doc, pos) => {
  let lo = 0, hi = doc.blocks.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (doc.blocks[mid].at <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo;
};
function unitAt(doc, pos) {
  const b = doc.blocks[blockAt(doc, pos)];
  if (!b) return -1;
  let u = b.unit;
  while (u + 1 < b.unit + b.units && doc.units[u + 1].from <= pos) u++;
  return u;
}
// What one tap at `u` takes: itself, or for a heading everything under it.
function reach(doc, u) {
  const n = doc.units[u].b;
  const head = doc.blocks[n];
  if (head.kind !== "head") return [u];
  let end = n + 1;
  while (end < doc.blocks.length && !(doc.blocks[end].kind === "head" && doc.blocks[end].level <= head.level)) end++;
  const last = end < doc.blocks.length ? doc.blocks[end].unit : doc.units.length;
  return Array.from({ length: last - u }, (_, i) => u + i);
}

// -------------------------------------------------------------- selection
// {units: Set of passage numbers, words: [from, to] or null}
const empty = () => ({ units: new Set(), words: null });
const isEmpty = (sel) => !sel.units.size && !sel.words;

function tap(doc, sel, pos) {
  const units = new Set(sel.units);
  const u = unitAt(doc, pos);
  if (u < 0) return sel;
  if (sel.words) {
    const inside = pos >= sel.words[0] && pos < sel.words[1];
    if (inside) return { units, words: null };
  }
  const all = reach(doc, u);
  const on = all.every((x) => units.has(x));
  for (const x of all) on ? units.delete(x) : units.add(x);
  // A passage taken whole swallows the words picked inside it.
  const words = sel.words && all.some((x) => doc.units[x].from < sel.words[1] && doc.units[x].to > sel.words[0]) ? null : sel.words;
  return { units, words };
}

function wordAt(doc, pos) {
  const b = doc.blocks[blockAt(doc, pos)];
  if (!b || !b.vis.length) return [pos, pos];
  const o = Math.max(0, Math.min(b.vis.length - 1, pos - b.at));
  const re = /[\p{L}\p{N}_]+(?:['’.,:/@\\-][\p{L}\p{N}_]+)*|[^\s\p{L}\p{N}_]+/gu;
  const from = Math.max(0, b.vis.lastIndexOf(" ", o - 1), b.vis.lastIndexOf("\n", o - 1));
  re.lastIndex = from;
  let m, best = null;
  while ((m = re.exec(b.vis))) {
    if (m.index > o && best) break;
    best = [b.at + m.index, b.at + m.index + m[0].length];
    if (o < m.index + m[0].length) break;
  }
  if (!best) return [b.at + o, b.at + o + 1];
  // On a full stop or an opening quote, the word it hangs on comes with it.
  const letter = (i) => i >= 0 && i < b.vis.length && /[\p{L}\p{N}_]/u.test(b.vis[i]);
  const [lo, hi] = [best[0] - b.at, best[1] - b.at];
  if (!letter(lo) && letter(lo - 1)) return [wordAt(doc, best[0] - 1)[0], best[1]];
  if (!letter(lo) && letter(hi)) return [best[0], wordAt(doc, best[1])[1]];
  return best;
}
// Whole words from the one at `a` to the one at `b`, in either direction.
function drag(doc, sel, a, b) {
  const x = wordAt(doc, a), y = wordAt(doc, b);
  const words = [Math.min(x[0], y[0]), Math.max(x[1], y[1])];
  const units = new Set([...sel.units].filter((u) => doc.units[u].to <= words[0] || doc.units[u].from >= words[1]));
  return { units, words };
}

// Highlighted stretches, in order, not touching.
function ranges(doc, sel) {
  const out = [];
  const all = [...sel.units].sort((a, b) => a - b).map((u) => [doc.units[u].from, doc.units[u].to]);
  if (sel.words) all.push(sel.words.slice());
  all.sort((a, b) => a[0] - b[0]);
  for (const r of all) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else out.push(r);
  }
  return out;
}

function unitText(doc, u) {
  const { from, to, b, whole } = doc.units[u];
  const block = doc.blocks[b];
  if (whole) return block.raw;
  // One sentence: its source, with the markers of every span it holds whole.
  let lo = from - block.at, hi = to - block.at;
  while (hi > lo && /\s/.test(block.vis[hi - 1])) hi--;
  let text = "", at = block.map[lo], end = block.map[hi - 1] + 1;
  const cut = [];
  for (const s of block.spans) {
    if (s.from >= lo && s.to <= hi) {
      at = Math.min(at, s.open[0]);
      end = Math.max(end, s.close[1]);
    } else if (s.from < hi && s.to > lo) cut.push(s.open, s.close);
  }
  for (let i = at; i < end; i++) if (!cut.some((c) => i >= c[0] && i < c[1])) text += block.raw[i];
  return text;
}

const marked = (block, text) => "  ".repeat(block.depth) + block.marker + " " + text;
const near = (a, b) => (a.kind === "item" && b.kind === "item") || (a.table && a.table === b.table);

// The selection as separate passages, neighbours joined, top to bottom.
function passages(doc, sel) {
  const groups = [];
  let last = -2;
  for (const u of [...sel.units].sort((a, b) => a - b)) {
    if (u !== last + 1) groups.push({ at: doc.units[u].from, units: [] });
    groups[groups.length - 1].units.push(u);
    last = u;
  }
  const out = groups.map((g) => {
    const items = new Set(g.units.map((u) => doc.units[u].b)).size > 1;
    let text = "", prev = null, table = "";
    for (const u of g.units) {
      const block = doc.blocks[doc.units[u].b];
      let piece = unitText(doc, u);
      if (block.kind === "item" && items && u === block.unit) piece = marked(block, piece);
      if (block.table && block.table !== table) piece = block.kind === "top" ? block.table : block.table + "\n" + piece;
      table = block.table || "";
      text += (!prev ? "" : prev === block ? " " : near(prev, block) ? "\n" : "\n\n") + piece;
      prev = block;
    }
    return { at: g.at, text };
  });
  if (sel.words) out.push({ at: sel.words[0], text: shown(doc, sel.words) });
  return out.sort((a, b) => a.at - b.at).map((g) => g.text).filter((t) => t.trim());
}
// What the screen shows between two positions.
function shown(doc, [from, to]) {
  let text = "", prev = null;
  for (let n = blockAt(doc, from); n < doc.blocks.length && doc.blocks[n].at < to; n++) {
    const b = doc.blocks[n];
    const piece = b.vis.slice(Math.max(0, from - b.at), to - b.at);
    if (!piece) continue;
    text += (!prev ? "" : near(prev, b) ? "\n" : "\n\n") + piece;
    prev = b;
  }
  return text;
}
const wordCount = (texts) => texts.reduce((n, t) => n + (t.match(/[\p{L}\p{N}][^\s|]*/gu) || []).length, 0);

// ----------------------------------------------------------------- layout
const STYLE = {
  text: { size: 16, lh: 24, gap: 14 },
  item: { size: 16, lh: 24, gap: 8 },
  quote: { size: 16, lh: 24, gap: 14 },
  head: { size: 17, lh: 24, gap: 22 },
  code: { size: 13, lh: 20, gap: 0 },
  top: { size: 14, lh: 22, gap: 14 },
  row: { size: 14, lh: 22, gap: 6 },
};
const INDENT = 22;
const CODE_PAD = 10;
const TOP = 12; // air above the first line

function advance(block, i) {
  const { size } = STYLE[block.kind];
  if (block.kind === "code") return size * MONO;
  const s = block.sty[i];
  if (s & CODE) return (size - 1.5) * MONO;
  const c = block.vis[i];
  const code = c.charCodeAt(0);
  if ((code >= 0xdc00 && code <= 0xdfff) || (code >= 0x300 && code <= 0x36f) || code === 0x200d || code === 0xfe0f) return 0;
  const w = (block.kind === "head" || block.kind === "top" || s & BOLD_ON ? W600 : W400)[c];
  // Inter's optical size sets small text a little wider, large text tighter.
  return size * (1 + (16 - size) * 0.005) * (w === undefined ? (code >= 0x2e80 ? 1.2 : 0.6) : w);
}
function widthOf(block, from, to) {
  let w = 0;
  for (let i = from; i < to; i++) w += advance(block, i);
  return w;
}

// Lines of the message at `width`: {b, from, to, x, top, gap, h}; `h` holds the
// gap above the line. Offsets are within the block.
function layout(doc, width) {
  const lines = [];
  let top = 0;
  doc.blocks.forEach((block, n) => {
    const style = STYLE[block.kind];
    const inset = block.kind === "code" ? CODE_PAD : 0;
    const x = inset + (block.kind === "item" ? INDENT * (block.depth + 1) : block.kind === "quote" ? 14 : INDENT * block.depth);
    const room = width - x - inset;
    const push = (from, to) => {
      const first = from === 0;
      const gap = !first ? 0 : !n ? TOP : block.kind === "code" ? 14 : style.gap;
      const edge = block.kind === "code" ? (first ? CODE_PAD : 0) + (to >= block.vis.length ? CODE_PAD : 0) : 0;
      const h = gap + edge + style.lh;
      lines.push({ b: n, from, to, x, top, gap: gap + (block.kind === "code" && first ? CODE_PAD : 0), space: gap, h });
      top += h;
    };
    let from = 0, w = 0, rest = -1;
    for (let i = 0; i < block.vis.length; i++) {
      const c = block.vis[i];
      if (c === "\n") {
        push(from, i);
        from = i + 1;
        w = 0;
        rest = -1;
        continue;
      }
      const a = advance(block, i);
      if (c === " ") rest = i;
      else if (w + a > room && i > from) {
        const at = rest > from ? rest + 1 : i;
        push(from, at);
        w = widthOf(block, at, i);
        from = at;
        rest = -1;
      }
      w += a;
    }
    push(from, block.vis.length);
  });
  return { lines, height: top, width };
}
function lineAt(lay, y) {
  let lo = 0, hi = lay.lines.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lay.lines[mid].top <= y) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}
// The position under a point, clamped to the nearest text.
function hit(doc, lay, x, y) {
  const line = lay.lines[lineAt(lay, y)];
  if (!line) return 0;
  const block = doc.blocks[line.b];
  let i = line.from, at = line.x;
  while (i < line.to - 1) {
    const a = advance(block, i);
    if (at + a > x) break;
    at += a;
    i++;
  }
  return block.at + i;
}
// Where a position is drawn; `end` keeps the end of a line on that line.
function point(doc, lay, pos, end) {
  const n = blockAt(doc, end ? pos - 1 : pos);
  const block = doc.blocks[n];
  const o = pos - block.at;
  const i = lay.lines.findIndex((l) => l.b === n && (end ? o > l.from && o <= l.to : o >= l.from && o < Math.max(l.to, l.from + 1)));
  if (i < 0) return null;
  const line = lay.lines[i];
  return { line: i, x: line.x + widthOf(block, line.from, o), y: line.top + line.gap, h: STYLE[block.kind].lh };
}

module.exports = { clean, inline, prepare, empty, isEmpty, unitAt, tap, drag, wordAt, ranges, passages, shown, wordCount, layout, lineAt, hit, point, widthOf, STYLE, INDENT, CODE_PAD, BOLD_ON, ITALIC, CODE, LINK, STRIKE };
