/** Field identity is normalized for comparisons. Keep source spelling for
 * the evidence we show, since a value can be case-sensitive downstream. */
export type NamedFields = {
  readonly fields: ReadonlyMap<string, ReadonlySet<string>>;
  readonly labels: ReadonlyMap<string, string>;
  readonly previous: boolean;
};

const historical = /(?:上次|上一轮|此前|曾经|原先|旧版|\b(?:previously|previous|last time|formerly)\b)/iu;
const current = /(?:^|[.,;!?。])\s*(?:本次|这次|本轮|当前|现在|改为|\b(?:now|currently|this time|instead)\b)/iu;

export function namedFields(value: string): NamedFields & { readonly subject: string } {
  const fields = new Map<string, Set<string>>(), labels = new Map<string, string>();
  const past = new Map<string, Set<string>>(), pastLabels = new Map<string, string>();
  const source = value.normalize("NFKC");
  const phrases = [];
  const assignments = /(?<![\p{L}\p{N}_.-])["']?([\p{L}_][\p{L}\p{N}_.-]*)["']?(?:\s*=\s*|\s*:\s+|\s*:(?=["'])|\s+(?:为|是|is)\s+)(?:"([^"]+)"|'([^']+)'|([^\s,;。!?\]\[(){}]+))/giu;
  let offset = 0, previous = false;

  for (const match of source.matchAll(assignments)) {
    const prefix = source.slice(offset, match.index);
    phrases.push(prefix);
    offset = match.index + match[0].length;
    if (historical.test(prefix)) previous = true;
    else if (current.test(prefix)) previous = false;

    const selected = previous ? past : fields;
    const key = match[1]!.toLowerCase(), field = match[2] ?? match[3] ?? match[4]!.replace(/\.$/u, "");
    const values = selected.get(key) ?? new Set<string>();
    values.add(field.toLowerCase());
    selected.set(key, values);
    (previous ? pastLabels : labels).set(key, match[1] + "=" + field);
  }

  // A historical value is useful context for a later diagnostic, never a
  // default for a field omitted from the current requirements.
  phrases.push(source.slice(offset));
  const subject = phrases.join(" ").toLowerCase();
  if (!fields.size && past.size) return { fields: past, labels: pastLabels, previous: true, subject };
  return { fields, labels, previous: false, subject };
}
