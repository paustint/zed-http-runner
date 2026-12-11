// Validation of a pasted curl command line (already split into words).
//
// Only options in the table below are accepted. They cover what browsers'
// "Copy as cURL" emits plus the common hand-written ones. Options that
// redirect curl's output are dropped (the response is shown in the editor
// instead); options that write files, read config, chain extra transfers or
// read local files into the request are refused (file reads can be allowed
// with ZED_HTTP_ALLOW_FILE_READS=1). An unknown option is refused rather than
// guessed at, because whether it takes a value changes how the rest of the
// line is read.

// [long names, short letter or '', takes value, policy]
// Policies: pass, method, head, get, url, location, maxtime, quiet (drop
// silently), output (drop with a note), proto (drop with a note: zed-http
// enforces http/https), reject:<reason>, and the file-reading checks
// data, urlencode, form, header, cookie, urlquery, upload.
const TABLE = [
  // request shape
  [['request'], 'X', true, 'method'],
  [['head'], 'I', false, 'head'],
  [['get'], 'G', false, 'get'],
  [['url'], '', true, 'url'],
  [['header'], 'H', true, 'header'],
  [['proxy-header'], '', true, 'header'],
  [['user-agent'], 'A', true, 'pass'],
  [['referer'], 'e', true, 'pass'],
  [['cookie'], 'b', true, 'cookie'],
  [['data', 'data-ascii', 'data-binary', 'json'], 'd', true, 'data'],
  [['data-raw'], '', true, 'pass'],
  [['data-urlencode'], '', true, 'urlencode'],
  [['form'], 'F', true, 'form'],
  [['form-string'], '', true, 'pass'],
  [['form-escape'], '', false, 'pass'],
  [['url-query'], '', true, 'urlquery'],
  [['path-as-is'], '', false, 'pass'],
  [['globoff'], 'g', false, 'pass'],
  [['request-target'], '', true, 'pass'],
  [['compressed', 'tr-encoding', 'raw', 'ignore-content-length'], '', false, 'pass'],
  // auth
  [['user'], 'u', true, 'pass'],
  [['proxy-user'], 'U', true, 'pass'],
  [['basic', 'digest', 'sasl-ir'], '', false, 'pass'],
  [['oauth2-bearer', 'aws-sigv4', 'login-options', 'sasl-authzid'], '', true, 'pass'],
  [['disallow-username-in-url'], '', false, 'pass'],
  // redirects, timeouts, retries
  [['location', 'location-trusted'], 'L', false, 'location'],
  [['max-redirs'], '', true, 'maxredirs'],
  [['connect-timeout', 'expect100-timeout', 'retry', 'retry-delay', 'retry-max-time', 'keepalive-time', 'happy-eyeballs-timeout-ms'], '', true, 'pass'],
  [['max-time'], 'm', true, 'maxtime'],
  [['post301', 'post302', 'post303', 'retry-all-errors', 'retry-connrefused', 'no-keepalive', 'tcp-nodelay', 'tcp-fastopen', 'no-buffer', 'junk-session-cookies', 'fail', 'fail-with-body', 'fail-early'], '', false, 'pass'],
  [['no-buffer'], 'N', false, 'pass'],
  [['junk-session-cookies'], 'j', false, 'pass'],
  [['fail'], 'f', false, 'pass'],
  // protocol versions and TLS
  [['http1.0'], '0', false, 'pass'],
  [['http0.9', 'http1.1', 'http2', 'http2-prior-knowledge', 'http3', 'http3-only', 'tlsv1.0', 'tlsv1.1', 'tlsv1.2', 'tlsv1.3', 'ssl', 'ssl-reqd', 'ssl-allow-beast', 'ssl-no-revoke', 'ssl-revoke-best-effort', 'false-start', 'cert-status', 'no-alpn', 'no-npn', 'no-sessionid', 'proxy-insecure', 'proxytunnel', 'doh-insecure', 'suppress-connect-headers', 'haproxy-protocol', 'mptcp', 'ca-native', 'proxy-ca-native'], '', false, 'pass'],
  [['insecure'], 'k', false, 'pass'],
  [['tlsv1'], '1', false, 'pass'],
  [['ipv4'], '4', false, 'pass'],
  [['ipv6'], '6', false, 'pass'],
  [['proxytunnel'], 'p', false, 'pass'],
  [['cert-type', 'key-type', 'pass', 'ciphers', 'tls13-ciphers', 'curves', 'tls-max', 'proxy-cert-type', 'proxy-key-type', 'proxy-pass', 'proxy-ciphers', 'proxy-tls13-ciphers'], '', true, 'pass'],
  // Certificates and keys are local files; a client certificate also
  // identifies you to whatever host the pasted command names.
  [['cacert', 'capath', 'crlfile', 'key', 'proxy-cacert', 'proxy-capath', 'proxy-cert', 'proxy-key'], '', true, 'tlsfile'],
  [['cert'], 'E', true, 'tlsfile'],
  [['pinnedpubkey', 'proxy-pinnedpubkey'], '', true, 'pinned'],
  // connection routing
  [['proxy'], 'x', true, 'proxy'],
  [['noproxy', 'resolve', 'connect-to', 'interface', 'local-port', 'dns-servers', 'dns-interface', 'dns-ipv4-addr', 'dns-ipv6-addr', 'limit-rate', 'haproxy-clientip', 'ip-tos', 'vlan-priority'], '', true, 'pass'],
  [['proxy-basic', 'proxy-digest'], '', false, 'pass'],
  [['max-filesize'], '', true, 'maxfilesize'],
  [['range'], 'r', true, 'pass'],
  [['time-cond'], 'z', true, 'timecond'],
  [['speed-limit'], 'Y', true, 'pass'],
  [['speed-time'], 'y', true, 'pass'],
  // output: zed-http owns it
  [['silent'], 's', false, 'quiet'],
  [['show-error'], 'S', false, 'quiet'],
  [['verbose'], 'v', false, 'quiet'],
  [['include', 'show-headers'], 'i', false, 'quiet'],
  [['progress-bar'], '#', false, 'quiet'],
  [['no-progress-meter', 'styled-output', 'trace-time', 'trace-ids', 'xattr', 'clobber', 'no-clobber', 'create-dirs', 'remote-name-all', 'remote-header-name'], '', false, 'quiet'],
  [['disable'], 'q', false, 'quiet'],
  [['remote-time'], 'R', false, 'quiet'],
  [['remote-header-name'], 'J', false, 'quiet'],
  [['output'], 'o', true, 'output'],
  [['dump-header'], 'D', true, 'output'],
  [['write-out'], 'w', true, 'output'],
  [['output-dir'], '', true, 'output'],
  [['remote-name'], 'O', false, 'output'],
  [['continue-at'], 'C', true, 'output'],
  [['proto', 'proto-redir', 'proto-default'], '', true, 'proto'],
  // refused
  [['ntlm', 'ntlm-wb', 'negotiate', 'proxy-ntlm', 'proxy-negotiate', 'ssl-auto-client-cert', 'anyauth', 'proxy-anyauth'], '', false, 'reject:sends your system (Kerberos/NTLM/OS) credentials, or runs a helper program'],
  [['delegation', 'service-name', 'proxy-service-name', 'socks5-gssapi-service'], '', true, 'reject:configures Kerberos credential use'],
  // SOCKS5 proxies may authenticate with GSS-API (Kerberos) by default.
  [['socks4', 'socks4a', 'socks5', 'socks5-hostname', 'preproxy'], '', true, 'reject:uses a SOCKS proxy (which may send Kerberos credentials)'],
  [['doh-url'], '', true, 'reject:sends an extra DNS request to another URL'],
  [['unix-socket', 'abstract-unix-socket'], '', true, 'reject:talks to a local socket (e.g. the Docker daemon)'],
  [['config'], 'K', true, 'reject:reads options from a file'],
  [['cookie-jar'], 'c', true, 'reject:writes a file'],
  [['libcurl', 'trace', 'trace-ascii', 'stderr', 'etag-save', 'hsts', 'alt-svc', 'ssl-sessions'], '', true, 'reject:writes a file'],
  [['etag-compare', 'netrc-file'], '', true, 'reject:reads a local file'],
  [['netrc-optional'], '', false, 'reject:reads ~/.netrc'],
  [['netrc'], 'n', false, 'reject:reads ~/.netrc'],
  [['upload-file'], 'T', true, 'upload'],
  [['next'], ':', false, 'reject:would send more than one request'],
  [['parallel', 'parallel-immediate'], 'Z', false, 'reject:would send more than one request'],
  [['parallel-max'], '', true, 'reject:would send more than one request'],
  [['variable'], '', true, 'reject:can read environment variables and files'],
  [['manual'], 'M', false, 'reject:is not a request'],
  [['help'], 'h', true, 'reject:is not a request'],
  [['version'], 'V', false, 'reject:is not a request'],
];

