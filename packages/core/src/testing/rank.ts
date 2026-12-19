// How search ranks a name (DESIGN §12.4), written plainly: what the core's search is checked against.

/** Where words start in a name: after _ - space . /, at a capital after a small letter, and where letters and digits meet. */
function wordStarts(name: string): number[] {
  const out = [0];
  for (let i = 1; i < name.length; i++) {
    const a = name[i - 1]!;
    const b = name[i]!;
    if (/[_\-\s./]/.test(a) || (/[a-z]/.test(a) && /[A-Z]/.test(b)) || (/[A-Za-z]/.test(a) && /\d/.test(b)) || (/\d/.test(a) && /[A-Za-z]/.test(b))) out.push(i);
  }
  return out;
}

/** How well one word matches a name: 0 the whole name, 1 its start, 2 a word's start, 3 anywhere; null not at all. */
export function rank(name: string, word: string): number | null {
  const n = name.toLowerCase();
  const w = word.toLowerCase();
  if (!w) return 0;
  if (n === w) return 0;
  if (n.startsWith(w)) return 1;
  if (!n.includes(w)) return null;
  for (const i of wordStarts(name)) if (n.startsWith(w, i)) return 2;
  return 3;
}

/** A query's score for a name (lower is better): every word must match; the worst word counts. */
export function score(name: string, query: string): number | null {
  const words = query.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  let worst = 0;
  for (const w of words) {
    const r = rank(name, w);
    if (r === null) return null;
    worst = Math.max(worst, r);
  }
  return worst;
}
