// Primary Assessment — cloud sync (shared pattern).
// Same Firebase project ('exams-sync') as the master portal.
// Local storage key: 'nremt2-state-v2-primary-assessment' (this subject only).
// Cloud copy: Firestore, document users/{uid}, field 'state', under the
// per-subject key 'nremt2:primary-assessment'.
// Comments are a second per-subject key pair:
// local 'nremt2-comments-primary-assessment' <-> cloud 'nremt2:primary-assessment-comments'.
//
// Behaviour:
// - On load, if the user is signed in, the cloud copy is pulled first and
//   merged into localStorage before the page's own script reads it, so the
//   portal opens with the latest answers from any browser.
// - Every local write is pushed back to the cloud (debounced, 1200 ms) so
//   another browser picks it up on its next load.
// - Merge rule (same as every other subject): a judged answer wins over an
//   unjudged one for the same question; otherwise the local answer wins.
//   Scroll position keeps the larger of local / cloud.
//   Comments merge per entry: the entry with the larger ts wins.
// - If sign-in is not available, or the cloud is unreachable, the portal
//   simply keeps using localStorage, and the sync bar says so.
(function () {
  var LOCAL_KEY = 'nremt2-state-v2-primary-assessment';
  var CLOUD_KEY = 'nremt2:primary-assessment';
  var COMMENTS_LOCAL_KEY = 'nremt2-comments-primary-assessment';
  var COMMENTS_CLOUD_KEY = 'nremt2:primary-assessment-comments';
  var FIREBASE_CONFIG = {
    apiKey: 'AIzaSyBzbTvEvQqGYWPMu8EPQr4SPk_rWZhvsEA',
    authDomain: 'exams-sync.firebaseapp.com',
    projectId: 'exams-sync',
    storageBucket: 'exams-sync.firebasestorage.app',
    messagingSenderId: '365223965791',
    appId: '1:365223965791:web:d4e7f0e3b0bc0f1f8ef9f1b'
  };
  var app = null, db = null, auth = null, uid = null;
  var firebaseReady = false, signedIn = false, userEmail = '';
  var pullDone = false, pushTimer = null;
  function $(id) { return document.getElementById(id); }
  function syncBar() { return $('sync-bar'); }
  function setBar(html) { var b = syncBar(); if (b) b.innerHTML = html; }
  function updateBar() {
    if (!firebaseReady) { setBar('Sync: unavailable — saved on this browser only'); return; }
    if (signedIn) { setBar('Sync: signed in' + (userEmail ? ' as ' + userEmail : '') + ' — cloud sync on <button id="sync-signout" type="button">Sign out</button>'); }
    else { setBar('Sync: not signed in — saved on this browser only <button id="sync-signin" type="button">Sign in to sync</button>'); }
    var si = $('sync-signin'); if (si) si.addEventListener('click', signIn);
    var so = $('sync-signout'); if (so) so.addEventListener('click', signOut);
  }
  function readLocal() {
    try {
      var raw = localStorage.getItem(LOCAL_KEY);
      if (!raw) return { questions: {}, scrollY: 0 };
      var p = JSON.parse(raw);
      if (!p || typeof p !== 'object') return { questions: {}, scrollY: 0 };
      if (!p.questions || typeof p.questions !== 'object') p.questions = {};
      if (typeof p.scrollY !== 'number') p.scrollY = 0;
      return p;
    } catch (e) { return { questions: {}, scrollY: 0 }; }
  }
  function readCommentsLocal() {
    try { var p = JSON.parse(localStorage.getItem(COMMENTS_LOCAL_KEY)); return (p && typeof p === 'object') ? p : {}; }
    catch (e) { return {}; }
  }
  function mergeState(local, cloud) {
    var out = { questions: {}, scrollY: Math.max(local.scrollY || 0, cloud.scrollY || 0) };
    var all = {};
    Object.keys(cloud.questions || {}).forEach(function (k) { all[k] = true; });
    Object.keys(local.questions || {}).forEach(function (k) { all[k] = true; });
    Object.keys(all).forEach(function (k) {
      var l = local.questions[k], c = cloud.questions[k];
      if (l && c) { out.questions[k] = (c.judged && !l.judged) ? c : l; }
      else { out.questions[k] = l || c; }
    });
    return out;
  }
  function mergeComments(local, cloud) {
    var out = {}, all = {};
    Object.keys(cloud || {}).forEach(function (k) { all[k] = true; });
    Object.keys(local || {}).forEach(function (k) { all[k] = true; });
    Object.keys(all).forEach(function (k) {
      var l = local[k], c = cloud[k];
      if (l && c) { out[k] = ((c.ts || 0) > (l.ts || 0)) ? c : l; }
      else { out[k] = l || c; }
    });
    return out;
  }
  function push() {
    if (!firebaseReady || !signedIn || !uid || !db) return;
    try {
      var state = readLocal();
      var comments = readCommentsLocal();
      var data = { state: {} };
      data.state[CLOUD_KEY] = state;
      data.state[COMMENTS_CLOUD_KEY] = comments;
      db.collection('users').doc(uid).set(data, { merge: true });
    } catch (e) { /* push is best-effort */ }
  }
  function schedulePush() {
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(push, 1200);
  }
  function pull() {
    if (!firebaseReady || !signedIn || !uid || !db || pullDone) return;
    pullDone = true;
    db.collection('users').doc(uid).get().then(function (snap) {
      if (!snap.exists) return;
      var data = snap.data() || {};
      var cloudState = (data.state || {})[CLOUD_KEY];
      var cloudComments = (data.state || {})[COMMENTS_CLOUD_KEY];
      var changed = false;
      if (cloudState) {
        var merged = mergeState(readLocal(), cloudState);
        localStorage.setItem(LOCAL_KEY, JSON.stringify(merged));
        changed = true;
      }
      if (cloudComments) {
        var mc = mergeComments(readCommentsLocal(), cloudComments);
        localStorage.setItem(COMMENTS_LOCAL_KEY, JSON.stringify(mc));
        changed = true;
      }
      if (changed && window.location && window.location.reload) window.location.reload();
    }).catch(function () { pullDone = false; });
  }
  function signIn() {
    if (!firebaseReady || !auth) { setBar('Sync: sign-in unavailable — saved on this browser only'); return; }
    var provider = new firebase.auth.GoogleAuthProvider();
    auth.signInWithPopup(provider).catch(function () { setBar('Sync: sign-in failed — saved on this browser only'); });
  }
  function signOut() {
    if (auth) auth.signOut();
  }
  function init() {
    document.addEventListener('DOMContentLoaded', function () {
      if (!syncBar()) {
        var bar = document.createElement('div');
        bar.className = 'sync-bar'; bar.id = 'sync-bar';
        document.body.appendChild(bar);
      }
      updateBar();
    });
    var nativeSetItem = localStorage.setItem.bind(localStorage);
    localStorage.setItem = function (key, value) {
      nativeSetItem(key, value);
      if (key === LOCAL_KEY || key === COMMENTS_LOCAL_KEY) schedulePush();
    };
    if (typeof firebase === 'undefined') { setTimeout(init, 300); return; }
    try {
      if (!firebase.apps || !firebase.apps.length) firebase.initializeApp(FIREBASE_CONFIG);
      app = firebase.app(); db = firebase.firestore(); auth = firebase.auth();
      firebaseReady = true;
      auth.onAuthStateChanged(function (user) {
        if (user) { signedIn = true; uid = user.uid; userEmail = user.email || ''; updateBar(); pull(); }
        else { signedIn = false; uid = null; userEmail = ''; pullDone = false; updateBar(); }
      });
      updateBar();
    } catch (e) { firebaseReady = false; updateBar(); }
  }
  init();
})();
