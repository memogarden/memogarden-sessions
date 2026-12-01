const { app, BrowserWindow, WebContentsView } = require('electron');
const PROBE_DIR = __dirname;
app.setPath('userData', require('path').join(PROBE_DIR, 'profile'));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 800, height: 600 });
  const view = new WebContentsView({ webPreferences: { partition: 'persist:probe' } });
  win.contentView.addChildView(view);
  view.setBounds({ x: 0, y: 0, width: 800, height: 600 });
  const wc = view.webContents;
  try { await wc.loadURL('http://127.0.0.1:18743/page.html'); } catch (e) { console.log('LOADFAIL-part:', String(e.message || e).slice(0, 100)); }
  await new Promise((r) => setTimeout(r, 300));
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'a' });
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'a' });
  wc.sendInputEvent({ type: 'mouseDown', x: 10, y: 10, button: 'left', clickCount: 1 });
  wc.sendInputEvent({ type: 'mouseUp', x: 10, y: 10, button: 'left', clickCount: 1 });
  await new Promise((r) => setTimeout(r, 500));
  console.log('PARTPROBE:', JSON.stringify(await wc.executeJavaScript('({k: window.__k||0, p: window.__p||0})')));
  app.exit(0);
});
