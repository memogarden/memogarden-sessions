// Bisect probe: deltas between plain Electron (input delivers on show:false)
// and Terrarium (input drops). argv flags pick which delta to apply:
//   --bisect=ax     app.setAccessibilitySupportEnabled(true)
//   --bisect=sbx    view webPreferences sandbox+contextIsolation+partition
//   --bisect=all    both
const { app, BrowserWindow, WebContentsView } = require('electron');
const want = (f) => process.argv.includes('--bisect=' + f) || process.argv.includes('--bisect=all');

app.whenReady().then(() => {
  if (want('ax')) app.setAccessibilitySupportEnabled(true);
  const win = new BrowserWindow({ show: false, width: 800, height: 600 });
  const prefs = want('sbx')
    ? { sandbox: true, contextIsolation: true, nodeIntegration: false, partition: 'persist:main' }
    : { backgroundThrottling: false };
  const view = new WebContentsView({ webPreferences: prefs });
  win.contentView.addChildView(view);
  view.setBounds({ x: 0, y: 0, width: 800, height: 600 });
  const wc = view.webContents;
  wc.loadURL('file:///' + require('path').join(__dirname, 'page.html')).then(() => {
    setTimeout(() => {
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'a' });
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'a' });
      wc.sendInputEvent({ type: 'mouseDown', x: 10, y: 10, button: 'left', clickCount: 1 });
      wc.sendInputEvent({ type: 'mouseUp', x: 10, y: 10, button: 'left', clickCount: 1 });
      setTimeout(async () => {
        const r = await wc.executeJavaScript(
          '({k: window.__k||0, p: window.__p||0, vis: document.visibilityState})');
        console.log('PROBE-BISECT:', JSON.stringify(r));
        app.exit(0);
      }, 500);
    }, 400);
  });
});