const BY_LONG = new Map();
const BY_SHORT = new Map();
for (const [longs, short, arg, policy] of TABLE) {
  for (const long of longs) {
    if (!BY_LONG.has(long)) BY_LONG.set(long, { name: `--${long}`, arg, policy });
  }
  if (short) BY_SHORT.set(short, { name: `-${short}`, arg, policy, long: `--${longs[0]}` });
}

const DATE_LIKE = new RegExp(
  '^(' +
    // Wed, 01 Jan 2025 00:00:00 GMT (RFC 1123/850-ish)
    String.raw`((Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,? )?(0?[1-9]|[12]\d|3[01])[ -](Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[ -]\d{2,4}( \d{2}:\d{2}(:\d{2})?)?( ?(GMT|UTC|[+-]\d{4}))?` +
    '|' +
    // 20250101 / 2025-01-01 [12:00:00]
    String.raw`(19|20)\d\d-?(0[1-9]|1[0-2])-?(0[1-9]|[12]\d|3[01])([ T]\d{2}:\d{2}(:\d{2})?)?( ?(GMT|UTC|Z|[+-]\d{2}:?\d{2}))?` +
  ')$',
  'i',
);

const FILE_READ_CHECKS = {
  data: (v) => v.startsWith('@'),
  urlencode: (v) => /^[^=@]*@/.test(v),
  urlquery: (v) => /^\+?[^=@]*@/.test(v),
  // name=@file, name=<file, and ;headers=@file / ;headers=<file part headers
  // (curl skips any whitespace, newlines included, around these parameters)
  form: (v) => /^[^=]*=\s*[@<]/.test(v) || /headers\s*=\s*"?\s*[@<]/i.test(v),
  tlsfile: () => true,
  pinned: (v) => !/^sha256\/\//.test(v),
  // curl reads the value as a date first, and as a file only if that fails.
  // Only unambiguous dates pass (JavaScript's Date.parse accepts "/tmp/x-1").
  timecond: (v) => !DATE_LIKE.test(v.replace(/^[-+=]/, '')),
  header: (v) => v.startsWith('@'),
  // curl reads a file for "@path" (even with "=" in it) or for any value without "=".
  // (-b '' only switches the cookie engine on)
  cookie: (v) => v !== '' && (v.startsWith('@') || !v.includes('=')),
  upload: () => true,
};

