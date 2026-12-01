const { app, BrowserWindow, WebContentsView } = require('electron');

app.whenReady().then(() => {
  const win = new BrowserWindow({ show: false, width: 800, height: 600 });
  const view = new WebContentsView({ webPreferences: { backgroundThrottling: false } });
  win.contentView.addChildView(view);
  view.setBounds({ x: 0, y: 0, width: 800, height: 600 });
  const wc = view.webContents;
  wc.loadURL('file:///' + require('path').join(__dirname, 'page.html')).then(() => {
    setTimeout(() => {
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'a' });
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'a' });
      wc.sendInputEvent({ type: 'mouseMove', x: 10, y: 10 });
      wc.sendInputEvent({ type: 'mouseDown', x: 10, y: 10, button: 'left', clickCount: 1 });
      wc.sendInputEvent({ type: 'mouseUp', x: 10, y: 10, button: 'left', clickCount: 1 });
      setTimeout(async () => {
        const r = await wc.executeJavaScript(
          '({k: window.__k||0, p: window.__p||0, vis: document.visibilityState, hasFocus: document.hasFocus()})');
        console.log('PROBE-VIEW:', JSON.stringify(r));
        app.exit(0);
      }, 500);
    }, 400);
  }).catch((e) => { console.log('LOAD FAIL', e); app.exit(1); });
});
