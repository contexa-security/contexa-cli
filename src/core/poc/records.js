'use strict';

// Reads what the engine recorded about its decisions in the project's Contexa database. Only reads: the connection itself refuses to
// write. The database Contexa set up is asked with the psql of its own container, any other with the psql of the same image.

const { dockerTry } = require('../docker');
const local = require('../local-infra');
const { configValue, parseJdbcUrl } = require('../project-settings');
const { situationOf } = require('./situation');
const { wordsIn } = require('./tally');

const PAGE = 200;
const READ_ONLY = 'SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY';
// A model answered these, and no test run of Contexa's own made them.
const DECIDED = "o.success AND o.test_run_id IS NULL AND COALESCE(o.decision_source, '') <> 'MODEL_LESS'";
const JUDGED = "('EVALUATED_VALID', 'EVALUATED_INVALID')";

function recordsError(code, key, ...args) {
  return Object.assign(new Error(code), { code, messageKey: key, messageArgs: args });
}

const quoted = text => `'${String(text).replace(/'/g, "''")}'`;

const isThisComputer = host => ['127.0.0.1', 'localhost', '[::1]'].includes(host);

// How the database of a project is reached: the arguments of docker before those of psql.
function connection(settings, state) {
  const value = key => configValue(settings.settingsFile, settings.hostFiles, `contexa.datasource.${key}`);
  const address = parseJdbcUrl(value('url'));
  if (!address || /\$\{/.test(value('url'))) throw recordsError('POC_DATABASE_UNKNOWN', 'poc.error.databaseUnknown');
  const username = value('username') || local.DB_USER;
  const password = value('password') || '';
  if (isThisComputer(address.host) && state.postgres && state.postgres.port === address.port) {
    return { args: ['exec', local.POSTGRES_CONTAINER, 'psql', '-U', username, '-d', address.database], password: null };
  }
  if (/\$\{/.test(password)) throw recordsError('POC_DATABASE_PASSWORD', 'poc.error.databasePassword', password);
  const host = isThisComputer(address.host) ? 'host.docker.internal' : address.host;
  return {
    args: ['run', '--rm', '--add-host=host.docker.internal:host-gateway', '-e', 'PGPASSWORD', local.POSTGRES_IMAGE,
      'psql', '-h', host, '-p', String(address.port), '-U', username, '-d', address.database],
    password,
  };
}

// The rows of a query, each of them one JSON value.
function ask({ args, password }, sql) {
  const answer = dockerTry([...args, '-X', '-v', 'ON_ERROR_STOP=1', '-qtA', '-c', READ_ONLY, '-c', sql], {
    stdio: 'pipe', timeout: 120000, maxBuffer: 256 * 1024 * 1024, ...(password === null ? {} : { env: { ...process.env, PGPASSWORD: password } }),
  });
  if (answer.error || answer.status !== 0) {
    const said = answer.error ? [answer.error.message] : answer.stderr.toString().trim().split(/\r?\n/);
    const reason = said.find(line => /error|fatal/i.test(line)) || said[0];
    throw recordsError('POC_DATABASE', 'poc.error.database', reason);
  }
  return answer.stdout.toString('utf8').split('\n').filter(line => line.trim()).map(line => JSON.parse(line));
}

// The clock of the records: the time of the newest decision or judgment. What comes after it is what comes after now, whatever the
// time zones of the application, the database and this computer are.
const newest = db => ask(db, `SELECT to_json(COALESCE(to_char(GREATEST((SELECT MAX(created_at) FROM ctxa_ai_security_decision_observation),
  (SELECT MAX(occurred_at) FROM ctxa_zt_decision_outcome WHERE outcome_kind IN ${JUDGED})), 'YYYY-MM-DD HH24:MI:SS.US'), '1970-01-01 00:00:00'))`)[0];

const moment = mark => {
  if (!/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?$/.test(mark)) throw new Error(`not a time of the records: ${mark}`);
  return `${quoted(mark)}::timestamp`;
};
// Whether a time lies in a period: { from, until }, both by the clock of the records. `until` is there once the file of the period was
// made: what comes later belongs to the next one, so no decision and no judgment is ever handed over twice.
const within = (column, { from, until }) => `${column} > ${moment(from)}${until ? ` AND ${column} <= ${moment(until)}` : ''}`;
const during = period => within('o.created_at', period);
const listed = accounts => `(${accounts.map(quoted).join(', ')})`;
// Without the decisions on the test accounts (`accounts`).
const notOf = accounts => (accounts.length ? `COALESCE(o.user_id, '') NOT IN ${listed(accounts)}` : 'TRUE');
// Judged in the period; a decision of the days before counts as well, because the console offers those first.
const judgedDuring = period =>
  `EXISTS (SELECT 1 FROM ctxa_zt_decision_outcome x WHERE x.observation_id = o.observation_id AND x.outcome_kind IN ${JUDGED} AND ${within('x.occurred_at', period)})`;

// What there is before the start: the mode an administrator saved (null when the files decide), how much is decided in a day, how
// many people there were in the last 30 days, and of the latest sealed decisions the versions of the prompt and whether they name the
// company's own records (null when nothing is sealed yet).
function overview(db) {
  const end = `(SELECT MAX(created_at) FROM ctxa_ai_security_decision_observation)`;
  const [{ latest, ...found }] = ask(db, `SELECT json_build_object(
    'mode', (SELECT security_zerotrust_mode FROM ctxa_system_settings ORDER BY id LIMIT 1),
    'lastDay', (SELECT COUNT(*) FROM ctxa_ai_security_decision_observation o WHERE ${DECIDED} AND o.created_at > ${end} - INTERVAL '1 day'),
    'people', (SELECT COUNT(DISTINCT o.user_id) FROM ctxa_ai_security_decision_observation o WHERE ${DECIDED} AND o.created_at > ${end} - INTERVAL '30 days'),
    'latest', (SELECT COALESCE(json_agg(json_build_object('prompt', prompt, 'text', raw_user_prompt)), '[]') FROM (SELECT raw_user_prompt,
      NULLIF(prompt_execution_metadata_json, '')::json->>'promptBundleVersion' prompt FROM ctxa_sealed_evidence_package
      WHERE seal_state = 'SEALED' AND raw_user_prompt IS NOT NULL ORDER BY id DESC LIMIT 20) newest))`);
  return {
    ...found, prompts: [...new Set(latest.map(item => item.prompt))],
    companyRecords: latest.length ? latest.some(item => situationOf(item.text)['company records'] === 'connected') : null,
  };
}

// Those of the accounts that have a decision.
const knownAccounts = (db, accounts) => ask(db, `SELECT to_json(o.user_id) FROM ctxa_ai_security_decision_observation o
  WHERE o.user_id IN ${listed(accounts)} GROUP BY o.user_id`);

// How far the period is. A day counts from its first record to its newest one. `shadow`, `enforce`: how many decisions were only
// recorded and how many were applied, as the engine noted it with each of them.
function progress(db, period, accounts) {
  const inPeriod = `FILTER (WHERE ${during(period)})`;
  const counted = which => `COUNT(*) FILTER (WHERE ${during(period)} AND ${which})`;
  return ask(db, `SELECT json_build_object(
    'days', COALESCE(FLOOR(EXTRACT(EPOCH FROM MAX(o.created_at) ${inPeriod} - MIN(o.created_at) ${inPeriod}) / 86400), 0),
    'decisions', COUNT(*) ${inPeriod}, 'reviewed', COUNT(*) FILTER (WHERE ${judgedDuring(period)}),
    'shadow', ${counted("o.enforcement_result LIKE 'SHADOW%'")}, 'enforce', ${counted("o.enforcement_result IN ('APPLIED', 'KEPT_STRICTER')")},
    'waiting', COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM ctxa_zt_review_queue q WHERE q.observation_id = o.observation_id AND q.review_status = 'PENDING')))
    FROM ctxa_ai_security_decision_observation o WHERE ${DECIDED} AND ${notOf(accounts)}`)[0];
}

// How many decisions ended in each answer.
const answersDuring = (db, period, accounts) => Object.fromEntries(ask(db, `SELECT json_build_array(o.final_action, COUNT(*))
  FROM ctxa_ai_security_decision_observation o WHERE ${DECIDED} AND ${during(period)} AND ${notOf(accounts)} GROUP BY o.final_action`));

// The latest decisions on the test accounts and on the agents that act for them, the newest first. Shown on this computer only.
// `lifted`: an administrator ended what the decision stands for, so the account is decided on again.
const decisionsOf = (db, accounts, limit = 200) => ask(db, `SELECT json_build_object('id', o.observation_id, 'account', o.user_id,
  'answer', o.final_action, 'model', o.model_id, 'method', o.http_method, 'path', COALESCE(o.request_path, o.resource_id),
  'agent', COALESCE(o.actor_kind, '') = 'AGENT', 'lifted', EXISTS (SELECT 1 FROM ctxa_zt_decision_outcome x
    WHERE x.observation_id = o.observation_id AND x.outcome_kind IN ('ADMIN_RELEASED', 'OBSERVED_AGAIN', 'EVALUATED_INVALID')))
  FROM ctxa_ai_security_decision_observation o WHERE ${DECIDED} AND o.user_id IN ${listed(accounts)} ORDER BY o.created_at DESC LIMIT ${Number(limit)}`);

// The last judgment of each decision a person judged in the period.
const reviewsDuring = (db, period, accounts) => ask(db, `SELECT json_build_object('id', last.observation_id, 'right', last.outcome_kind = 'EVALUATED_VALID',
  'reason', last.evaluation_reason, 'answer', o.final_action)
  FROM (SELECT DISTINCT ON (observation_id) observation_id, outcome_kind, evaluation_reason FROM ctxa_zt_decision_outcome
    WHERE outcome_kind IN ${JUDGED} AND ${within('occurred_at', period)} ORDER BY observation_id, occurred_at DESC, created_at DESC, outcome_id DESC) last
  JOIN ctxa_ai_security_decision_observation o ON o.observation_id = last.observation_id WHERE ${DECIDED} AND ${notOf(accounts)}`);

// Every sealed decision of the period, and the earlier ones that were judged in it (`inTrial` is false), a page at a time, with its
// circumstances in place of its text. `words` are all words of the texts and the names beside them, for the last look at the report;
// they stay in the memory of this process.
function sealedDuring(db, period, accounts, onPage = () => {}) {
  const decisions = [];
  const words = new Set();
  for (let after = 0; ;) {
    const page = ask(db, `SELECT json_build_object('key', p.id, 'id', o.observation_id, 'user', o.user_id, 'tenant', o.tenant_id, 'session', o.session_id,
      'requestId', p.correlation_id, 'model', o.model_id, 'answer', o.final_action, 'text', p.raw_user_prompt, 'inTrial', ${during(period)},
      'prompt', NULLIF(p.prompt_execution_metadata_json, '')::json->>'promptBundleVersion')
      FROM ctxa_sealed_evidence_package p JOIN ctxa_ai_security_decision_observation o ON o.idempotency_key = p.idempotency_key
      WHERE p.id > ${after} AND p.seal_state = 'SEALED' AND p.raw_user_prompt IS NOT NULL AND ${DECIDED} AND (${during(period)} OR ${judgedDuring(period)})
        AND ${notOf(accounts)}
      ORDER BY p.id LIMIT ${PAGE}`);
    for (const row of page) {
      for (const text of [row.user, row.tenant, row.session, row.requestId, row.text]) for (const word of wordsIn(text || '')) words.add(word);
      decisions.push({
        id: row.id, who: `${row.tenant || ''}\n${row.user || ''}`, requestId: row.requestId, model: row.model, prompt: row.prompt,
        answer: row.answer, inTrial: row.inTrial, situation: situationOf(row.text),
      });
    }
    onPage(decisions.length);
    if (page.length < PAGE) return { decisions, words };
    after = page[page.length - 1].key;
  }
}

module.exports = {
  answersDuring, connection, decisionsOf, knownAccounts, newest, overview, progress, recordsError, reviewsDuring, sealedDuring,
};
