// What the bare admin paths answer (src/adminApi.ts). express.static on /admin
// is mounted before anything else could handle them, so it owns both: /admin
// is a 301 to /admin/, and /admin/ serves index.html (the login form when
// signed out). The two `res.redirect('/admin/index.html')` routes mounted after
// it were never reached (since upstream 21008dc) and are removed; this pins the
// behaviour users and the documented `/admin` URL rely on.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startHttpGateway, PASSWORD } from './fixtures/httpGateway.mjs';

test('/admin redirects to /admin/, which serves the login page; nothing redirects to index.html', async (t) => {
  const gw = await startHttpGateway({ ENABLE_ADMIN_UI: 'true', ADMIN_PASSWORD: PASSWORD }, { prefix: 'admin-root-' });
  t.after(gw.stop);

  const bare = await gw.request('GET', '/admin');
  assert.equal(bare.status, 301);
  assert.equal(bare.headers.get('location'), '/admin/');
  const withQuery = await gw.request('GET', '/admin?x=1');
  assert.equal(withQuery.status, 301);
  assert.equal(withQuery.headers.get('location'), '/admin/?x=1');

  for (const url of ['/admin/', '/admin/index.html']) {
    const page = await gw.request('GET', url);
    assert.equal(page.status, 200, url);
    assert.match(page.headers.get('content-type'), /text\/html/, url);
    assert.match(page.text, /id="login-form"/, url);
  }

  // Same once signed in: the page itself switches from login form to the UI.
  assert.equal((await gw.login()).status, 200);
  assert.equal((await gw.request('GET', '/admin/')).status, 200);
  assert.equal((await gw.request('GET', '/admin/no-such-file.html')).status, 404);
});
