'use strict';
// lib/http.js - the one way this project downloads a source list.
//
//   get(url, { headers, maxBytes, timeoutMs, deadlineMs, maxRedirects, allowHttp })
//     -> { status: 200|304, headers, body }
//
// - HTTPS only. A plain http: URL is refused, and so is a redirect from https
//   to http (a downgrade lets anyone on the path rewrite the list). allowHttp
//   is for the tests, which serve from 127.0.0.1; production never sets it.
// - Redirects are followed up to maxRedirects, and a relative Location is
//   resolved against the URL that sent it (before, "Location: /new" was passed
//   on as it was and failed with "Invalid URL").
// - The body is read in a stream and cut off at maxBytes (also when the server
//   announces more in Content-Length): a hostile or broken source cannot fill
//   the memory of the runner or the Pi.
// - Conditional headers (ETag) go only to the first URL, never to a redirect target.
// - Besides the idle timeout there is a deadline for the whole download, so a
//   source that trickles bytes cannot hold the update for ever.

const https = require('https');
const http  = require('http');

const DEFAULTS = { maxBytes: 64 * 1024 * 1024, timeoutMs: 20000, deadlineMs: 120000, maxRedirects: 5 };

// nextUrl - where a redirect points; throws for a downgrade or a non-http(s) target
function nextUrl(current, location, allowHttp = false) {
  const target = new URL(location, current); // relative locations resolve against `current`
  if (target.protocol !== 'https:' && !(allowHttp && target.protocol === 'http:'))
    throw new Error(`refused redirect to ${target.protocol}//${target.host} (https only)`);
  if (target.username || target.password) throw new Error('refused redirect to a URL with credentials');
  return target;
}

function get(urlStr, opts = {}, hops = 0) {
  const o = { ...DEFAULTS, headers: {}, allowHttp: false, ...opts };
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(urlStr);
      if (u.protocol !== 'https:' && !(o.allowHttp && u.protocol === 'http:')) throw new Error(`refused ${u.protocol}// URL (https only): ${urlStr}`);
    } catch (e) { return reject(e); }
    if (hops > o.maxRedirects) return reject(new Error('Too many redirects'));

    const mod = u.protocol === 'https:' ? https : http;
    let done = false;
    const finish = (fn, v) => { if (!done) { done = true; clearTimeout(deadline); fn(v); } };
    const req = mod.get(
      { hostname: u.hostname, port: u.port || undefined, path: u.pathname + u.search,
        headers: { 'User-Agent': 'dns-blocklist-builder/2.1', 'Accept-Encoding': 'identity', ...(hops === 0 ? o.headers : {}) },
        timeout: o.timeoutMs },
      res => {
        const code = res.statusCode;
        if (code >= 300 && code < 400 && res.headers.location) {
          res.resume();
          let next;
          try { next = nextUrl(u, res.headers.location, o.allowHttp); } catch (e) { return finish(reject, e); }
          return get(next.href, opts, hops + 1).then(r => finish(resolve, r), e => finish(reject, e));
        }
        if (code === 304) { res.resume(); return finish(resolve, { status: 304, headers: res.headers, body: '' }); }
        if (code !== 200) {
          res.resume();
          const err = new Error(`HTTP ${code} for ${urlStr}`);
          err.status = code;
          return finish(reject, err);
        }
        const announced = Number(res.headers['content-length']);
        if (announced > o.maxBytes) { finish(reject, new Error(`too large: ${announced} bytes announced, limit ${o.maxBytes}`)); return res.destroy(); }
        const chunks = []; let size = 0;
        res.on('data', c => {
          size += c.length;
          if (size > o.maxBytes) { finish(reject, new Error(`too large: more than ${o.maxBytes} bytes`)); return res.destroy(); }
          chunks.push(c);
        });
        res.on('end', () => finish(resolve, { status: 200, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', e => finish(reject, e));
        res.on('aborted', () => finish(reject, new Error('connection cut during download')));
      }
    );
    const deadline = setTimeout(() => { req.destroy(); finish(reject, new Error(`Deadline of ${o.deadlineMs} ms exceeded: ${urlStr}`)); }, o.deadlineMs);
    req.on('error', e => finish(reject, e));
    req.on('timeout', () => { req.destroy(); finish(reject, new Error(`Timeout: ${urlStr}`)); });
  });
}

module.exports = { get, nextUrl, DEFAULTS };
