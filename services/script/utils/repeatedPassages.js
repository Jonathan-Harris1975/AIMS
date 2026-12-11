// Deliberately detect substantial copied wording rather than repeated names,
// short running gags or the same story discussed from a genuinely new angle.
export const REPEATED_PASSAGE_WORDS = 20;

function spokenTokens(text) {
  return String(text || "").normalize("NFKC").toLowerCase().replace(/[’‘]/g, "'")
    .match(/[\p{L}\p{N}_]+(?:'[\p{L}\p{N}_]+)*/gu) || [];
}

export function findRepeatedPodcastPassage(text, prior = "") {
  const preceding = spokenTokens(prior);
  const words = [...preceding, ...spokenTokens(text)];
  const firstByWindow = new Map();
  const threshold = REPEATED_PASSAGE_WORDS;
  let longest = null;

  for (let i = 0; i <= words.length - threshold; i++) {
    const key = words.slice(i, i + threshold).join(" ");
    const first = firstByWindow.get(key);
    if (first === undefined) {
      firstByWindow.set(key, i);
      continue;
    }
    if (i < preceding.length || i - first < threshold) continue;
    let length = threshold;
    while (i + length < words.length && first + length < i && words[first + length] === words[i + length]) length++;
    if (!longest || length > longest.wordCount) {
      longest = { wordCount: length, originalWord: first + 1, repeatedWord: i + 1 };
    }
  }
  return longest;
}
