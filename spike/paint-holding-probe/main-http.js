// Standalone http-page probe: show:false window + http:// page — the one
// configuration never tested standalone (all earlier delivering probes
// used file://, which skips paint holding).
const { app, BrowserWindow, WebContentsView } = require('electron');

const URL_ = 'http://127.0.0.1:18743/page.html';

const PROBE_DIR = __dirname;
app.setPath('userData', require('path').join(PROBE_DIR, 'profile'));
app.whenReady().then(async () => {
  const out = {};
  // H1: window's own webContents
  {
    const win = new BrowserWindow({ show: false, width: 800, height: 600 });
    const wc = win.webContents;
    try { await wc.loadURL(URL_); } catch (e) { console.log('LOADFAIL-own:', String(e.message||e).slice(0,120)); }
    await new Promise((r) => setTimeout(r, 300));
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'a' });
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'a' });
    wc.sendInputEvent({ type: 'mouseDown', x: 10, y: 10, button: 'left', clickCount: 1 });
    wc.sendInputEvent({ type: 'mouseUp', x: 10, y: 10, button: 'left', clickCount: 1 });
    await new Promise((r) => setTimeout(r, 500));
    out.h1_own_wc = await wc.executeJavaScript('({k: window.__k||0, p: window.__p||0, vis: document.visibilityState})');
    win.destroy();
  }
  // H2: WebContentsView child
  {
    const win = new BrowserWindow({ show: false, width: 800, height: 600 });
    const view = new WebContentsView({ webPreferences: { backgroundThrottling: false } });
    win.contentView.addChildView(view);
    view.setBounds({ x: 0, y: 0, width: 800, height: 600 });
    const wc = view.webContents;
    try { await wc.loadURL(URL_); } catch (e) { console.log('LOADFAIL-own:', String(e.message||e).slice(0,120)); }
    await new Promise((r) => setTimeout(r, 300));
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'a' });
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'a' });
    wc.sendInputEvent({ type: 'mouseDown', x: 10, y: 10, button: 'left', clickCount: 1 });
    wc.sendInputEvent({ type: 'mouseUp', x: 10, y: 10, button: 'left', clickCount: 1 });
    await new Promise((r) => setTimeout(r, 500));
    out.h2_view = await wc.executeJavaScript('({k: window.__k||0, p: window.__p||0, vis: document.visibilityState})');
    win.destroy();
  }
  require('fs').writeFileSync(require('path').join(PROBE_DIR, 'result.json'), JSON.stringify(out));
console.log('PROBE-HTTP:', JSON.stringify(out));
  app.exit(0);
});
