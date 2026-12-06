(function () {
  'use strict';
  var title = document.getElementById('title');
  var message = document.getElementById('message');
  var paste = document.getElementById('paste');
  var blob = document.getElementById('blob');
  var note = document.getElementById('note');

  function show(t, m) { title.textContent = t; message.textContent = m; }

  // Only standard OAuth error codes become messages. Other values from the URL appear only inside
  // the text to paste, never as a message, and only in the shape the plugin and Teamwork use.
  var ERRORS = {
    access_denied: 'You did not approve access in Teamwork.',
    invalid_request: 'Teamwork rejected the sign-in request.',
    invalid_scope: 'Teamwork rejected the requested access.',
    server_error: 'Teamwork had a problem. Try again in a moment.',
    temporarily_unavailable: 'Teamwork is temporarily unavailable. Try again in a moment.'
  };

  // Teamwork redirects here with ?code=...&state=... (or ?error=...). The first request with
  // the query has already reached the static host; moving the values into the fragment keeps
  // them out of the Referer and of later requests, and lets Back show this page again.
  var source = location.search ? location.search.slice(1) : location.hash.replace(/^#/, '');
  if (location.search) {
    history.replaceState(null, '', location.pathname + '#' + source);
  }
  var params = new URLSearchParams(source);

  var error = params.get('error');
  if (error) {
    var known = Object.prototype.hasOwnProperty.call(ERRORS, error);
    show('Sign-in was not completed', known ? ERRORS[error] : 'Start the sign-in again from the Teamwork for Orca panel in Orca.');
    note.hidden = true;
    return;
  }
  var code = params.get('code');
  var state = params.get('state');
  // state = "<port>.<random>" as the plugin creates it: port of its one-time listener on this
  // computer, 0 = paste only.
  var match = /^(\d{1,5})\.[A-Za-z0-9_-]{20,64}$/.exec(state);
  if (!code || !/^[!-~]{1,2048}$/.test(code) || !match) {
    show('Nothing to do here', 'Start the sign-in from the Teamwork for Orca panel in Orca.');
    note.hidden = true;
    return;
  }

  var payload = new URLSearchParams({ code: code, state: state }).toString();
  blob.value = payload;
  paste.hidden = false;
  document.getElementById('copy').addEventListener('click', function () {
    blob.select();
    if (navigator.clipboard) { navigator.clipboard.writeText(payload).catch(function () {}); }
  });

  // The page cannot see whether the hand-off reached Orca, so after it the text covers both outcomes.
  function afterHandOff() {
    show('Did Orca finish the sign-in?', 'If not, copy the text below and paste it into the Teamwork for Orca panel in Orca. If it did, you can close this page.');
  }

  var port = Number(match[1]);
  if (port < 1024 || port > 65535) {
    show('Almost done', 'Copy the text below and paste it into the Teamwork for Orca panel in Orca.');
  } else if (history.state && history.state.sent) {
    // The hand-off was tried once. Do not loop: going Back after a refused connection
    // would otherwise send the browser to the same dead address again.
    afterHandOff();
  } else {
    // Back restores this page from the back/forward cache without running the script again.
    window.addEventListener('pageshow', function (event) {
      if (event.persisted) { afterHandOff(); }
    });
    show('Returning to Orca...', 'Your browser will pass the sign-in to Orca on this computer.');
    history.replaceState({ sent: true }, '', location.pathname + location.hash);
    setTimeout(function () {
      location.assign('http://127.0.0.1:' + port + '/callback?' + payload);
    }, 400);
    // WebKit stays on this page when the connection is refused, without an error page.
    setTimeout(afterHandOff, 3000);
  }
})();
