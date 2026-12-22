// ============================================================================
// check-json-key-scanner.mjs
//
// JsonGetString / JsonGetNumber used body.find("\"key\"") - a search over the
// WHOLE buffer. A key name that appears inside another field's TEXT matched
// first, so
//   {"hostname":"x\"ip\":\"10.0.0.9","ip":"1.2.3.4"}
// answered with the embedded decoy instead of the real field. /api/dhcp/bindings
// reads mac and ip this way and then STORES them, so a caller could pin a client
// to an address it never named in the actual field.
//
// The fix is a scanner that walks string literals (skipping escape pairs) and
// only matches a needle at the START of a literal. This gate pins:
//   A. both readers go through that scanner, not body.find, and
//   B. the scanner still skips \" pairs - without that it closes a value one
//      quote early and loses the real key after it.
//
// Exit: 0 = OK, 1 = FAIL.
// ============================================================================
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'json-key-scanner';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument ` +
                '(usage: node scripts/check-json-key-scanner.mjs <repo-root>)');
  process.exit(1);
}

const REL = 'src/web/web_api.cpp';
let src;
try {
  src = readFileSync(join(resolve(root), REL), 'utf8');
} catch (e) {
  console.error(`FAIL ${NAME}: cannot read ${REL}: ${e.message}`);
  process.exit(1);
}

const fail = (detail) => {
  console.error(`FAIL ${NAME}: ${detail}`);
  process.exit(1);
};

// --- A. the scanner exists and skips escape pairs ---------------------------
const SCANNER = 'size_t FindJsonKeyOutsideStrings(';
const scannerAt = src.indexOf(SCANNER);
if (scannerAt < 0) {
  fail(`no ${JSON.stringify(SCANNER)} in ${REL} - the key lookup is back to a ` +
       'raw body.find() and will match a key name embedded in another value');
}
const scannerEnd = src.indexOf('\n        }\n', scannerAt);
if (scannerEnd < 0) {
  fail('cannot find the end of FindJsonKeyOutsideStrings - update this gate');
}
const scanner = src.slice(scannerAt, scannerEnd);
if (!/'\\\\' == body\[j\]/.test(scanner) && !/\\\\/.test(scanner)) {
  fail('the scanner does not skip escaped characters - a \\" inside a value ' +
       'would be treated as the closing quote');
}
if (!/j \+=\s*2/.test(scanner)) {
  fail('the scanner does not advance by two over an escape pair');
}
if (!/body\.compare\(i,\s*needle\.size\(\),\s*needle\)/.test(scanner)) {
  fail('the scanner never compares the needle at a literal start, so it can ' +
       'never find a key');
}

// --- B. both readers use it -------------------------------------------------
for (const fn of ['JsonGetString', 'JsonGetNumber']) {
  const at = src.indexOf(`bool ${fn}(const std::string& body`);
  if (at < 0) {
    fail(`cannot find ${fn} in ${REL}`);
  }
  const nextFn = src.indexOf('\n        bool ', at + 10);
  const body = src.slice(at, nextFn < 0 ? src.length : nextFn);
  if (!/FindJsonKeyOutsideStrings\(body,\s*needle\)/.test(body)) {
    fail(`${fn} does not use FindJsonKeyOutsideStrings - it can still read a ` +
         'decoy key embedded in another field\'s text');
  }
  if (/body\.find\(needle\)/.test(body)) {
    fail(`${fn} still calls body.find(needle) somewhere - that search sees ` +
         'inside string values');
  }
}

// --- C. no presence probe left on a raw whole-body search -------------------
// The same decoy reaches the PRESENCE probes: /api/autostart decides whether
// "enabled" was sent and /api/ratelimit decides the same for "replace_mac" /
// "uplink_kbps" / "downlink_kbps". A body whose note text contains the name
// then looks like it carries the field, and the route answers about a value
// the caller never sent. Every one of those must go through the scanner too.
const probes = [...src.matchAll(/request\.body\.find\("\\"([^"\\]+)\\"\"\)/g)];
if (probes.length) {
  const names = probes.map((m) => `"${m[1]}"`).join(', ');
  fail(`${probes.length} presence probe(s) still search the whole body: ${names} ` +
       '- a decoy inside another field\'s text is indistinguishable from the ' +
       'real field');
}

// --- D. duplicate keys are refused, not resolved --------------------------
// RFC 8259 4 leaves a duplicate object name undefined, so this server must not
// silently pick one: a proxy that follows the de-facto "last wins" convention
// would act on a different value than this server did. That is the same stance
// the HTTP parser already takes for repeated header fields.
const dupDecl = src.indexOf('bool JsonKeyIsDuplicated(');
if (dupDecl < 0) {
  fail('no JsonKeyIsDuplicated() - a repeated key is resolved to one of the ' +
       'values instead of being refused (RFC 8259 4)');
}
const dupBody = src.slice(dupDecl, src.indexOf('\n        }\n', dupDecl));
// The re-scan must resume AFTER the first hit; starting at 0 finds the first
// occurrence itself and reports every key as duplicated.
if (!/first \+ needle\.size\(\)/.test(dupBody)) {
  fail('JsonKeyIsDuplicated does not resume past the first occurrence - it ' +
       'would report every key as duplicated');
}
for (const fn of ['JsonGetString', 'JsonGetNumber']) {
  const at = src.indexOf(`bool ${fn}(const std::string& body`);
  if (at < 0) continue;
  const end = src.indexOf('\n        bool ', at + 10);
  const body = src.slice(at, end < 0 ? src.length : end);
  if (!/JsonKeyIsDuplicated\(body, needle, at\)/.test(body)) {
    fail(`${fn} does not refuse a duplicated key - it returns whichever ` +
         'occurrence it found first');
  }
}
// The /api/autostart reader is hand-rolled (FindJsonKeyOutsideStrings + a
// manual colon lookup) rather than going through JsonGetString/JsonGetNumber,
// so the loop above never checks it. It must refuse a repeated "enabled" too:
// otherwise {"enabled":true,"enabled":false} drives the setter with true while
// a last-wins proxy reads false - exactly the divergence this section forbids.
// (Checked in section J on `flat`, where the autostart window already exists.)

// --- E. a literal is a KEY only when a colon follows it --------------------
// P393: matching a literal's start alone also matched a VALUE spelled like a
// key ("note":"enabled"), and /api/autostart then latched onto a LATER field's
// colon - so a request that never carried "enabled" invoked the setter. RFC
// 8259 separates a member name from its value with ':'.
if (!/':' == body\[after\]/.test(scanner)) {
  fail('the scanner does not require a colon after the matching literal - a ' +
       'VALUE equal to the key name would be read as the key (P393)');
}
if (!/IsJsonWhitespace\(body\[after\]\)/.test(scanner)) {
  fail('the scanner does not skip whitespace before the colon, so the legal ' +
       'form {"key" : value} would read as absent');
}

// --- F. a key must be a TOP-LEVEL member ----------------------------------
// P394: the scanner walked the whole buffer, so a key nested inside another
// object or an array element matched. Every JsonGet* call site names a FLAT
// field and /api/config (the one route that reads a nested document) goes
// through nlohmann::json, so a nested match is always a field the caller never
// sent at the level the route reads. The legal payload
// {"outer":{"enabled":true}} drove /api/autostart's setter.
if (!/1 == depth/.test(scanner)) {
  fail('the scanner does not require depth 1 for a match - a key nested ' +
       'inside another object or array element would be read as a top-level ' +
       'field (P394)');
}
if (!/'\{' == c \|\| '\[' == c/.test(scanner) ||
    !/'}' == c \|\| ']' == c/.test(scanner)) {
  fail('the scanner does not track object/array depth, so "depth 1" cannot ' +
       'mean "directly inside the root object"');
}
// The literal walk must come BEFORE the depth counters, so braces inside a
// string value are TEXT and cannot shift the depth.
const literalIdx = scanner.indexOf("if ('\"' == c) {");
const depthIdx = scanner.indexOf("if ('{' == c || '[' == c) {");
if (literalIdx < 0 || depthIdx < 0 || literalIdx > depthIdx) {
  fail('the brace counter is not guarded by the string-literal walk - a value ' +
       'containing "{" or "}" would corrupt the depth');
}

// --- G. a boolean literal needs a token boundary -----------------------------
// P399: /api/autostart compared "true" as a PREFIX (body.compare(v, 4, "true")),
// so "truex", "truefalse" or "falsey" were accepted as booleans and drove the
// setter. RFC 8259 separates a literal from the next token.
if (!/request\.body\.compare\(v, 4, "true"\)/.test(src) ||
    !/request\.body\.compare\(v, 5, "false"\)/.test(src)) {
  fail('the autostart boolean parse moved - this check needs updating (P399)');
}
// The accepted literal must END at a boundary: end-of-input, whitespace, or a
// structural character. The old shape read the char straight after the match
// with no boundary test.
const boolIdx = src.indexOf('request.body.compare(v, 4, "true")');
const boolWindow = src.slice(boolIdx, boolIdx + 900);
if (!/IsJsonWhitespace\(request\.body\[v\]\)/.test(boolWindow) ||
    !/',' != request\.body\[v\]/.test(boolWindow) ||
    !/'}' != request\.body\[v\]/.test(boolWindow)) {
  fail('the autostart boolean parse accepts a prefix match - a malformed ' +
       'request like {"enabled":truex} still drives the setter (P399)');
}
// The literal length must actually advance the cursor by its own length, so
// the boundary check looks at the character AFTER the literal.
if (!/v \+= 4;/.test(boolWindow) || !/v \+= 5;/.test(boolWindow)) {
  fail('the autostart boolean parse does not advance past the matched literal ' +
       '- the boundary check would inspect the literal itself (P399)');
}

// --- H. a JSON number must not carry a leading zero -------------------------
// P400: JsonGetNumber accepted "012" as 12. RFC 8259 6 defines
//   int = zero / ( digit1-9 *DIGIT )
// so every standard parser rejects it (measured with JSON.parse). The reader
// must refuse a multi-character token whose FIRST digit is 0, while still
// accepting the bare "0".
const numIdx = src.indexOf('bool JsonGetNumber(const std::string& body');
if (numIdx < 0) {
  fail('JsonGetNumber moved - this check needs updating (P400)');
}
const numBody = src.slice(numIdx, numIdx + 3000);
if (!/'0' == body\[start\]/.test(numBody)) {
  fail('JsonGetNumber does not refuse a leading zero - a malformed body like ' +
       '{"p":012} is read as 12 instead of being rejected (P400)');
}
// It must refuse only MULTI-character tokens starting with 0, not the bare "0".
if (!/stop - start > 1/.test(numBody)) {
  fail('JsonGetNumber leading-zero guard must be scoped to multi-char tokens ' +
       '- refusing the bare "0" would break every zero-valued field (P400)');
}

// --- I. a present field must parse, not silently fall back to a default -----
// P401: /api/portmap read `proto` via JsonGetString and treated every false
// return as "field absent", keeping the default "tcp"; the two binding routes
// did the same for the optional `hostname` (stored empty, answered 200).
// JsonGetString also returns false for a PRESENT non-string, malformed escape
// or duplicate key, so presence must be probed through the string-aware scanner
// and a present-but-unparseable field must be refused.
const flat = src.replace(/\s+/g, ' ');
function mustHave(label, needle, pattern, why) {
  const at = flat.indexOf(needle);
  if (at < 0) {
    fail(`${label} moved - this check needs updating (P401): ${why}`);
  }
  const window = flat.slice(at, at + 500);
  if (!pattern.test(window)) {
    fail(`${label} ${why} (P401)`);
  }
  return window;
}
const protoWindow = mustHave(
  '/api/portmap proto presence',
  'FindJsonKeyOutsideStrings(request.body, "\\"proto\\"")',
  /if \(proto_present && !proto_ok\)/, 
  'must refuse a present-but-unparseable proto instead of keeping the "tcp" default');
if (!/invalid proto/.test(protoWindow)) {
  fail('/api/portmap does not answer a distinct "invalid proto" for a present but unparseable proto (P401)');
}
const hostNeedle = 'request.body, "\\"hostname\\"")';
const v4At = flat.indexOf(hostNeedle);
if (v4At < 0) {
  fail('the dhcp v4 hostname presence probe is missing - the optional-hostname ' +
       'silent-drop bug returned (P401)');
}
const v4Window = flat.slice(v4At, v4At + 500);
if (!/if \(v4_host_present && !JsonGetString\(request\.body, "hostname"/.test(v4Window) ||
    !/invalid hostname/.test(v4Window)) {
  fail('dhcp v4 binding route accepts a present-but-unparseable hostname (P401)');
}
const v6At = flat.indexOf(hostNeedle, v4At + 1);
if (v6At < 0) {
  fail('the dhcp v6 hostname presence probe is missing - the optional-hostname ' +
       'silent-drop bug would return on the v6 route (P401)');
}
const v6Window = flat.slice(v6At, v6At + 500);
if (!/if \(v6_host_present && !JsonGetString\(request\.body, "hostname"/.test(v6Window) ||
    !/invalid hostname/.test(v6Window)) {
  fail('dhcp v6 binding route accepts a present-but-unparseable hostname (P401)');
}

// --- J. the autostart colon-gap uses the shared RFC 8259 whitespace helper --
// P402: POST /api/autostart skipped the gap after the colon with a hand-rolled
// loop accepting only SP and TAB, so a pretty-printed {"enabled":\ntrue} (legal
// JSON) was refused with 400 while every other reader goes through
// IsJsonWhitespace. Pin the shared helper call and the absence of the
// SP/TAB-only loop.
const autostartAt = flat.indexOf('POST", "/api/autostart"');
if (autostartAt < 0) {
  fail('POST /api/autostart moved - this check needs updating (P402)');
}
const autostartWindow = flat.slice(autostartAt, autostartAt + 2500);
if (/request\.body\[v\] == ' ' \|\| request\.body\[v\] == '\\t'/.test(autostartWindow)) {
  fail('autostart colon gap uses a hand-rolled SP/TAB loop instead of ' +
       'IsJsonWhitespace - a newline/CR after the colon (legal, pretty-printed ' +
       'JSON) is refused (P402)');
}
if (!/while \(v < request\.body\.size\(\) && IsJsonWhitespace\(request\.body\[v\]\)\)/.test(autostartWindow)) {
  fail('autostart colon gap does not skip whitespace through IsJsonWhitespace (P402)');
}
// F1: autostart's hand-rolled "enabled" reader is the only key lookup that
// skipped the duplicate-key refusal. {"enabled":true,"enabled":false} drove the
// setter with true while a last-wins proxy reads false - the exact divergence
// section D forbids. Pin the refusal so the exception cannot come back.
if (!/JsonKeyIsDuplicated\(request\.body,\s*"\\"enabled\\"",\s*key\)/.test(autostartWindow)) {
  fail('autostart does not refuse a duplicated "enabled" key (F1) - it resolves ' +
       '{"enabled":true,"enabled":false} to one value while a last-wins proxy ' +
       'reads another');
}

// --- K. the portmap port pair needs a presence probe too (P411) -----------
// P401 pinned the proto probe; the two numeric port fields right below it had
// the SAME shape: JsonGetNumber returns false for a present non-number AND for
// an absent field, and every false return left the port at 0 and answered
// "ports must be non-zero" - blaming a zero the caller never sent. Presence of
// wan_port / lan_port must be probed through the string-aware scanner and a
// present-but-unparseable value refused with "invalid port".
const portmapAt = flat.indexOf('POST", "/api/portmap"');
if (portmapAt < 0) {
  fail('POST /api/portmap moved - this check needs updating (P411)');
}
const portmapWindow = flat.slice(portmapAt, portmapAt + 8000);
for (const field of ['wan_port', 'lan_port']) {
  if (!portmapWindow.includes('FindJsonKeyOutsideStrings(request.body, "\\"' + field)) {
    fail(`/api/portmap never probes the presence of ${field} - a present ` +
         'non-number is treated as absent and answered "ports must be non-zero" (P411)');
  }
}
if (!/portmap add rejected \(invalid port\)/.test(portmapWindow) ||
    !/Response::Error\(400, "invalid port"\)/.test(portmapWindow)) {
  fail('/api/portmap does not answer a distinct "invalid port" for a present ' +
       'but unparseable port (P411)');
}

// --- L. every required string field probes presence before parsing (P412)
// P401/P411 fixed the optional fields and the port pair; the REQUIRED
// string fields still answered "required" for a PRESENT non-string
// (JsonGetString returns false for that too). Each of the six now probes
// presence syntactically first, then parses; a present-but-unbroken value
// is refused with its grammar token ("invalid ...").
function mustProbePresence(routeNeedle, field, requiredToken, invalidToken, label) {
  const at = flat.indexOf(routeNeedle);
  if (at < 0) fail(`${label} route moved - this check needs updating (P412)`);
  const window = flat.slice(at, at + 9000);
  const probe = 'FindJsonKeyOutsideStrings(request.body, "\\"' + field;
  if (!window.includes(probe)) {
    fail(`${label} never probes ${field} presence - a present non-string ` +
         `answers "${requiredToken}" instead of "${invalidToken}" (P412)`);
  }
  const probeAt = window.indexOf(probe);
  const parseAt = window.indexOf('JsonGetString(request.body, "' + field + '"');
  if (parseAt < 0 || !(probeAt < parseAt)) {
    fail(`${label} parses ${field} before probing its presence (P412)`);
  }
  if (!window.includes(`"${invalidToken}"`) || !window.includes(`"${requiredToken}"`)) {
    fail(`${label} does not keep both "${requiredToken}" and "${invalidToken}" (P412)`);
  }
}
mustProbePresence('POST", "/api/portmap"', 'lan_ip', 'lan_ip required', 'invalid ip address', 'portmap');
mustProbePresence('POST", "/api/bans"', 'kind', 'kind and value required', 'invalid kind', 'bans kind');
mustProbePresence('POST", "/api/bans"', 'value', 'kind and value required', 'invalid value', 'bans value');
mustProbePresence('POST", "/api/ratelimit"', 'mac', 'mac required', 'invalid mac address', 'ratelimit');
mustProbePresence('POST", "/api/dhcp/bindings"', 'mac', 'mac and ip required', 'invalid mac', 'dhcp binding mac');
mustProbePresence('POST", "/api/dhcp/bindings"', 'ip', 'mac and ip required', 'invalid ip address', 'dhcp binding ip');
mustProbePresence('POST", "/api/dhcp6/bindings"', 'duid', 'duid and ip required', 'invalid duid', 'dhcp6 binding duid');
mustProbePresence('POST", "/api/dhcp6/bindings"', 'ip', 'duid and ip required', 'invalid ip address', 'dhcp6 binding ip');

console.log(`OK ${NAME} (both readers scan outside strings; escapes skipped; ` +
            'no raw presence probe left; duplicate keys refused; a literal ' +
            'counts as a key only when a colon follows it; only top-level ' +
            'members match)');