/**
 * @param {string[]} words  words after `curl`
 * @param {{ allowFileReads?: boolean }} [options]
 */
export function parseCurlArgs(words, options = {}) {
  // Kept as whole {flag, value} entries until the end, so removing an option
  // can never shift a value into an option's place.
  const entries = [];
  const urls = [];
  const warnings = [];
  const errors = [];
  let method = null;
  let head = false;
  let get = false;
  let hasData = false;
  let hasForm = false;
  let hasUpload = false;
  let maxTime = null;
  let maxFilesize = null;
  let followsRedirects = false;

  const handle = (spec, shown, value) => {
    const policy = spec.policy;
    if (policy.startsWith('reject:')) {
      errors.push(`curl option ${shown} is not supported: it ${policy.slice(7)}`);
      return;
    }
    if (policy in FILE_READ_CHECKS && FILE_READ_CHECKS[policy](value ?? '')) {
      if (!options.allowFileReads) {
        errors.push(
          `curl option ${shown} ${JSON.stringify(truncate(value ?? '', 40))} would read a local file; ` +
            'set ZED_HTTP_ALLOW_FILE_READS=1 to allow that',
        );
        return;
      }
    }
    switch (policy) {
      case 'quiet':
        return;
      case 'output':
        warnings.push(`ignored ${shown}${value !== undefined ? ` ${truncate(value, 40)}` : ''}: the response is shown here instead`);
        return;
      case 'proto':
        warnings.push(`ignored ${shown}: zed-http only allows http and https`);
        return;
      case 'url':
        urls.push(value);
        return;
      case 'method':
        method = value;
        break;
      // --no-head, --no-get, --no-location switch the behaviour off again.
      case 'head':
        head = !spec.negated;
        break;
      case 'get':
        get = !spec.negated;
        break;
      case 'proxy':
        if (/^socks/i.test(value ?? '')) {
          errors.push(`curl option ${shown} ${truncate(value, 40)}: SOCKS proxies are not supported (they may send Kerberos credentials)`);
          return;
        }
        break;
      case 'maxredirs': {
        // -1 means "no limit"; a redirect loop must still end.
        const n = /^\d+$/.test(value ?? '') ? Number(value) : NaN;
        if (!(n >= 0 && n <= 50)) {
          warnings.push(`${shown} ${truncate(value ?? '', 20)} lowered to 50`);
          value = '50';
        }
        break;
      }
      case 'maxfilesize': {
        // The paste may only lower zed-http's cap (curl reads 0 as "no limit");
        // the value is passed on as plain bytes by zed-http itself.
        const bytes = parseSize(value);
        if (!(bytes > 0)) {
          warnings.push(`ignored ${shown} ${truncate(value ?? '', 20)}: not a positive size`);
        } else {
          maxFilesize = bytes;
        }
        return;
      }
      case 'location':
        followsRedirects = !spec.negated;
        break;
      case 'maxtime': {
        // curl treats 0 (and garbage) as "no limit"; then zed-http's own
        // default applies.
        const seconds = /^\d+(\.\d+)?$/.test(value ?? '') ? Number(value) : NaN;
        if (!(seconds > 0)) {
          // An earlier valid -m stays in force.
          warnings.push(`ignored ${shown} ${truncate(value ?? '', 20)}: not a positive number of seconds`);
          return;
        }
        // A pasted command cannot keep a hidden curl alive for days.
        maxTime = Math.min(seconds, MAX_PASTED_MAX_TIME);
        if (seconds > MAX_PASTED_MAX_TIME) {
          warnings.push(`${shown} ${truncate(value, 20)} lowered to ${MAX_PASTED_MAX_TIME} seconds`);
          value = String(MAX_PASTED_MAX_TIME); // what curl gets
        }
        break;
      }
      case 'data':
      case 'urlencode':
        hasData = true;
        break;
      case 'form':
        hasForm = true;
        break;
      case 'upload':
        hasUpload = true;
        break;
      default:
        if (shown === '--data-raw') hasData = true;
        if (shown === '--form-string') hasForm = true;
    }
    entries.push({ flag: spec.canonical ?? shown, value: spec.arg ? value : undefined, policy });
  };

  let i = 0;
  let endOfOptions = false;
  while (i < words.length) {
    const word = words[i++];
    if (endOfOptions || !word.startsWith('-') || word === '-') {
      urls.push(word);
      continue;
    }
    if (word === '--') {
      endOfOptions = true;
      continue;
    }
    if (word.startsWith('--')) {
      let name = word.slice(2);
      let spec = BY_LONG.get(name);
      // Boolean options can be negated with --no-<name>.
      if (!spec && name.startsWith('no-') && !name.startsWith('no-no-')) {
        const base = BY_LONG.get(name.slice(3));
        if (base && !base.arg) spec = { ...base, name: word, negated: true };
      }
      if (!spec) {
        // (curl has no --name=value form either)
        errors.push(`curl option ${word} is not supported by zed-http`);
        continue;
      }
      let value;
      if (spec.arg) {
        if (i >= words.length) {
          errors.push(`curl option ${word} needs a value`);
          break;
        }
        value = words[i++];
      }
      handle({ ...spec, canonical: word }, word, value);
      continue;
    }
    // Short options, possibly bundled: -sSL, -XPOST, -H'…'
    let j = 1;
    while (j < word.length) {
      const letter = word[j];
      const spec = BY_SHORT.get(letter);
      if (!spec) {
        errors.push(`curl option -${letter} (in ${word}) is not supported by zed-http`);
        break;
      }
      if (spec.arg) {
        let value = word.slice(j + 1);
        if (value === '') {
          if (i >= words.length) {
            errors.push(`curl option -${letter} needs a value`);
            break;
          }
          value = words[i++];
        }
        handle({ ...spec, canonical: spec.name }, `-${letter}`, value);
        break;
      }
      handle({ ...spec, canonical: spec.name }, `-${letter}`, undefined);
      j++;
    }
  }

  if (urls.length === 0) errors.push('the curl command has no URL');
  // Newer curl reads `--url @file` as a list of URLs from a file.
  for (const u of urls) if (u.startsWith('@')) errors.push(`URL ${JSON.stringify(truncate(u, 40))} starts with "@"; curl may read it as a file name`);
  if (urls.length > 1) {
    errors.push(`the curl command has ${urls.length} URLs (${urls.map((u) => truncate(u, 30)).join(', ')}); zed-http sends one request at a time`);
  }

  // `-X HEAD` makes curl wait for a body that never comes; send it as
  // --head (unless there is a body to send, where curl reports the conflict).
  let nobody = head;
  const sendsBody = (hasData && !get) || hasForm || hasUpload;
  if (method && method.toUpperCase() === 'HEAD' && !head && !sendsBody) {
    for (let k = entries.length - 1; k >= 0; k--) {
      if (entries[k].policy === 'method') entries.splice(k, 1);
    }
    entries.push({ flag: '--head', policy: 'head' });
    nobody = true;
    method = null;
    warnings.push('sent -X HEAD as --head so curl does not wait for a body');
  }

  let effectiveMethod;
  if (method) effectiveMethod = method.toUpperCase();
  else if (nobody) effectiveMethod = 'HEAD';
  else if (hasUpload) effectiveMethod = 'PUT';
  else if (hasForm) effectiveMethod = 'POST';
  else if (get) effectiveMethod = 'GET';
  else if (hasData) effectiveMethod = 'POST';
  else effectiveMethod = 'GET';

  // The URL goes last, as --url, so a value that starts with "-" can never be
  // read as an option.
  const args = entries.flatMap((e) => (e.value === undefined ? [e.flag] : [e.flag, e.value]));
  if (urls.length === 1) args.push('--url', urls[0]);

  return {
    args,
    url: urls[0],
    method: effectiveMethod,
    warnings,
    errors,
    maxTime,
    maxFilesize,
    // With --head curl writes the headers into the body output: no body.
    nobody,
    followsRedirects,
  };
}

const MAX_PASTED_MAX_TIME = 3600;

/** "500", "10k", "1.5M", "1G" → bytes (NaN if not a size). */
export function parseSize(value) {
  const m = /^(\d+(?:\.\d+)?)([kmg]?)b?$/i.exec(String(value ?? '').trim());
  if (!m) return NaN;
  const unit = { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[m[2].toLowerCase()];
  return Math.floor(Number(m[1]) * unit);
}

function truncate(s, n) {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}
