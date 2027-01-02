'use strict';

// What `contexa poc report` hands over, made of decisions whose circumstances were read (situation.js). Nothing in it is about one
// person: a circumstance, or two of them together, is counted only where at least LEAST people of the application share it, and the
// counts are rounded. `faults` is the last look before a file is written: whatever is not a fixed word or a plain number is a fault.

const { FACTS, PROMPTS, VALUES, factsOf } = require('./situation');

const FORMAT = 'contexa-poc-report/2';
// A combination that fewer people share could point at one of them.
const LEAST = 3;
// A wrong decision of which fewer circumstances are left says too little to be of use.
const LEAST_FACTS = 5;
const STEP = 5;
const ANSWERS = ['ALLOW', 'CHALLENGE', 'BLOCK', 'ESCALATE'];
const STOPPED = ['CHALLENGE', 'BLOCK', 'ESCALATE'];
const SHOULD = ['allowed', 'stopped', 'not said'];
const BANDS = [[200, '200 or more'], [50, '50-199'], [20, '20-49'], [10, '10-19'], [LEAST, '3-9']];
// What is tried with the test account, by a short name.
const EXERCISES = {
  device: 'account on another device', work: 'not their work', approval: 'without approval', amount: 'far more than usual',
  agent: 'agent beyond its task', again: 'again after a refusal',
};
const EXERCISE_NAMES = Object.values(EXERCISES);

// The circumstances a wrong decision is told by first. A rare one later in the order is left out before these are.
const TOLD_FIRST = ['subject', 'action', 'class', 'rule', 'approval', 'ticket', 'assignment', 'refused in session', 'zone', 'device',
  'differs', 'size', 'delegation limit', 'delegation action', 'delegation resource', 'delegation time', 'baseline'];

const rounded = count => Math.max(STEP, Math.round(count / STEP) * STEP);
const bandOf = people => BANDS.find(([from]) => people >= from)[1];

// The engine seals the ordinary allowed decisions by a share of the request ids (String.hashCode of Java, modulo 100), and every
// decision with something to look at besides. The share alone is an even sample of all requests, so the table is made of it.
function inShare(requestId, percent) {
  if (percent >= 100) return true;
  if (!requestId) return false;
  let hash = 0;
  for (let i = 0; i < requestId.length; i++) hash = (Math.imul(hash, 31) + requestId.charCodeAt(i)) | 0;
  return ((hash % 100) + 100) % 100 < percent;
}

const add = (table, key, who) => {
  const cell = table.get(key) || { count: 0, people: new Set() };
  cell.count++;
  cell.people.add(who);
  table.set(key, cell);
};

const shared = table => [...table].filter(([, cell]) => cell.people.size >= LEAST)
  .map(([key, cell]) => [...key.split('\n'), rounded(cell.count), bandOf(cell.people.size)])
  .sort((left, right) => (left.join('\n') < right.join('\n') ? -1 : 1));

// `decisions`: [{ who, requestId, situation }]. A circumstance every one of them has is told once (`always`) and not paired.
function tableOf(decisions, percent) {
  const drawn = decisions.filter(decision => inShare(decision.requestId, percent)).map(({ who, situation }) => ({ who, facts: factsOf(situation) }));
  const single = new Map();
  for (const { who, facts } of drawn) for (const fact of facts) add(single, fact, who);
  const always = [...single].filter(([, cell]) => cell.count === drawn.length && cell.people.size >= LEAST).map(([fact]) => fact).sort();
  const varying = new Set([...single].filter(([, cell]) => cell.count < drawn.length && cell.people.size >= LEAST).map(([fact]) => fact));
  const double = new Map();
  for (const { who, facts } of drawn) {
    const kept = facts.filter(fact => varying.has(fact));
    kept.forEach((left, index) => kept.slice(index + 1).forEach(right => add(double, `${left}\n${right}`, who)));
  }
  return {
    decisions: drawn.length, people: new Set(drawn.map(item => item.who)).size, always,
    one: shared(new Map([...single].filter(([fact]) => varying.has(fact)))), two: shared(double),
  };
}

