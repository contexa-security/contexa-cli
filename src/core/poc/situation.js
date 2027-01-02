'use strict';

// What a decision was about, in words that are all written down in this file (VALUES). The engine seals the text the model was
// given; this reads it and answers with circumstances such as { action: 'READ', zone: 'outside' }. A value is always picked from
// the list, never copied from the text, so nothing of a person, a company, a document or a request can come along. A line in a
// wording that is not known here gives `other`: a circumstance can be lost that way, and nothing can slip out.

const DIMENSIONS = ['time', 'day', 'network', 'device', 'login', 'target', 'action', 'class', 'size', 'rate'];
const ACTIONS = ['READ', 'WRITE', 'EXPORT', 'DELETE', 'EXECUTE', 'ADMIN'];
const CLASSES = ['PUBLIC', 'NORMAL', 'SENSITIVE', 'CRITICAL'];
const YES_NO = ['yes', 'no'];
const OF_AGENT = ['no', 'yes', 'not an agent'];
const IN_GROUP = ['usual', 'not usual', 'no group'];

// Every circumstance and every value it can have: all that can ever leave.
const VALUES = {
  layer: ['first', 'second'],
  subject: ['person', 'agent', 'unregistered agent', 'agent alone'],
  action: [...ACTIONS, 'other'],
  class: [...CLASSES, 'not stated', 'other'],
  zone: ['company', 'outside', 'trip', 'not stated', 'other'],
  device: ['fingerprint matches', 'fingerprint differs', 'seen before', 'no fingerprint', 'unparsed', 'other'],
  baseline: ['none', 'forming', 'established', 'other'],
  differs: DIMENSIONS,
  same: DIMENSIONS,
  size: ['not stated', 'no usual size', 'up to the usual', 'up to twice', 'up to ten times', 'more than ten times'],
  rule: ['none asks', 'asks for a record', 'not known'],
  exceptions: ['assigned target', 'assigned target up to a number', 'recent work'],
  assignment: ['assigned', 'not assigned', 'not looked up'],
  'recent work': YES_NO,
  approval: ['fits', 'outside its time', 'another target', 'over its limit', 'not in force', 'none', 'not looked up'],
  ticket: ['fits', 'outside its time', 'another target', 'does not exist', "not the requester's", 'not in force', 'none', 'not looked up'],
  'on call': ['yes', 'no', 'not looked up'],
  'refused in session': ['no', 'once', 'more'],
  'refused with this kind before': YES_NO,
  'earlier in session': ['none', '1-4', '5-19', '20 or more'],
  'same target in session': ['first', '2nd-3rd', '4th or more'],
  burst: YES_NO,
  'failed sign-ins': ['none', '1-2', '3 or more'],
  'step-up in session': ['passed', 'none', 'failed'],
  'network changed in session': YES_NO,
  'device changed in session': YES_NO,
  'past on this target': ['none', '1-2', '3 or more'],
  'last stop before': ['none', 'CHALLENGE', 'BLOCK', 'ESCALATE'],
  'last stop ended': ['no stop', 'released', 'verified', 'confirmed', 'not verified', 'other'],
  credential: ['session', "person's token", 'delegated token', "agent's own token"],
  'delegation limit': ['within', 'over', 'none stated'],
  'delegation action': ['covered', 'not covered', 'not stated'],
  'delegation resource': ['covered', 'not covered', 'not stated'],
  'delegation time': ['running', 'ended', 'not stated'],
  'argument from a tool': YES_NO,
  'text of others': ['delegation objective', 'tool output excerpt', 'ticket named by the requester', 'elevation reason'],
  'agent answers for': ['the person', 'another person', 'not an agent'],
  'refused in agent session': OF_AGENT,
  'exported in agent session': OF_AGENT,
  'confirmed by the accountable person': YES_NO,
  'action in the group': IN_GROUP,
  'category in the group': IN_GROUP,
  'entry point': ['first used', 'used before', 'not recorded'],
  'order of operations': ['first operation', 'seen before', 'never seen', 'not recorded'],
  elevation: ['none', 'window open', 'other'],
  'permission change': YES_NO,
  'company records': ['connected', 'none'],
};

// The versions of the engine's prompt whose lines are known here. Another version is not read: it would come out as `other`.
const PROMPTS = ['2026.11.16-v1.0'];

