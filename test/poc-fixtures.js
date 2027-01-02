'use strict';

// Decisions as the engine seals them, for the tests of `contexa poc`: the text of a request with the circumstances a test needs, and
// decisions of several people made of it.

const { situationOf } = require('../src/core/poc/situation');

const PROMPT = '2026.11.16-v1.0';

function sealedText({ person = 'k.taylor', action = 'READ', zone = 'CORPORATE', klass = 'NORMAL', assigned = true, approval = null, refused = 0, others = [] } = {}) {
  return [
    '=== USER BASELINE ===',
    `[B1] BaselineSubject: ${person}`,
    '[B2] BaselineStatus: ESTABLISHED (40 learned requests, 46 observations)',
    '[B3] DeviationsFromBaseline: 1 of 8 compared -> target never requested before',
    '[B4] SameAsBaseline: time 14:20 seen 9 times; device seen 40 times; size usual up to 400 items',
    '',
    '=== SESSION ===',
    '[S1] ChallengeVerified: none',
    '[S2] RequestsInSession: 3 so far',
    `[S3] RecentDenied: ${refused} refused by the application in this session`,
    '',
    '=== REQUEST (time zone Asia/Seoul) ===',
    `Subject: ${person} (HUMAN_USER, account age 400 days, organization DH2)`,
    `[R1] Network: 203.0.113.7 (203.0.113.0/24, zone ${zone})`,
    '[R2] Device: Chrome on WINDOWS, matches the fingerprint of this session',
    `[R3] Action: ${action} of a document`,
    '[R4] Target: GB-500-DRAWING',
    `[R5] ResourceClass: ${klass}`,
    '[R6] Size: 1,200 items',
    '',
    '=== FACTS ===',
    '[F1] Policy: SM-EXPORT requires an approval (exception: assigned target)',
    assigned ? '[F2] Assignment: assigned to GB-500 since 2026-01-02' : '[F2] Assignment: not assigned to GB-500',
    ...(approval ? [`[F3] Approval: AP-77 ${approval}`] : []),
    ...others.map((text, index) => `UntrustedText${index + 1}: source=ticket named by the requester "${text}"`),
  ].join('\n');
}

let made = 0;
// `people`: who sent them, one decision each.
function decisionsOf(people, how = {}, more = {}) {
  return people.map(person => {
    made++;
    return {
      id: `decision-${made}`, who: `acme\n${person}`, requestId: `request-${made}`, model: 'contexa-l1', prompt: PROMPT, answer: 'ALLOW', inTrial: true,
      situation: situationOf(sealedText({ person, ...how })), ...more,
    };
  });
}

module.exports = { PROMPT, decisionsOf, sealedText };
