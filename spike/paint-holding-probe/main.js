const { app, BrowserWindow } = require('electron');

app.whenReady().then(() => {
  const win = new BrowserWindow({ show: false, width: 800, height: 600, webPreferences: { backgroundThrottling: false } });
  const wc = win.webContents;
  const page = 'file:///' + require('path').join(__dirname, 'page.html');
  wc.loadURL(page).then(() => {
    setTimeout(() => {
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'a' });
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'a' });
      wc.sendInputEvent({ type: 'mouseMove', x: 10, y: 10 });
      wc.sendInputEvent({ type: 'mouseDown', x: 10, y: 10, button: 'left', clickCount: 1 });
      wc.sendInputEvent({ type: 'mouseUp', x: 10, y: 10, button: 'left', clickCount: 1 });
      setTimeout(async () => {
        const r = await wc.executeJavaScript(
          '({k: window.__k||0, p: window.__p||0, vis: document.visibilityState, hasFocus: document.hasFocus()})');
        console.log('PROBE:', JSON.stringify(r));
        app.exit(0);
      }, 500);
    }, 400);
  }).catch((e) => { console.log('LOAD FAIL', e); app.exit(1); });
});
