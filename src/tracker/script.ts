/**
 * The browser tracker, served at `/script.js`. Plain JavaScript in a string so it
 * needs no build step and cannot drift from what is served.
 *
 * It sets no cookies and writes nothing to storage. Config is read from the
 * <script> tag: data-api, data-auto, data-outbound, data-downloads,
 * data-engagement ("false" turns off time-on-page), data-localhost,
 * data-vitals ("true" reports Core Web Vitals once per page load),
 * data-hash ("true" counts `#/route` changes, for hash routers).
 *
 * Exposes `window.tallymark.track(name, props?, value?)` and `.pageview()`.
 * Elements with `data-tally="Name"` send that event on click (forms: on submit); extra props are
 * `data-tally-*` attributes (`data-tally-plan="pro"` sends `{ plan: "pro" }`).
 *
 * Time on page: engaged time (tab visible) and the deepest scroll position are
 * sent as a cumulative `engagement` beacon when the page is hidden, left, or
 * replaced by a single-page-app navigation. The server keeps the largest value.
 */
const SOURCE = `(function () {
  var s = document.currentScript
  if (!s) return
  var d = s.dataset
  // Default: wherever this script was served from, so a mounted prefix just works.
  var api = (d.api || s.src.replace(/\\/script\\.js.*$/, '')).replace(/\\/$/, '')
  var endpoint = api + '/collect'
  var last = ''
  var ref = document.referrer
  var cur = ''
  var engaged = 0
  var since = 0
  var sent = 0
  var maxScroll = 0
  var hashed = d.hash === 'true'

  // The path part of where we are. With a hash router, a #/route is part of it; #anchors are not.
  var route = () => location.pathname + (hashed && !location.hash.indexOf('#/') ? location.hash.split('?')[0] : '')
  var key = () => route() + location.search

  // The URL to report. The server drops fragments, so a #/route is moved into the path.
  var here = () => {
    var h = hashed ? location.hash : ''
    if (h.indexOf('#/')) return location.href
    var base = location.href.split(/[?#]/)[0].replace(/\\/$/, '')
    var q = location.search.slice(1)
    return base + h.slice(1) + (q ? (h.indexOf('?') < 0 ? '?' : '&') + q : '')
  }

  function skip() {
    // Exact loopback names only: localhost, 127.0.0.1 and ::1. Not localhost.com.
    if (d.localhost !== 'true' && /^(localhost|127(?:\\.\\d{1,3}){3}|\\[?::1\\]?)$/.test(location.hostname)) return true
    if (navigator.webdriver) return true
    try { return localStorage.getItem('tallymark_ignore') === 'true' } catch (e) { return false }
  }

  function send(body) {
    if (skip()) return
    body.w = window.innerWidth
    var payload = JSON.stringify(body)
    // text/plain keeps this a "simple" CORS request, so there is no preflight.
    try {
      if (navigator.sendBeacon && navigator.sendBeacon(endpoint, new Blob([payload], { type: 'text/plain' }))) return
    } catch (e) {}
    fetch(endpoint, { method: 'POST', body: payload, headers: { 'content-type': 'text/plain' }, keepalive: true }).catch(function () {})
  }

  function visible() { return document.visibilityState !== 'hidden' }

  function scrolled() {
    var el = document.documentElement
    var room = el.scrollHeight - window.innerHeight
    var pct = room > 0 ? Math.round(((window.pageYOffset || el.scrollTop || 0) / room) * 100) : 100
    if (pct > maxScroll) maxScroll = Math.min(100, pct)
  }

  // Cumulative engaged time for the page being left. Sent again only if it grew.
  // Close the open interval first: a page restored from the back-forward cache
  // must not count the time it spent frozen.
  function report() {
    if (d.engagement === 'false' || !cur) return
    if (since) {
      engaged += Date.now() - since
      since = 0
    }
    if (engaged < 1 || engaged === sent) return
    sent = engaged
    send({ name: 'engagement', url: cur, d: engaged, s: maxScroll })
  }

  var t = {
    pageview: () => {
      var path = key()
      if (path === last) return
      report()
      last = path
      cur = here()
      engaged = 0
      sent = 0
      maxScroll = 0
      since = visible() ? Date.now() : 0
      scrolled()
      send({ url: cur, referrer: ref || undefined })
      // The next page was reached from this one. Same-site referrers are dropped server-side.
      ref = cur
    },
    track: (name, props, value) => {
      send({ name: name, url: here(), props: props, value: value })
    }
  }
  window.tallymark = t

  // Web Vitals of the page load, sent once. Skipped in a background tab, which paints late.
  var flush
  var PO = window.PerformanceObserver
  if (d.vitals === 'true' && PO && visible()) {
    var url = here()
    var v = {}
    var obs = []
    var burst = 0
    var first = 0
    var prev = 0
    var watch = (type, fn) => {
      try {
        var o = new PO((list) => list.getEntries().forEach(fn))
        o.observe({ type: type, buffered: true, durationThreshold: 40 })
        obs.push([o, fn])
      } catch (e) {}
    }
    watch('largest-contentful-paint', (e) => { v.lcp = e.startTime })
    watch('paint', (e) => { if (e.name === 'first-contentful-paint') v.fcp = e.startTime })
    // A page that never shifts scores 0. Leaving it out would average only the bad loads.
    if (String(PO.supportedEntryTypes).indexOf('layout-shift') >= 0) v.cls = 0
    // CLS is the worst burst of shifts: under 1s apart, at most 5s long.
    watch('layout-shift', (e) => {
      if (e.hadRecentInput) return
      var t = e.startTime
      if (t - prev > 1000 || t - first > 5000) {
        burst = 0
        first = t
      }
      prev = t
      burst += e.value
      v.cls = Math.max(v.cls || 0, burst)
    })
    watch('event', (e) => { if (e.interactionId) v.inp = Math.max(v.inp || 0, e.duration) })
    var nav = window.performance && performance.getEntriesByType('navigation')[0]
    if (nav) v.ttfb = nav.responseStart
    flush = () => {
      flush = 0
      obs.forEach((p) => {
        p[0].takeRecords().forEach(p[1])
        p[0].disconnect()
      })
      if (Object.keys(v).length) send({ name: 'web-vitals', url: url, props: v })
    }
  }

  function leave() {
    report()
    if (flush) flush()
  }

  document.addEventListener('visibilitychange', function () {
    if (visible()) since = Date.now()
    else leave()
  })
  addEventListener('pagehide', leave)
  addEventListener('pageshow', function (e) {
    // The first pageshow is the load itself. Only a page restored from the
    // back-forward cache needs the clock started again.
    if (e && e.persisted && visible()) since = Date.now()
  })
  addEventListener('scroll', scrolled, { passive: true })

  if (d.auto !== 'false') {
    // Single-page apps change the URL without a page load. A replaceState that keeps
    // the path (search-as-you-type, filters) updates the page; it is not a new view.
    var wrap = function (fn, replaces) {
      return function () {
        var path = route()
        var before = key()
        var r = fn.apply(this, arguments)
        if (!replaces || route() !== path) setTimeout(t.pageview, 0)
        // Remember the new query, or the next popstate would look like another page.
        else if (last === before) last = key()
        return r
      }
    }
    if (history.pushState) history.pushState = wrap(history.pushState)
    if (history.replaceState) history.replaceState = wrap(history.replaceState, 1)
    addEventListener('popstate', t.pageview)
    if (hashed) addEventListener('hashchange', t.pageview)
    if (document.prerendering) {
      // Count a prerendered page only when someone actually opens it.
      document.addEventListener('prerenderingchange', t.pageview, { once: true })
    } else if (document.visibilityState === 'prerender') {
      document.addEventListener('visibilitychange', t.pageview, { once: true })
    } else {
      t.pageview()
    }
  }

  function tagged(el) {
    var name = el && el.getAttribute('data-tally')
    if (!name) return
    var props = {}
    for (var i = 0; i < el.attributes.length; i++) {
      var a = el.attributes[i]
      if (a.name.indexOf('data-tally-') === 0) props[a.name.slice(11)] = a.value
    }
    t.track(name, props)
  }

  function clicked(e) {
    var find = (q) => e.target && e.target.closest && e.target.closest(q)
    // auxclick is also the right button; only the middle one on a link does anything.
    if (e.type === 'auxclick' && (e.button !== 1 || !find('a'))) return
    var tag = find('[data-tally]')
    // A form is counted when it is submitted, not when someone clicks into a field.
    if (tag && tag.tagName !== 'FORM') tagged(tag)
    var el = find('a')
    // A tagged link has already been counted under its own name.
    if (!el || !el.href || (el === tag && el.getAttribute('data-tally'))) return
    if (d.downloads === 'true' && /\\.(pdf|zip|gz|dmg|exe|msi|pkg|csv|xlsx?|docx?|pptx?|mp[34]|mov)$/i.test(el.pathname)) {
      t.track('download', { file: el.pathname })
    } else if (d.outbound === 'true' && el.hostname && el.hostname !== location.hostname) {
      t.track('outbound', { url: el.href.split(/[?#]/)[0] })
    }
  }
  document.addEventListener('click', clicked)
  document.addEventListener('auxclick', clicked)
  // Capture phase, so a handler that stops propagation does not hide the submit.
  document.addEventListener('submit', function (e) {
    if (e.target && e.target.tagName === 'FORM') tagged(e.target)
  }, true)
})()
`

/** What is served. Comments and indentation help whoever reads the source, not the visitor. */
export const TRACKER = SOURCE.replace(/^ *\/\/.*\n/gm, '').replace(/^ +/gm, '')
