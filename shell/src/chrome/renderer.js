'use strict';
// Chrome-UI renderer: draws tab strip + omnibox from pushed state, invokes
// main-process actions. Signaling is deliberately absent — slice 1 has no
// agent, every tab is operator-held, and operator tabs stay pristine
// (RFC-013 §12.2).

const tabsEl = document.getElementById('tabs');
const omni = document.getElementById('omni');
let state = { tabs: [], activeId: null, session: '' };

window.terrarium.state((s) => { state = s; render(); });
window.terrarium.focusOmni(() => omni.focus());

function render() {
  tabsEl.textContent = '';
  for (const t of state.tabs) {
    const el = document.createElement('div');
    el.className = 'tab' + (t.active ? ' active' : '')
      + (t.control === 'agent' ? ' agent-held' : '')
      + (t.control === 'pending' ? ' pending-request' : '')
      + (t.control === 'claimed' ? ' claimed' : '');
    // mouseover context (native tooltip): control state + the agent's reason
    el.title = t.control === 'agent'
      ? 'Held by agent' + (t.controlReason ? ' — ' + t.controlReason : '') + ' (⬅ takes it back, reason required)'
      : t.control === 'pending'
        ? 'Agent requests control' + (t.controlReason ? ' — ' + t.controlReason : '') + ' (✓ grants, from your side)'
        : t.control === 'claimed'
          ? 'Claimed by you — agents cannot request or claim it (📌 releases the claim)'
          : '';
    el.onclick = () => window.terrarium.invoke('activate', { id: t.id });

    if (t.favicon) {
      const i = document.createElement('img');
      i.src = t.favicon;
      el.appendChild(i);
    }
    const label = document.createElement('span');
    const tag = t.control === 'agent' ? '🤖 '
      : t.control === 'pending' ? '🤖? '
      : t.control === 'claimed' ? '📌 ' : '';
    label.textContent = (t.loading ? '⏳ ' : '') + tag + (t.title || 'New tab');
    el.appendChild(label);

    // pending: ✓ grant button — one click hands the tab to the agent
    if (t.control === 'pending') {
      const g = document.createElement('button');
      g.className = 'ctl grant';
      g.textContent = '✓';
      g.title = 'Grant control to the agent';
      g.onclick = (e) => {
        e.stopPropagation();
        window.terrarium.invoke('grant_tab', { id: t.id });
      };
      el.appendChild(g);
    }

    // agent-held: ⬅ commandeer button — opens the inline reason input
    if (t.control === 'agent') {
      const c = document.createElement('button');
      c.className = 'ctl commandeer';
      c.textContent = '⬅';
      c.title = 'Commandeer (take back — reason required)';
      c.onclick = (e) => {
        e.stopPropagation();
        openCommandeer(t.id);
      };
      el.appendChild(c);
    }

    // unclaimed: 📌 claim — pin the tab against agent request/claim
    // (grab-proof). claimed: the same slot toggles to release the claim.
    if (t.control === 'operator' || t.control === 'claimed') {
      const p = document.createElement('button');
      p.className = 'ctl ' + (t.control === 'claimed' ? 'unclaim' : 'claim');
      p.textContent = '📌';
      p.title = t.control === 'claimed'
        ? 'Release the claim — agents may request/claim this tab again'
        : 'Claim this tab — agents can no longer request or claim it';
      p.onclick = (e) => {
        e.stopPropagation();
        window.terrarium.invoke(t.control === 'claimed' ? 'unclaim_tab' : 'claim_tab', { id: t.id });
      };
      el.appendChild(p);
    }

    const x = document.createElement('button');
    x.className = 'x';
    x.textContent = '×';
    x.title = 'Close tab (Ctrl+W)';
    x.onclick = (e) => { e.stopPropagation(); window.terrarium.invoke('close_tab', { id: t.id }); };
    el.appendChild(x);

    tabsEl.appendChild(el);
  }

  const active = state.tabs.find((t) => t.active);
  if (commandeerTarget == null && document.activeElement !== omni && active) omni.value = active.url || '';
}

// ---- commandeer reason input: swaps INTO the omnibox slot ----
// (the chrome UI only owns the top 76px — anything below is covered by the
// page's WebContentsView overlay, so a second row would be invisible.
// Sandboxed renderers have no prompt().)
const reasonInput = document.createElement('input');
reasonInput.id = 'reason-input';
reasonInput.placeholder = 'Reason for commandeering (Enter = take back, Esc = cancel)';
reasonInput.style.display = 'none';
document.getElementById('toolbar').insertBefore(reasonInput, omni);
let commandeerTarget = null;

function openCommandeer(tabId) {
  commandeerTarget = tabId;
  omni.style.display = 'none';
  reasonInput.style.display = '';
  reasonInput.value = '';
  reasonInput.focus();
}

function closeReason() {
  commandeerTarget = null;
  reasonInput.style.display = 'none';
  omni.style.display = '';
  reasonInput.value = '';
}

reasonInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && commandeerTarget != null) {
    const reason = reasonInput.value.trim() || 'operator took back';
    window.terrarium.invoke('commandeer_tab', { id: commandeerTarget, reason });
    closeReason();
  } else if (e.key === 'Escape') {
    closeReason();
  }
});

document.getElementById('newtab').onclick = () => window.terrarium.invoke('new_tab', {});
document.getElementById('back').onclick = () => window.terrarium.invoke('back', {});
document.getElementById('fwd').onclick = () => window.terrarium.invoke('forward', {});
document.getElementById('reload').onclick = () => window.terrarium.invoke('reload', {});

omni.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    let input = omni.value.trim();
    // Ctrl+Enter: www + .com completion (Chromium behavior) — conservative:
    // bare-host-ish text only (no scheme, no spaces); prepend www. if
    // absent, append .com if the host still has no dot.
    if (e.ctrlKey && input && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(input) && !input.includes(' ')) {
      let host = input;
      if (!/^www\./i.test(host)) host = 'www.' + host;
      if (!host.includes('.')) host += '.com';
      input = host;
    }
    window.terrarium.invoke('navigate', { input });
    omni.blur();
  } else if (e.key === 'Escape') {
    omni.blur();
  }
});
