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
      + (t.control === 'pending' ? ' pending-request' : '');
    // mouseover context (native tooltip): control state + the agent's reason
    el.title = t.control === 'agent'
      ? 'Held by agent' + (t.controlReason ? ' — ' + t.controlReason : '') + ' (⬅ takes it back, reason required)'
      : t.control === 'pending'
        ? 'Agent requests control' + (t.controlReason ? ' — ' + t.controlReason : '') + ' (✓ grants, from your side)'
        : '';
    el.onclick = () => window.terrarium.invoke('activate', { id: t.id });

    if (t.favicon) {
      const i = document.createElement('img');
      i.src = t.favicon;
      el.appendChild(i);
    }
    const label = document.createElement('span');
    const tag = t.control === 'agent' ? '🤖 ' : t.control === 'pending' ? '🤖? ' : '';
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

    const x = document.createElement('button');
    x.className = 'x';
    x.textContent = '×';
    x.title = 'Close tab (Ctrl+W)';
    x.onclick = (e) => { e.stopPropagation(); window.terrarium.invoke('close_tab', { id: t.id }); };
    el.appendChild(x);

    tabsEl.appendChild(el);
  }

  const active = state.tabs.find((t) => t.active);
  if (document.activeElement !== omni && active && document.activeElement !== reasonInput) omni.value = active.url || '';
}

// ---- commandeer reason input (inline row; sandboxed renderers have no prompt()) ----
const reasonRow = document.createElement('div');
reasonRow.id = 'reason-row';
reasonRow.style.display = 'none';
const reasonInput = document.createElement('input');
reasonInput.id = 'reason-input';
reasonInput.placeholder = 'Reason for commandeering (Enter = take back, Esc = cancel)';
reasonRow.appendChild(reasonInput);
document.getElementById('toolbar').after(reasonRow);
let commandeerTarget = null;

function openCommandeer(tabId) {
  commandeerTarget = tabId;
  reasonRow.style.display = 'flex';
  reasonInput.value = '';
  reasonInput.focus();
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

function closeReason() {
  commandeerTarget = null;
  reasonRow.style.display = 'none';
  reasonInput.value = '';
}

document.getElementById('newtab').onclick = () => window.terrarium.invoke('new_tab', {});
document.getElementById('back').onclick = () => window.terrarium.invoke('back', {});
document.getElementById('fwd').onclick = () => window.terrarium.invoke('forward', {});
document.getElementById('reload').onclick = () => window.terrarium.invoke('reload', {});

omni.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    window.terrarium.invoke('navigate', { input: omni.value });
    omni.blur();
  } else if (e.key === 'Escape') {
    omni.blur();
  }
});
