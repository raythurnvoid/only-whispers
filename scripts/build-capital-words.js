// Makes src/helpers/capitalWords.json: how open English text writes a word in the
// middle of a sentence. firstLetter.js needs it for words that can be a name or not.
//
// Usage: node scripts/build-capital-words.js <eng_sentences.tsv> <simplewiki.xml>
// Unpack both files first:
// - https://downloads.tatoeba.org/exports/per_language/eng/eng_sentences.tsv.bz2 (CC BY 2.0)
// - https://dumps.wikimedia.org/simplewiki/latest/simplewiki-latest-pages-articles.xml.bz2 (CC BY-SA 4.0)

const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { getSpellCheck } = require("../src/utils/correctionLearner");

const MIN_USES = 5;
// A dictation starts like a phrase after a comma or "and": "Mark will call", not
// "a mark". With this many uses in that place, most of them must have a capital, and
// enough of all uses, since lists of names have many commas ("Price", "User").
const MIN_START_USES = 20;
const MIN_SHARE = 0.2;
const MIN_SHARE_BEFORE_NAME = 0.5;
const PHRASE_START =
  /(?:, |(?:^| )(?:and|but|or|so|that|because|if|when|while|where|then|than|as) )$/;
const WORD = /(?<=[a-z0-9],? )([A-Za-z][a-z]*)(?=['’ ,.;:?!)]|$)(?:['’]s)?(?: ([A-Za-z]))?/g;

// word -> [small, capital, and both before a capital], then the same four at a phrase start.
const counts = new Map();

function count(text) {
  for (const { 1: word, 2: next, index } of text.matchAll(WORD)) {
    const small = word.toLowerCase();
    if (!counts.has(small)) counts.set(small, Array(8).fill(0));
    const use = (next && next !== next.toLowerCase() ? 2 : 0) + (word === small ? 0 : 1);
    counts.get(small)[use]++;
    if (PHRASE_START.test(text.slice(Math.max(0, index - 9), index))) counts.get(small)[4 + use]++;
  }
}

function wikiText(line) {
  if (line.length < 80 || !/^['A-Z]/.test(line)) return "";
  return line
    .replace(/&lt;ref.*?(?:\/ref&gt;|\/&gt;)/g, "")
    .replace(/\{\{[^{}]*\}\}/g, "")
    .replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, "$1")
    .replace(/\[\S+ ([^\]]*)\]/g, "$1")
    .replace(/'{2,}/g, "")
    .replace(/&quot;/g, '"')
    .replace(/&\w+;/g, " ");
}

async function read(file, textOf) {
  for await (const line of readline.createInterface({ input: fs.createReadStream(file) })) {
    count(textOf(line));
  }
}

async function main() {
  const [sentences, wiki] = process.argv.slice(2);
  await read(sentences, (line) => line.split("\t")[2] ?? "");
  await read(wiki, wikiText);

  const { spell } = getSpellCheck();
  const lists = { capital: [], beforeName: [], small: [] };
  for (const [word, uses] of counts) {
    if (word.length < 2) continue;
    const at = (from, minShare) => {
      const all = uses[from] + uses[from + 1];
      const start = uses[from + 4] + uses[from + 5];
      if (all < MIN_USES) return null;
      const share = uses[from + 1] / all;
      const isName =
        start >= MIN_START_USES ? uses[from + 5] / start > 0.5 && share > minShare : share > 0.5;
      return isName ? "capital" : "small";
    };
    const known = spell.correct(word);
    if (known && at(0, MIN_SHARE) === "capital") lists.capital.push(word);
    else if (known && at(2, MIN_SHARE_BEFORE_NAME) === "capital") lists.beforeName.push(word);
    if (!known && at(0, MIN_SHARE) === "small") lists.small.push(word);
  }
  const source = "Counts from Tatoeba (CC BY 2.0) and Simple English Wikipedia (CC BY-SA 4.0)";
  const file = { source };
  for (const [name, list] of Object.entries(lists)) file[name] = list.sort().join(" ");
  fs.writeFileSync(
    path.join(__dirname, "../src/helpers/capitalWords.json"),
    JSON.stringify(file, null, 2) + "\n"
  );
  console.log(
    Object.entries(lists)
      .map(([name, list]) => `${name}: ${list.length}`)
      .join(", ")
  );
}

main();
