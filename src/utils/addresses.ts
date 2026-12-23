// Email and web addresses in a dictation: a spoken email becomes a real one, and
// cleanup may not lose or change a full address.

const DOMAIN_ENDINGS =
  "com|net|org|edu|gov|info|io|dev|ai|app|co|eu|uk|ie|de|at|ch|nl|be|fr|es|pt|it|pl|se|no|dk|fi|br|ca|us|me";
const FILE_ENDINGS =
  "html?|jsx?|tsx?|mjs|json|md|css|py|rs|go|sh|sql|txt|pdf|docx?|xlsx?|csv|png|jpe?g|svg|zip|exe|ya?ml|xml";

// "anna dot b dot miller at example dot com". The words before it may not be part of
// a longer spelling ("dash b dot miller"), and nothing may continue the address.
const SPOKEN_EMAIL = new RegExp(
  String.raw`(?<![\w.@/-])(?<!\b(?:dot|dash|hyphen|minus|underscore|plus|point) )` +
    String.raw`([a-z][a-z0-9]*(?:(?:[._]| dot | underscore )[a-z0-9]+)*) at ` +
    String.raw`((?:[a-z0-9][a-z0-9-]*(?:\.| dot ))+(?:${DOMAIN_ENDINGS}))` +
    String.raw`(?![\w@/-]|\.\w| dot \w| slash )`,
  "gi"
);

// Not the name of an email: a version, a file, a website, or a plain word.
const NOT_A_NAME = new RegExp(String.raw`^v\d|\.(?:${FILE_ENDINGS}|${DOMAIN_ENDINGS})$`);
// "Put the dot there": the word is not the start of a name. "a" and "no" can be one.
const ARTICLE = /^(?:the|this|that|each|every|one) /i;

/**
 * Writes a spoken email as a real address. One plain word before "at" is not enough
 * ("meet kate at example.com"): the name needs a dot, an underscore or a digit.
 */
export function writeSpokenEmails(text: string): string {
  return text.replace(SPOKEN_EMAIL, (match: string, name: string, domain: string) => {
    const written = name
      .toLowerCase()
      .replace(/ dot /g, ".")
      .replace(/ underscore /g, "_");
    const isName = /[._]|^[a-z]{3,}\d/.test(written);
    if (!isName || NOT_A_NAME.test(written) || ARTICLE.test(name)) return match;
    return `${written}@${domain.toLowerCase().replace(/ dot /g, ".")}`;
  });
}

// A web address without "www" or "https" needs an ending that is not also a word
// ("Fix it.it fails").
const WRITTEN_ADDRESS = new RegExp(
  String.raw`[\w.+-]+@[\w-]+(?:\.[\w-]+)+` +
    String.raw`|https?:\/\/[^\s<>"]+` +
    String.raw`|(?<![\w@.-])(?:www(?:\.[\w-]+)+|(?:[a-z0-9][\w-]*\.)+(?:com|net|org|edu|gov|info|io|dev|ai|app|co|eu|uk|ie|de|ch|nl|fr|es|pt|pl|se|dk|fi|br|ca)(?![\w-]|\.\w))` +
    String.raw`(?:\/[^\s<>"]*)?`,
  "gi"
);
// What a speaker says between a wrong address and the right one.
const CORRECTION =
  /^[\s,.;:!?-]*(?:(?:um|uh|oh|er|well)[\s,.]+)*(?:no|wait|sorry|i mean|i meant|actually|scratch that|(?:or )?rather|correction)\b/i;

function hasAddress(text: string, address: string): boolean {
  const escaped = address.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const before = address.includes("@") ? String.raw`(?<![\w.+-])` : String.raw`(?<![\w.-])`;
  return new RegExp(String.raw`${before}${escaped}(?![\w-]|\.\w)`, "i").test(text);
}

/**
 * True when the clean text lost or changed a full address of the speech text.
 * A corrected address may go: another one follows at once, after words such as
 * "no" or "sorry". When that is not clear, every address must stay.
 */
export function losesAddress(original: string, cleaned: string): boolean {
  const found = [...original.matchAll(WRITTEN_ADDRESS)];
  return found.some((match, index) => {
    const address = match[0].replace(/^https?:\/\//i, "").replace(/[^\w]+$/, "");
    if (!address || hasAddress(cleaned, address)) return false;
    const next = found[index + 1];
    if (!next) return true;
    const between = original.slice(match.index + match[0].length, next.index);
    return !CORRECTION.test(between) || (between.match(/[\p{L}\p{N}']+/gu) ?? []).length > 6;
  });
}
