// Email and web addresses in a dictation: a spoken email becomes a real one, and
// cleanup may not lose or change a full address.

import { levenshteinDistance } from "../config/agentDetection";

const DOMAIN_ENDINGS =
  "com|net|org|edu|gov|info|io|dev|ai|app|co|eu|uk|ie|de|ch|nl|fr|es|pt|pl|se|dk|fi|br|ca|au|nz|ru|tech|xyz";
// Also English words, so "Fix it.it fails" is not a web address.
const WORD_ENDINGS = "at|be|it|me|no|us";
const FILE_ENDINGS =
  "html?|[cm]?jsx?|[cm]?tsx?|jsonl?|md|s?css|vue|py|rb|rs|go|php|java|cpp|cs|sh|bat|ps1|sql|txt|log|pdf|docx?|xlsx?|pptx?|csv|png|jpe?g|gif|webp|svg|ico|mp[34]|mov|wav|zip|gz|exe|dll|dmg|msi|ya?ml|toml|ini|env|xml";

// "anna dot b dot miller at example dot com". The words before it may not be part of
// a longer spelling ("dash b dot miller"), and nothing may continue the address.
const SPOKEN_EMAIL = new RegExp(
  String.raw`(?<![\w.@/-])(?<!\b(?:dot|dash|hyphen|minus|underscore|plus|point) )` +
    String.raw`([a-z][a-z0-9-]*(?:(?:[._]| dot | underscore )[a-z0-9-]+)*)(?: at |@)` +
    String.raw`((?:[a-z0-9][a-z0-9-]*(?:\.| dot ))+(?:${DOMAIN_ENDINGS}|${WORD_ENDINGS}))` +
    String.raw`(?![\w@/-]|\.\w| dot \w| slash )`,
  "gi"
);

// Not the name of an email: a version, a file or a website.
const NOT_A_NAME = new RegExp(
  String.raw`^v\d|\d\.\d|\.(?:${FILE_ENDINGS}|${DOMAIN_ENDINGS}|${WORD_ENDINGS})$`
);
// "Put the dot there", "two dot five": not the start of a name. "a" and "no" can be one.
const NOT_A_START =
  /^(?:the|this|that|each|every|zero|one|two|three|four|five|six|seven|eight|nine|ten) /i;

/**
 * Writes a spoken email as a real address. One plain word before "at" is not enough
 * ("meet kate at example.com"): the name needs a dot, an underscore or a digit
 * after at least three letters. An email alone loses its final period.
 */
export function writeSpokenEmails(text: string): string {
  text = text.replace(SPOKEN_EMAIL, (match: string, name: string, domain: string) => {
    const written = name
      .toLowerCase()
      .replace(/ dot /g, ".")
      .replace(/ underscore /g, "_");
    const isName = /[._]|^[a-z]{3,}\d/.test(written);
    if (
      !match.includes(" ") ||
      !isName ||
      NOT_A_NAME.test(written) ||
      NOT_A_START.test(name) ||
      // "I was at work.Then at example.com": two sentences without a space.
      /\b[a-z]{2,}\.[A-Z]/.test(name)
    ) {
      return match;
    }
    return `${written}@${domain.toLowerCase().replace(/ dot /g, ".")}`;
  });
  return text.replace(/^(\S+@\S*\w)\.$/, "$1");
}

const WRITTEN_ADDRESS = new RegExp(
  String.raw`[\w.+-]+@[\w-]+(?:\.[\w-]+)+` +
    String.raw`|https?:\/\/[^\s<>"]+` +
    String.raw`|(?<![\w@.-])(?:www(?:\.[\w-]+)+|(?:[a-z0-9][\w-]*\.)+(?:${DOMAIN_ENDINGS})(?![\w-]|\.\w))` +
    String.raw`(?:\/[^\s<>"]*)?`,
  "gi"
);

// "docs dot example.com" and "docs.example.com" are the same letters.
const lettersOf = (text: string) =>
  text
    .toLowerCase()
    .replace(/\b(?:at|dot|dash|hyphen|minus|plus|underscore|(?:forward )?slash|um|uh|er)\b/g, "")
    .replace(/[^\p{L}\p{N}]/gu, "");