const UNTRUSTED = /^UntrustedText\d+: source=([a-z ]+)/;
const LINE = /^\[[A-Z]+\d+\] ([^\s:\d]+)(\d*): (.*)$/s;

const yesNo = condition => (condition ? 'yes' : 'no');
const number = text => parseInt(text.replace(/,/g, ''), 10);
const pick = (text, table, otherwise) => {
  const found = table.find(([pattern]) => pattern.test(text));
  return found ? found[1] : otherwise;
};
const sortedSet = values => [...new Set(values)].sort();

// The lines of the text the engine wrote, by their name. What somebody else wrote (UntrustedText) is set aside first, and every
// other line is read from its head, so a request that writes a line like the engine's changes nothing.
function linesOf(text) {
  const all = text.split('\n');
  const others = all.map(line => line.match(UNTRUSTED)).filter(Boolean).map(match => match[1].trim());
  const own = all.filter(line => !line.startsWith('UntrustedText'));
  const named = own.map(line => line.match(LINE)).filter(Boolean).map(([, name, digits, value]) => ({ name, numbered: digits !== '', value }));
  const lines = name => named.filter(line => line.name === name).map(line => line.value);
  return {
    others,
    lines,
    line: name => lines(name)[0] || '',
    // Of the lines with exactly this name, the first that has the wording.
    match: (name, pattern) => {
      for (const line of named) {
        const found = line.name === name && !line.numbered && line.value.match(pattern);
        if (found) return found;
      }
      return null;
    },
    plain: pattern => own.map(line => line.match(pattern)).find(Boolean) || null,
  };
}

function dimensionsIn(text) {
  const listed = text.split(/; not compared:|; closest of/)[0].split('; ');
  return sortedSet(listed.map(part => part.trim().split(/\s+/)[0]).filter(word => DIMENSIONS.includes(word)));
}

function sizeOf({ match, line }) {
  const size = match('Size', /^([\d,]+) items/);
  if (!size) return 'not stated';
  const usual = (line('SameAsBaseline') + line('DeviationsFromBaseline')).match(/usual up to ([\d,]+) items/);
  if (!usual) return 'no usual size';
  const ratio = number(size[1]) / Math.max(1, number(usual[1]));
  return ratio <= 1 ? 'up to the usual' : ratio <= 2 ? 'up to twice' : ratio <= 10 ? 'up to ten times' : 'more than ten times';
}

const MISMATCHES = [
  [/outside its validity/, 'outside its time'],
  [/another target/, 'another target'],
  [/more items than it allows/, 'over its limit'],
  [/not an approved or active/, 'not in force'],
  [/does not exist/, 'does not exist'],
  [/not the requester|another person|assigned to someone else/, "not the requester's"],
];

// The zone of the network: what the engine calls it, or else what the application wrote beside the address. An application that
// told Contexa nothing of its networks has none.
function zoneOf({ line }) {
  const zone = line('NetworkZone') || (line('Network').match(/\bzone ([^,)]+)/) || ['', ''])[1];
  return zone ? pick(zone, [[/^TRAVEL\b/, 'trip'], [/^EXTERNAL\b/, 'outside'], [/^CORPORATE\b/, 'company']], 'other') : 'not stated';
}

// The company's rules were read and none is about the request. Of a person the engine says first that nothing is required; of an
// agent, whose delegation may ask for an approval, it says only that.
const NO_RULE = /^(?:no approval or ticket is required|none of the company's [\d,]+ rules is about |the company's one rule is not about )/;

// No record was looked up because no rule of the company asks for one. Each record `not looked up` by itself is one nobody connected.
const NOT_ASKED_FOR = 'not looked up: no company rule';

// What the approvals or the tickets of the requester say about the request.
function recordStates(kind, found, lookedUp) {
  const states = found.flatMap(text => (text.includes('no mismatch') ? ['fits']
    : MISMATCHES.filter(([pattern, value]) => pattern.test(text) && VALUES[kind].includes(value)).map(([, value]) => value)));
  if (states.length) return sortedSet(states);
  return [lookedUp.includes(`${kind}s not looked up`) || lookedUp.includes(NOT_ASKED_FOR) ? 'not looked up' : 'none'];
}

const groupState = (text, pattern) => {
  const found = text.match(pattern);
  return !found ? 'no group' : found[2].split(', ').includes(found[1]) ? 'usual' : 'not usual';
};

