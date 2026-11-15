// Applies per-tab control state as tab-group colors:
//   agent    -> group "MG agent"   (green)
//   request  -> group "MG request" (yellow, blinking)
//   operator -> ungrouped (no decoration)
const AGENT_GROUP = 'MG agent';
const REQUEST_GROUP = 'MG request';

async function groupOf(title) {
  const groups = await chrome.tabGroups.query({ title });
  return groups.length ? groups[0].id : null;
}

async function moveToGroup(tabId, title, color) {
  let groupId = await groupOf(title);
  if (groupId == null) {
    groupId = await chrome.tabs.group({ tabIds: [tabId] });
    await chrome.tabGroups.update(groupId, { title, color });
  } else {
    await chrome.tabs.group({ tabIds: [tabId], groupId });
  }
}

async function apply(tabId, state) {
  try {
    if (state === 'agent') {
      await moveToGroup(tabId, AGENT_GROUP, 'green');
    } else if (state === 'request') {
      await moveToGroup(tabId, REQUEST_GROUP, 'yellow');
    } else {
      try { await chrome.tabs.ungroup(tabId); } catch (e) {}
    }
  } catch (e) {}
}

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg && msg.mgControl && sender.tab) {
    apply(sender.tab.id, msg.mgControl);
  }
});

// Blink the pending-request group. Repeated tabGroups.update calls count
// as extension API activity, which also keeps this MV3 service worker
// alive while a request is pending.
setInterval(async () => {
  try {
    const groups = await chrome.tabGroups.query({ title: REQUEST_GROUP });
    if (groups.length) {
      const next = groups[0].color === 'yellow' ? 'grey' : 'yellow';
      await chrome.tabGroups.update(groups[0].id, { color: next });
    }
  } catch (e) {}
}, 550);
