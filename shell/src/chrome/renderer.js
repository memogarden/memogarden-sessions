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
    el.title = t.control === 'agent' ? 'Held by agent (commandeer to take back)'
      : t.control === 'pending' ? 'Agent requesting control (grant via: terrarium grant)'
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

    const x = document.createElement('button');
    x.className = 'x';
    x.textContent = '×';
    x.title = 'Close tab (Ctrl+W)';
    x.onclick = (e) => { e.stopPropagation(); window.terrarium.invoke('close_tab', { id: t.id }); };
    el.appendChild(x);

    tabsEl.appendChild(el);
  }

  const active = state.tabs.find((t) => t.active);
  if (document.activeElement !== omni && active) omni.value = active.url || '';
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