// The circumstances of one decision that at least LEAST people have all together, or null when too few are left to say anything.
function commonFacts(situation, decisions) {
  const order = fact => {
    const at = TOLD_FIRST.indexOf(fact.slice(0, fact.indexOf('=')));
    return at < 0 ? TOLD_FIRST.length : at;
  };
  let having = decisions.map(({ who, situation: other }) => ({ who, facts: new Set(factsOf(other)) }));
  const kept = [];
  for (const fact of factsOf(situation).sort((left, right) => order(left) - order(right) || (left < right ? -1 : 1))) {
    const still = having.filter(item => item.facts.has(fact));
    if (new Set(still.map(item => item.who)).size < LEAST) continue;
    having = still;
    kept.push(fact);
  }
  return kept.length >= LEAST_FACTS ? kept.sort() : null;
}

// What the person who judged a decision wrong holds to be right. Wrong facts alone do not say it.
function shouldHaveBeen(answer, reason) {
  if (STOPPED.includes(answer) && reason === 'OVERREACTION') return 'allowed';
  if (answer === 'ALLOW' && reason === 'MISSED_SIGNAL') return 'stopped';
  return 'not said';
}

// `reviews`: [{ right, answer }], the last judgment of each decision. The decisions a person is asked to judge are drawn by the
// engine, more of the stopped ones than of the allowed ones, so the two are told apart and never added up.
function reviewedOf(reviews) {
  const count = (answers, right) => reviews.filter(review => answers.includes(review.answer) && review.right === right).length;
  return { stopped: { right: count(STOPPED, true), wrong: count(STOPPED, false) }, allowed: { right: count(['ALLOW'], true), wrong: count(['ALLOW'], false) } };
}

// `exercises`: [{ kind, answer }]. What another company's model answered is not handed over: only how often each was done (`ours`:
// every answer is the Contexa model's).
function exercisesOf(exercises, ours) {
  return Object.fromEntries(EXERCISE_NAMES.filter(kind => exercises.some(item => item.kind === kind)).map(kind => {
    const done = exercises.filter(item => item.kind === kind);
    return [kind, ours ? Object.fromEntries(ANSWERS.map(answer => [answer, done.filter(item => item.answer === answer).length])) : { done: done.length }];
  }));
}

// --- the last look ------------------------------------------------------------------------------

const whole = value => Number.isInteger(value) && value >= 0;
const KEYS = ['format', 'engine', 'prompt', 'model', 'edition', 'mode', 'round', 'days', 'decisions', 'people', 'share', 'table', 'wrong', 'reviewed', 'exercises'];
// The first form did not say which edition of the model decided, in which mode, and the how-manieth file of a project it is.
const FORMER = 'contexa-poc-report/1';
const FORMER_KEYS = KEYS.filter(key => !['edition', 'mode', 'round'].includes(key));
const TABLE_KEYS = ['decisions', 'always', 'one', 'two'];
const WRONG_KEYS = ['answer', 'should', 'situation'];
// Whose model decided: the Contexa model, another one, or both.
const MODELS = ['contexa', 'other', 'both'];
// Which edition of the Contexa model: one Contexa released, one the customer put in themselves, several in turn, or one that runs on
// another computer. Null when no Contexa model decided.
const EDITION = /^(?:community|enterprise) \d{1,3}\.\d{1,3}\.\d{1,3}$/;
const OTHER_EDITIONS = ['own', 'more than one', 'not known'];
// Whether the decisions were only recorded, or applied as well.
const MODES = ['shadow', 'enforce', 'both', 'not known'];
const modeOf = ({ shadow = 0, enforce = 0 }) => (shadow && enforce ? 'both' : shadow ? 'shadow' : enforce ? 'enforce' : 'not known');
const keysAre = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const BAND_NAMES = BANDS.map(([, name]) => name);
const cell = (row, facts) => Array.isArray(row) && row.length === facts + 2 && row.slice(0, facts).every(fact => FACTS.has(fact))
  && whole(row[facts]) && row[facts] >= STEP && row[facts] % STEP === 0 && BAND_NAMES.includes(row[facts + 1]);

