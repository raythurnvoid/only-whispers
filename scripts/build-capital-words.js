// Makes src/helpers/capitalWords.json: how open English text writes a word in the
// middle of a sentence. firstLetter.js needs it for words that can be a name or not.
//
// Usage: node scripts/build-capital-words.js <eng_sentences.tsv> <simplewiki.xml> <softwareTerms.txt>
// The list is under CC BY-SA 4.0, since a part of it comes from Wikipedia. See
// src/helpers/capitalWords.LICENSE.txt.
//
// Unpack the files first:
// - https://downloads.tatoeba.org/exports/per_language/eng/eng_sentences.tsv.bz2 (CC BY 2.0 FR)
// - https://dumps.wikimedia.org/simplewiki/latest/simplewiki-latest-pages-articles.xml.bz2 (CC BY-SA 4.0)
// - dict/softwareTerms.txt.gz in the package @cspell/dict-software-terms (MIT)

const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { getSpellCheck } = require("../src/utils/correctionLearner");

const MIN_USES = 5;
// A dictation starts like a phrase after a comma or "and": "Mark will call", not
// "a mark". With this many uses in that place, these decide, and enough of all uses
// must have a capital, since lists of names have many commas ("Price", "User").
const MIN_START_USES = 20;
const MIN_START_SHARE = 0.6;
const MIN_SHARE = 0.2;
// With fewer uses in that place: "Committee" is often in a name, but "Jupiter" always is one.
const MIN_SHARE_ALONE = 0.8;
// "New York" and "White House", but not "My English" or "Open Slack".
const MIN_SHARE_BEFORE_NAME = 0.8;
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
  const [sentences, wiki, software] = process.argv.slice(2);
  await read(sentences, (line) => line.split("\t")[2] ?? "");
  await read(wiki, wikiText);

  const { spell } = getSpellCheck();
  const lists = { capital: [], beforeName: [], small: [] };
  for (const [word, [small, capital, smallBefore, capitalBefore, ...start]] of counts) {
    if (word.length < 2) continue;
    const share = capital / (small + capital);
    if (!spell.correct(word)) {
      if (small + capital >= MIN_USES && share <= 0.5) lists.small.push(word);
      continue;
    }
    const isName =
      start[0] + start[1] >= MIN_START_USES
        ? start[1] / (start[0] + start[1]) > MIN_START_SHARE && share > MIN_SHARE
        : small + capital >= MIN_USES && share > MIN_SHARE_ALONE;
    const all = small + capital + smallBefore + capitalBefore;
    if (isName) lists.capital.push(word);
    else if (
      smallBefore + capitalBefore >= MIN_USES &&
      capitalBefore / (smallBefore + capitalBefore) > MIN_SHARE_BEFORE_NAME &&
      (capital + capitalBefore) / all > MIN_SHARE
    )
      lists.beforeName.push(word);
  }
  // "Webhook" and "Frontend" are too new for the other two texts.
  for (const word of fs.readFileSync(software, "utf8").split("\n")) {
    const [small = 0, capital = 0] = counts.get(word) ?? [];
    if (/^[a-z]{2,}$/.test(word) && small >= capital && !spell.correct(word))
      lists.small.push(word);
  }
  const source =
    "Counts from Tatoeba (CC BY 2.0 FR) and Simple English Wikipedia (CC BY-SA 4.0), and software terms from cSpell (MIT), changed by Only Whispers. This file is under CC BY-SA 4.0. See capitalWords.LICENSE.txt";
  const file = { source };
  for (const [name, list] of Object.entries(lists))
    file[name] = [...new Set(list)].sort().join(" ");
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
