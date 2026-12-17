// Shared by both interpreters, so a question is never turned into a change whichever one reads it.

const QUESTION =
  /^(who|whos|what|whats|which|when|where|why|how|is|are|was|were|does|do|did|has|have|any|anyone|anybody|can|could|would|will|should)\b/;
/** "Can you fill…", "could we…", "please…", "have Hannah cover…": question-shaped, but a request. */
const POLITE_REQUEST =
  /^(please |ok |okay )?(can|could|would|will) (you|we|u)\b|^please\b|^have (?!(you|we|i|they|he|she|it|anyone|anybody|everyone|all|the|there)\b)/;
const NEGATED = /^(please )?(don'?t|do not|never|no need to|stop|hold off|never ?mind|cancel|forget it)\b/;

const plain = (text: string) =>
  text
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/^(hey|hi|so|and|um|ok|okay),?\s+/, '')
    .replace(/'s\b/, 's')
    .trim();

/** True for questions such as "Can Lily cover Saturday?" or "Who's working Friday?". */
export function isInquiry(text: string): boolean {
  const t = plain(text);
  return QUESTION.test(t) && !POLITE_REQUEST.test(t);
}

/** True for "Don't fill anything yet", "never mind" and the like. */
export function isNegated(text: string): boolean {
  return NEGATED.test(plain(text));
}