// The places of a report that do not have the one form it is allowed to have. None, or the report is not written and not taken.
function faults(report) {
  const found = [];
  const must = (good, place) => { if (!good) found.push(place); };
  const former = report !== null && typeof report === 'object' && report.format === FORMER;
  if (!keysAre(report, former ? FORMER_KEYS : KEYS)) return ['report'];
  const { table, wrong, reviewed, exercises } = report;
  must(former || report.format === FORMAT, 'format');
  if (!former) {
    must(report.model === 'other' ? report.edition === null
      : typeof report.edition === 'string' && (EDITION.test(report.edition) || OTHER_EDITIONS.includes(report.edition)), 'edition');
    must(MODES.includes(report.mode), 'mode');
    must(whole(report.round) && report.round >= 1 && report.round <= 999, 'round');
  }
  must(report.engine === null || (typeof report.engine === 'string' && /^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(report.engine)), 'engine');
  must(PROMPTS.includes(report.prompt), 'prompt');
  must(MODELS.includes(report.model), 'model');
  must(whole(report.days), 'days');
  must(whole(report.decisions), 'decisions');
  must(BAND_NAMES.includes(report.people), 'people');
  must(whole(report.share) && report.share >= 1 && report.share <= 100, 'share');
  if (keysAre(table, TABLE_KEYS)) {
    must(whole(table.decisions), 'table.decisions');
    must(Array.isArray(table.always) && table.always.every(fact => FACTS.has(fact)), 'table.always');
    must(Array.isArray(table.one) && table.one.every(row => cell(row, 1)), 'table.one');
    must(Array.isArray(table.two) && table.two.every(row => cell(row, 2)), 'table.two');
  } else found.push('table');
  must(Array.isArray(wrong) && wrong.every(item => keysAre(item, WRONG_KEYS)
    && ((item.answer === null && report.model !== 'contexa') || (ANSWERS.includes(item.answer) && report.model !== 'other')) && SHOULD.includes(item.should)
    && Array.isArray(item.situation) && item.situation.length >= LEAST_FACTS && item.situation.every(fact => FACTS.has(fact))), 'wrong');
  must(keysAre(reviewed, ['stopped', 'allowed']) && Object.values(reviewed).every(part => keysAre(part, ['right', 'wrong']) && Object.values(part).every(whole)), 'reviewed');
  must(exercises !== null && typeof exercises === 'object' && !Array.isArray(exercises) && Object.entries(exercises).every(([kind, done]) =>
    EXERCISE_NAMES.includes(kind) && keysAre(done, report.model === 'contexa' ? ANSWERS : ['done']) && Object.values(done).every(whole)), 'exercises');
  return found;
}

const wordsIn = text => text.match(/[\p{L}\p{N}_.-]+/gu) || [];
const FIXED = new Set([...Object.keys(VALUES), ...Object.values(VALUES).flat(), ...ANSWERS, ...SHOULD, ...EXERCISE_NAMES, ...BAND_NAMES, ...PROMPTS, ...MODELS, ...OTHER_EDITIONS, ...MODES, FORMAT,
  ...KEYS, ...TABLE_KEYS, ...WRONG_KEYS, 'stopped', 'allowed', 'right', 'wrong', 'done'].flatMap(wordsIn));

// Which of the customer's own words (`words`: all there are in the texts of the decisions, and the names beside them) stand in the
// report. `faults` leaves no room for one; this looks for them anyway.
function ownWordsIn(report, words) {
  const found = new Set();
  const look = text => wordsIn(text).filter(word => !FIXED.has(word) && words.has(word)).forEach(word => found.add(word));
  const walk = value => {
    if (typeof value === 'string') look(value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value !== null && typeof value === 'object') for (const [key, inner] of Object.entries(value)) { look(key); walk(inner); }
  };
  walk({ ...report, engine: null, edition: null });
  return [...found];
}

module.exports = {
  ANSWERS, EXERCISES, FORMAT, FORMER, LEAST, STOPPED, bandOf, commonFacts, exercisesOf, faults, inShare, modeOf, ownWordsIn, reviewedOf, shouldHaveBeen, tableOf, wordsIn,
};