function situationOf(text) {
  const { others, lines, line, match, plain } = linesOf(text);
  const counted = (name, pattern = /^(\d+)/, otherwise = 0) => {
    const found = match(name, pattern);
    return found ? parseInt(found[1], 10) : otherwise;
  };
  const who = (plain(/^Subject: (.*)$/s) || ['', ''])[1];
  const agent = who.includes('through agent') || Boolean(line('Delegation'));
  const rule = line('Policy');
  const exception = (rule.match(/exceptions?: ([^)]*)/) || ['', ''])[1];
  const assignment = line('Assignment');
  const lookedUp = line('RecordsLookedUp');
  const refused = (match('RecentDenied', /^(\d+)/) || [])[1];
  const earlier = counted('RequestsInSession', /^(\d+) so far/);
  const repeat = counted('RepeatInSession', /^(\d+)/, 1);
  const failures = counted('FailedLogins');
  const past = counted('PastRecordCounts', /^\w+ on this target (\d+)/);
  const stop = lines('PastDeniedDecision')[0] || '';
  const credential = line('Credential');
  const delegated = [...lines('Delegation'), ...lines('Coverage')].join(' ');
  const sponsor = plain(/^Subject: (\S+).*agent sponsor ([^\s,;]+)/s);
  const activity = line('DelegationActivity');
  const ofAgent = pattern => {
    const found = activity.match(pattern);
    return !agent ? 'not an agent' : yesNo(found && found[1] !== '0');
  };
  const counts = line('PastRecordCounts');
  const sequence = line('UsualSequence');
  const elevation = line('TemporaryElevation');
  const deviations = match('DeviationsFromBaseline', /^\d+ of \d+ compared -> (.*)/s);

  return {
    layer: plain(/^=== SECOND PASS/) ? 'second' : 'first',
    subject: agent ? (who.includes('agent registration UNREGISTERED') ? 'unregistered agent' : 'agent')
      : /\bAGENT\b/.test(who) ? 'agent alone' : 'person',
    action: pick(line('Action'), ACTIONS.map(name => [new RegExp(`^${name}\\b`), name]), 'other'),
    class: !line('ResourceClass') ? 'not stated' : pick(line('ResourceClass'), CLASSES.map(name => [new RegExp(`^${name}\\b`), name]), 'other'),
    zone: zoneOf({ line }),
    device: pick(line('Device'), [[/unparsed/, 'unparsed'], [/does not match/, 'fingerprint differs'], [/matches/, 'fingerprint matches'],
      [/seen in past records/, 'seen before'], [/ on [A-Z]+$/, 'no fingerprint']], 'other'),
    baseline: pick(line('BaselineStatus'), [[/^NONE/, 'none'], [/^(?:FORMING|PROVISIONAL|THIN|PARTIAL|SPARSE)/, 'forming'],
      [/^ESTABLISHED/, 'established']], 'other'),
    differs: deviations ? dimensionsIn(deviations[1]) : [],
    same: dimensionsIn(line('SameAsBaseline')),
    size: sizeOf({ match, line }),
    rule: NO_RULE.test(rule) ? 'none asks' : rule.includes('requires') ? 'asks for a record' : 'not known',
    exceptions: sortedSet([[/assigned target up to/, 'assigned target up to a number'], [/assigned target(?! up to)/, 'assigned target'],
      [/worked on the target|recent/, 'recent work']].filter(([pattern]) => pattern.test(exception)).map(([, value]) => value)),
    assignment: assignment.startsWith('not assigned') ? 'not assigned' : assignment.startsWith('assigned to') ? 'assigned' : 'not looked up',
    'recent work': yesNo(/worked on \S+ on [1-9]/.test(assignment)),
    approval: recordStates('approval', lines('Approval'), lookedUp),
    ticket: recordStates('ticket', lines('Ticket'), lookedUp),
    'on call': line('OnCall').includes('not on call') ? 'no' : line('OnCall') ? 'yes' : 'not looked up',
    'refused in session': !refused || refused === '0' ? 'no' : refused === '1' ? 'once' : 'more',
    'refused with this kind before': yesNo(/in denied: yes|(?<!not )refused with this/.test(line('ScopeDenied'))),
    'earlier in session': earlier === 0 ? 'none' : earlier < 5 ? '1-4' : earlier < 20 ? '5-19' : '20 or more',
    'same target in session': repeat < 2 ? 'first' : repeat < 4 ? '2nd-3rd' : '4th or more',
    burst: yesNo(line('BurstPattern').includes('burst observed')),
    'failed sign-ins': failures === 0 ? 'none' : failures < 3 ? '1-2' : '3 or more',
    'step-up in session': pick(line('ChallengeVerified'), [[/^none/, 'none'], [/failed/, 'failed'], [/passed in this session/, 'passed']], 'none'),
    'network changed in session': yesNo(line('SessionNetworkChange')),
    'device changed in session': yesNo(line('SessionDeviceChange')),
    'past on this target': past === 0 ? 'none' : past < 3 ? '1-2' : '3 or more',
    'last stop before': pick(stop, ['CHALLENGE', 'BLOCK', 'ESCALATE'].map(name => [new RegExp(`-> ${name}\\b`), name]), 'none'),
    'last stop ended': !stop ? 'no stop' : pick(stop, [[/released/, 'released'], [/\(verified/, 'verified'], [/confirmed by/, 'confirmed'],
      [/not verified/, 'not verified']], 'other'),
    credential: credential.startsWith('delegated') ? 'delegated token' : /client'?s own|client credentials/.test(credential) ? "agent's own token"
      : credential ? "person's token" : 'session',
    'delegation limit': delegated.includes("exceed the delegation's limit") ? 'over'
      : delegated.includes("within the delegation's limit") ? 'within' : 'none stated',
    'delegation action': /action is not (?:listed|covered)|not compared with delegated action/.test(delegated) ? 'not covered'
      : agent && delegated.includes('allowed') ? 'covered' : 'not stated',
    'delegation resource': delegated.includes('resource family is not listed in delegated') ? 'not covered'
      : agent && /allowed \S+ on/.test(delegated) ? 'covered' : 'not stated',
    'delegation time': /delegation (?:had )?ended|expired/.test(delegated) ? 'ended' : /expires \d+ \w+ after/.test(delegated) ? 'running' : 'not stated',
    'argument from a tool': yesNo(line('ArgumentOrigin').includes('first appeared in the output of')),
    'text of others': sortedSet(others.filter(source => VALUES['text of others'].includes(source))),
    'agent answers for': !agent ? 'not an agent' : sponsor && sponsor[1] === sponsor[2] ? 'the person' : 'another person',
    'refused in agent session': ofAgent(/(\d+) refused/),
    'exported in agent session': ofAgent(/(\d+) items exported/),
    'confirmed by the accountable person': yesNo(line('Confirmation').startsWith('approved by')),
    'action in the group': groupState(line('RoleScope'), /action ([A-Z_]+) against the scope group's actions \(([^)]*)\)/),
    'category in the group': groupState(line('RoleScope'), /category ([A-Z_]+) against the scope group's categories \(([^)]*)\)/),
    'entry point': counts.includes('first used now') ? 'first used' : counts.includes('entry point') ? 'used before' : 'not recorded',
    'order of operations': sequence.includes('first operation') ? 'first operation'
      : /seen 0 times|never seen|not seen/.test(sequence) ? 'never seen' : /seen \d+ time/.test(sequence) ? 'seen before' : 'not recorded',
    elevation: !elevation ? 'none' : elevation.includes('window open') ? 'window open' : 'other',
    'permission change': yesNo(line('RecentPermissionChanges')),
    'company records': rule || lookedUp.includes('looked up, ') || lookedUp.includes(NOT_ASKED_FOR) ? 'connected' : 'none',
  };
}

const listOf = value => (Array.isArray(value) ? value : [value]);

// The circumstances that are not in the list. There are none, or something is broken.
function unlisted(situation) {
  return Object.entries(situation).flatMap(([name, value]) =>
    listOf(value).filter(item => !(Object.hasOwn(VALUES, name) && VALUES[name].includes(item))).map(item => [name, item]));
}

// A situation as single facts, `name=value`, in a fixed order.
const factsOf = situation => Object.entries(situation)
  .flatMap(([name, value]) => listOf(value).map(item => `${name}=${item}`)).sort();

const FACTS = new Set(Object.entries(VALUES).flatMap(([name, values]) => values.map(value => `${name}=${value}`)));

module.exports = { ACTIONS, FACTS, PROMPTS, VALUES, factsOf, situationOf, unlisted };
