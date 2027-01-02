'use strict';

// Puts together what `contexa poc report` hands over (the report) and the page a customer keeps for themselves. The page has the exact
// counts of this application and is not sent anywhere.

const { t } = require('../i18n');
const { PROMPTS } = require('./situation');
const { ANSWERS, EXERCISES, FORMAT, LEAST, bandOf, commonFacts, exercisesOf, modeOf, reviewedOf, shouldHaveBeen, tableOf } = require('./tally');

const isOurs = model => /^contexa-/.test(model || '');

// The sealed decisions of the version of the prompt most of them ran with. Lines of a version not known here are not read.
function ofOneVersion(decisions) {
  const counts = PROMPTS.map(prompt => [prompt, decisions.filter(decision => decision.prompt === prompt)]);
  const [prompt, kept] = counts.sort(([, left], [, right]) => right.length - left.length)[0];
  return { prompt, kept };
}

function whoseModel(items) {
  const ours = items.filter(item => isOurs(item.model)).length;
  return ours === items.length ? 'contexa' : ours === 0 ? 'other' : 'both';
}

// The decisions a person called wrong, each with the circumstances it shares with at least LEAST people. `left`: how many share too few.
function wrongOnes(reviews, decisions) {
  const byId = new Map(decisions.map(decision => [decision.id, decision]));
  const called = reviews.filter(review => !review.right).map(review => ({ review, decision: byId.get(review.id) })).filter(item => item.decision);
  const told = called.map(({ review, decision }) => ({
    answer: decision.answer, ours: isOurs(decision.model), should: shouldHaveBeen(decision.answer, review.reason), situation: commonFacts(decision.situation, decisions),
  }));
  return { lines: told.filter(item => item.situation), left: told.filter(item => !item.situation).length };
}

// `decisions`: the kept ones of one version. Those from before the trial, kept because a person judged them, are no even sample and are
// left out of the table. `found`: the counts of the period (records.progress). Null when fewer than LEAST people are in it.
function reportOf({ engine, prompt, edition, found, round, share, decisions, reviews, exercises, wrong }) {
  const { people, ...table } = tableOf(decisions.filter(decision => decision.inTrial), share);
  if (people < LEAST) return null;
  const model = whoseModel([...decisions, ...exercises]);
  return {
    format: FORMAT, engine, prompt, model, edition: model === 'other' ? null : edition, mode: modeOf(found), round,
    days: found.days, decisions: found.decisions, people: bandOf(people), share, table,
    wrong: wrong.map(({ answer, ours, should, situation }) => ({ answer: ours ? answer : null, should, situation })),
    reviewed: reviewedOf(reviews), exercises: exercisesOf(exercises, model === 'contexa'),
  };
}

// The report as a text a person can read through: one line for each entry of a list.
function render(report) {
  const line = value => JSON.stringify(value);
  const list = (values, indent) => (values.length ? `[\n${values.map(value => `${indent}  ${line(value)}`).join(',\n')}\n${indent}]` : '[]');
  const part = (key, value) => {
    if (Array.isArray(value)) return list(value, '  ');
    if (key !== 'table') return line(value);
    return `{\n${Object.entries(value).map(([name, inner]) => `    ${line(name)}: ${Array.isArray(inner) ? list(inner, '    ') : line(inner)}`).join(',\n')}\n  }`;
  };
  return `{\n${Object.entries(report).map(([key, value]) => `  ${line(key)}: ${part(key, value)}`).join(',\n')}\n}\n`;
}

// --- the page of the customer -------------------------------------------------------------------

const escaped = text => String(text).replace(/[&<>"]/g, letter => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[letter]);
const row = (cells, tag = 'td') => `<tr>${cells.map((cell, index) => `<${index === 0 && tag === 'td' ? 'th scope="row"' : tag}${index ? ' class="n"' : ''}>${escaped(cell)}</${index === 0 && tag === 'td' ? 'th' : tag}>`).join('')}</tr>`;
const tableHtml = (head, rows) => `<table><thead>${row(head, 'th')}</thead><tbody>${rows.map(cells => row(cells)).join('')}</tbody></table>`;

const STYLE = `
:root { color-scheme: light dark; --text: #16202c; --soft: #55606e; --line: #c9d1da; --page: #ffffff; }
@media (prefers-color-scheme: dark) { :root { --text: #e8edf3; --soft: #a7b2bf; --line: #3a4552; --page: #12181f; } }
body { margin: 0 auto; max-width: 760px; padding: 48px 20px 80px; background: var(--page); color: var(--text);
  font: 17px/1.65 system-ui, "Malgun Gothic", sans-serif; word-break: keep-all; }
h1 { font-size: 28px; line-height: 1.3; margin: 0 0 8px; } h2 { font-size: 20px; margin: 44px 0 8px; } p { margin: 0 0 14px; } .soft { color: var(--soft); }
table { border-collapse: collapse; width: 100%; margin: 14px 0 10px; } th, td { border-bottom: 1px solid var(--line); padding: 10px 8px; text-align: left; font-weight: 400; }
thead th { border-bottom-width: 2px; color: var(--soft); } .n { text-align: right; font-variant-numeric: tabular-nums; }`;

// `answers`: how many decisions of these weeks ended in each answer. `mode`: whether they were applied (tally.modeOf).
function page({ lang, project, days, mode, answers, reviews, exercises }) {
  const names = ANSWERS.filter(answer => answers[answer] || exercises.some(item => item.answer === answer));
  const reviewed = reviewedOf(reviews);
  const kinds = Object.entries(EXERCISES).filter(([, kind]) => exercises.some(item => item.kind === kind));
  const total = Object.values(answers).reduce((sum, count) => sum + count, 0);
  return `<!DOCTYPE html>
<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escaped(t('poc.page.title'))}</title><style>${STYLE}
</style></head><body>
<h1>${escaped(t('poc.page.title'))}</h1>
<p class="soft">${escaped(t(mode === 'shadow' ? 'poc.page.about' : 'poc.page.about.enforce', project, days, total))}</p>
<h2>${escaped(t('poc.page.answers'))}</h2>
${tableHtml([t('poc.page.answer'), t('poc.page.count')], names.map(answer => [t(`poc.answer.${answer}`), answers[answer] || 0]))}
<p class="soft">${escaped(t('poc.page.answersNote'))}</p>
<h2>${escaped(t('poc.page.reviewed'))}</h2>
${tableHtml(['', t('poc.page.right'), t('poc.page.wrong')], [
    [t('poc.page.stopped'), reviewed.stopped.right, reviewed.stopped.wrong], [t('poc.page.allowed'), reviewed.allowed.right, reviewed.allowed.wrong]])}
<p class="soft">${escaped(t('poc.page.reviewedNote'))}</p>
<h2>${escaped(t('poc.page.exercises'))}</h2>
${tableHtml(['', ...names.map(answer => t(`poc.answer.${answer}`))], kinds.map(([id, kind]) => [t(`poc.kind.${id}`),
    ...names.map(answer => exercises.filter(item => item.kind === kind && item.answer === answer).length)]))}
<p class="soft">${escaped(t('poc.page.exercisesNote'))}</p>
<p class="soft">${escaped(t('poc.page.private'))}</p>
</body></html>
`;
}

module.exports = { isOurs, ofOneVersion, page, render, reportOf, wrongOnes };
