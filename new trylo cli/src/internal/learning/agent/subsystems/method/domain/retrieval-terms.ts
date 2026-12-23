export function cueTerms(cue: string): ReadonlySet<string> {
  return termsOf(cue.slice(0, 8000).replace(/\b[\w-]+\.([a-z][a-z0-9]*)\b/gi, " $1 "));
}

export function termsOf(text: string): ReadonlySet<string> {
  const result = new Set<string>();

  const normalized = text.slice(0, 8000).replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  for (const word of normalized.match(/[a-z0-9]+|\p{Script=Han}+/gu) ?? []) {
    if (/\p{Script=Han}/u.test(word)) {
      if (word.length === 1) result.add(word);
      for (let index = 0; index + 1 < word.length; index += 1) result.add(word.slice(index, index + 2));
    } else if (word.length > 1) result.add(word);
  }

  return result;
}