// "gmail dot com" is gmail.com, but "the dot com boom" is not an address. "We use dot
// net" is not one either when cleanup wrote ".NET" or "dot-net".
const joinDots = (text: string, cleaned = "") =>
  text.replace(/(?<!\b(?:the|a|this|that))(?<=\w) dot (?=(\w+))/gi, (dot, next) =>
    new RegExp(String.raw`(?<!\w)(?:\.|dot-)${next}\b`, "i").test(cleaned) ? dot : "."
  );

const withoutScheme = (address: string) => address.replace(/^https?:\/\//i, "");

function keepsAddress(original: string, cleaned: string, address: string): boolean {
  const escaped = address.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const whole = new RegExp(String.raw`[\w.+@-]*${escaped}[\w/-]*(?:\.\w[\w/-]*)*`, "gi");
  const found: string[] = cleaned.match(whole) ?? [];
  const spoken = lettersOf(original);
  // A longer address is fine only when the speaker said the rest too. The sides of "@"
  // can stand apart: "anna.b@example.com, no, sorry, example.org".
  return found
    .map(withoutScheme)
    .some(
      (item) =>
        lettersOf(item).includes(lettersOf(address)) &&
        item.split("@").every((part) => spoken.includes(lettersOf(part)))
    );
}

const ADDRESS_PARTS = /[a-z\d]+/g;
const ENDING = new RegExp(`^(?:${DOMAIN_ENDINGS}|${WORD_ENDINGS})$`);
const partsOf = (address: string): string[] => address.match(ADDRESS_PARTS) ?? [];

// Cleanup may write a misheard part as the Dictionary has it: "ana.turn@" becomes
// "anna.thurn@". Each new part is a Dictionary word, or the whole address is an
// entry. At least half of the part stays, so "tom" never becomes "anna". Digits
// stay, and only an entry changes the ending.
function isDictionaryFix(
  original: string,
  cleaned: string,
  address: string,
  dictionary: string[]
): boolean {
  const words = dictionary.join(" ").toLowerCase().split(/\s+/);
  const lost = address.toLowerCase();
  const parts = partsOf(lost);
  return [...cleaned.toLowerCase().matchAll(WRITTEN_ADDRESS)].some(([match]) => {
    const found = withoutScheme(match).replace(/[^\w]+$/, "");
    return (
      !original.toLowerCase().includes(found) &&
      found.replace(ADDRESS_PARTS, "x") === lost.replace(ADDRESS_PARTS, "x") &&
      partsOf(found).every(
        (part, index) =>
          part === parts[index] ||
          ((words.includes(found) || (words.includes(part) && !ENDING.test(part))) &&
            part.replace(/\D/g, "") === parts[index].replace(/\D/g, "") &&
            levenshteinDistance(part, parts[index]) <= part.length / 2)
      )
    );
  });
}

// All that a speaker says between a wrong address and the right one.
const CORRECTION_WORDS =
  /^(?:no|nope|wait|sorry|oops|mean|meant|actually|scratch|rather|correction|make|hold)$/;
const FILLER_WORDS =
  /^(?:um|uh|oh|ah|er|well|not|i|i'm|my|or|on|that|that's|it|it's|is|should|be|to|the|right|one|use|send|say|email|address|please|let's)$/;

function isCorrection(between: string): boolean {
  const words =
    between
      .toLowerCase()
      .replace(/’/g, "'")
      .match(/[\p{L}\p{N}']+/gu) ?? [];
  return (
    words.some((word) => CORRECTION_WORDS.test(word)) &&
    words.every((word) => CORRECTION_WORDS.test(word) || FILLER_WORDS.test(word))
  );
}

/**
 * True when the clean text lost or changed a full address of the speech text.
 * A corrected address may go: only words such as "no, sorry, I mean" stand between
 * it and the next address. When that is not clear, every address must stay.
 * A misheard one may become the one in the Dictionary.
 */
export function losesAddress(
  original: string,
  cleaned: string,
  dictionary: string[] = []
): boolean {
  original = joinDots(original, cleaned);
  cleaned = joinDots(cleaned);
  const found = [...original.matchAll(WRITTEN_ADDRESS)];
  return found.some((match, index) => {
    const address = withoutScheme(match[0]).replace(/[^\w]+$/, "");
    if (
      !address ||
      keepsAddress(original, cleaned, address) ||
      isDictionaryFix(original, cleaned, address, dictionary)
    ) {
      return false;
    }
    const next = found[index + 1];
    return !next || !isCorrection(original.slice(match.index + match[0].length, next.index));
  });
}
