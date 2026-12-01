// Smoke-fixture content script: a DOM marker the smoke asserts on a live
// http page (extension context alive + injection working). runtime.id is
// only defined inside an extension context — its presence doubles as the
// "this really ran as an extension" proof.
try {
  document.documentElement.setAttribute('data-terrarium-ext', chrome.runtime.id || 'loaded');
} catch {}
