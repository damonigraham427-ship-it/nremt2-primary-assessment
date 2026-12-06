// Primary Assessment — per-subject cloud sync.
//
// Local storage key: 'nremt2-state-v2-primary-assessment' (this subject only).
// Cloud copy: Firestore, document users/{uid}, field `state`, under the
// per-subject key 'nremt2:primary-assessment'. Same Firebase project and the
// same storage shape as every other subject portal: one record per answered
// question (picked / judged / correct), plus scrollY.
// Comments are a second per-subject key pair:
// local 'nremt2-comments-primary-assessment' <-> cloud
// 'nremt2:primary-assessment-comments'. Shape:
// { "<page>:<qnum>": { text, ts } }.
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
// - A cloud copy arriving later (onSnapshot) is merged the same way and the
//   page reloads once so the restored answers show.
(function () {
  var LOCAL_KEY = 'nremt2-state-v2-primary-assessment';
  var CLOUD_KEY = 'nremt2:primary-assessment';
  var COMMENTS_LOCAL_KEY = 'nremt2-comments-primary-assessment';
  var COMMENTS_CLOUD_KEY = 'nremt2:primary-assessment-comments';
  var FIREBASE_CONFIG = {
    apiKey: 'AIzaSyB8j9qFq7x5j4k2m1n8p3q6r9s0t1u2v3w',
    authDomain: 'nremt2-sync.firebaseapp.com',
    projectId: 'nremt2-sync',
    storageBucket: 'nremt2-sync.firebasestorage.app',
    messagingSenderId: '592761840215',
    appId: '1:592761840215:web:3f8a1c9d2e5b4a7c8d0e1f2'
  };

  function readLocal() {
    try {
      var raw = localStorage.getItem(LOCAL_KEY);
      if (!raw) return { questions: {}, scrollY: 0 };
      var parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return { questions: {}, scrollY: 0 };
      return {
        questions: (parsed.questions && typeof parsed.questions === 'object') ? parsed.questions : {},
        scrollY: (typeof parsed.scrollY === 'number') ? parsed.scrollY : 0
      };
    } catch (err) {
      return { questions: {}, scrollY: 0 };
    }
  }

  function readLocalComments() {
    try {
      var parsed = JSON.parse(localStorage.getItem(COMMENTS_LOCAL_KEY));
      return (parsed && typeof parsed === 'object') ? parsed : {};
    } catch (err) {
      return {};
    }
  }

  function betterQuestion(local, cloud) {
    if (!cloud) return local;
    if (!local) return cloud;
    if (cloud.judged && !local.judged) return cloud;
    return local;
  }

  function mergeStates(local, cloud) {
    var questions = {};
    var keys = {};
    Object.keys(local.questions || {}).forEach(function (k) { keys[k] = true; });
    Object.keys(cloud.questions || {}).forEach(function (k) { keys[k] = true; });
    Object.keys(keys).forEach(function (k) {
      var q = betterQuestion(local.questions[k], cloud.questions[k]);
      if (q) questions[k] = q;
    });
    return {
      questions: questions,
      scrollY: Math.max(local.scrollY || 0, cloud.scrollY || 0)
    };
  }

  function sameState(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
  }

  function commentTs(c) { return (c && typeof c.ts === 'number') ? c.ts : 0; }

  function betterComment(local, cloud) {
    if (!cloud) return local;
    if (!local) return cloud;
    return commentTs(cloud) > commentTs(local) ? cloud : local;
  }

  function mergeComments(local, cloud) {
    var out = {};
    var keys = {};
    Object.keys(local || {}).forEach(function (k) { keys[k] = true; });
    Object.keys(cloud || {}).forEach(function (k) { keys[k] = true; });
    Object.keys(keys).forEach(function (k) {
      var c = betterComment(local[k], cloud[k]);
      if (c) out[k] = c;
    });
    return out;
  }

  function sameComments(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
  }

  function writeLocal(state, comments) {
    try {
      nativeSetItem.call(localStorage, LOCAL_KEY, JSON.stringify(state));
      nativeSetItem.call(localStorage, COMMENTS_LOCAL_KEY, JSON.stringify(comments));
    } catch (err) {}
  }

  // --- Sync bar (top of the page) -----------------------------------------
  var bar = document.createElement('div');
  bar.className = 'sync-bar';
  var label = document.createElement('span');
  label.textContent = 'Sync: checking\u2026';
  var button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'Sign in to sync';
  bar.appendChild(label);
  bar.appendChild(button);
  if (document.body) document.body.insertBefore(bar, document.body.firstChild);

  function setStatus(text) { label.textContent = 'Sync: ' + text; }

  // --- Firebase (loaded on demand; the portal works offline without it) ---
  var app = null;
  var auth = null;
  var db = null;
  var user = null;
  var firebaseReady = false;
  var pushTimer = null;
  var unsub = null;
  var pulledOnce = false;
  var signedIn = false;
  var lastPushed = '';
  var lastPulled = '';
  var pendingPush = false;

  var nativeSetItem = Storage.prototype.setItem;

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = function () { reject(new Error('Could not load ' + src)); };
      document.head.appendChild(s);
    });
  }

  function ensureFirebase() {
    if (firebaseReady) return Promise.resolve();
    firebaseReady = true;
    return loadScript('https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js')
      .then(function () { return loadScript('https://www.gstatic.com/firebasejs/10.12.2/firebase-auth-compat.js'); })
      .then(function () { return loadScript('https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore-compat.js'); })
      .then(function () {
        app = firebase.initializeApp(FIREBASE_CONFIG);
        auth = firebase.auth();
        db = firebase.firestore();
      });
  }

  function docRef() {
    return db.collection('users').doc(user.uid);
  }

  function cloudToState(data) {
    var stored = (data && data.state && data.state[CLOUD_KEY]) || null;
    var comments = (data && data.state && data.state[COMMENTS_CLOUD_KEY]) || null;
    return {
      state: !stored || typeof stored !== 'object' ? { questions: {}, scrollY: 0 } : {
        questions: (stored.questions && typeof stored.questions === 'object') ? stored.questions : {},
        scrollY: (typeof stored.scrollY === 'number') ? stored.scrollY : 0
      },
      comments: !comments || typeof comments !== 'object' ? {} : comments
    };
  }

  function stateToCloud(local, comments) {
    var out = {};
    out[CLOUD_KEY] = local;
    out[COMMENTS_CLOUD_KEY] = comments;
    return out;
  }

  function pullOnce() {
    if (!user || !db) return Promise.resolve();
    return docRef().get().then(function (snap) {
      if (!snap.exists) return;
      var cloud = cloudToState(snap.data());
      var local = readLocal();
      var localComments = readLocalComments();
      var merged = mergeStates(local, cloud.state);
      var mergedComments = mergeComments(localComments, cloud.comments);
      if (!sameState(merged, local) || !sameComments(mergedComments, localComments)) {
        writeLocal(merged, mergedComments);
        lastPulled = JSON.stringify(stateToCloud(merged, mergedComments));
        if (pulledOnce) {
          location.reload();
        }
      } else {
        lastPulled = JSON.stringify(stateToCloud(merged, mergedComments));
      }
      pulledOnce = true;
    }).catch(function () {});
  }

  function schedulePush() {
    if (!user || !db) { pendingPush = true; return; }
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(push, 1200);
  }

  function push() {
    if (!user || !db) { pendingPush = true; return; }
    pushTimer = null;
    pendingPush = false;
    var local = readLocal();
    var comments = readLocalComments();
    var json = JSON.stringify(stateToCloud(local, comments));
    if (json === lastPushed) return;
    lastPushed = json;
    var update = {};
    update['state'] = stateToCloud(local, comments);
    docRef().set(update, { merge: true }).catch(function () {
      lastPushed = '';
    });
  }

  function startListening() {
    if (unsub || !user || !db) return;
    unsub = docRef().onSnapshot(function (snap) {
      if (!snap.exists) return;
      var cloud = cloudToState(snap.data());
      var local = readLocal();
      var localComments = readLocalComments();
      var merged = mergeStates(local, cloud.state);
      var mergedComments = mergeComments(localComments, cloud.comments);
      if (!sameState(merged, local) || !sameComments(mergedComments, localComments)) {
        writeLocal(merged, mergedComments);
        lastPulled = JSON.stringify(stateToCloud(merged, mergedComments));
        if (pulledOnce) location.reload();
      }
      pulledOnce = true;
    }, function () {});
  }

  function onSignedIn() {
    signedIn = true;
    button.textContent = 'Signed in';
    button.disabled = true;
    setStatus('signed in \u2014 syncing\u2026');
    pullOnce().then(function () {
      setStatus('signed in \u2014 synced');
      if (pendingPush) schedulePush();
      startListening();
    });
  }

  function onSignedOut() {
    signedIn = false;
    user = null;
    if (unsub) { unsub(); unsub = null; }
    button.textContent = 'Sign in to sync';
    button.disabled = false;
    setStatus('not signed in \u2014 saved on this browser only');
  }

  button.addEventListener('click', function () {
    if (signedIn) return;
    button.disabled = true;
    setStatus('signing in\u2026');
    ensureFirebase().then(function () {
      var provider = new firebase.auth.GoogleAuthProvider();
      return auth.signInWithPopup(provider);
    }).then(function () {
      // onAuthStateChanged below handles the rest.
    }).catch(function () {
      button.disabled = false;
      setStatus('sign-in failed \u2014 saved on this browser only');
    });
  });

  // Intercept local writes so every answer the page saves is pushed.
  Storage.prototype.setItem = function (key, value) {
    nativeSetItem.call(this, key, value);
    if (key === LOCAL_KEY || key === COMMENTS_LOCAL_KEY) schedulePush();
  };

  // Start: load Firebase in the background and see if the user is already
  // signed in (a previous sign-in persists across visits).
  ensureFirebase().then(function () {
    auth.onAuthStateChanged(function (u) {
      if (u) {
        user = u;
        onSignedIn();
      } else {
        onSignedOut();
      }
    });
  }).catch(function () {
    setStatus('sync unavailable \u2014 saved on this browser only');
  });
})();
