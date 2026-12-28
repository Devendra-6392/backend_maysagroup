const assert = require('node:assert/strict');
const db = require('./config/database');
const createServer = require('./server');
const { randomUUID } = require('node:crypto');

async function test() {
  const server = createServer(db);
  const account = { email: randomUUID() + '@example.com', password: randomUUID() };
  let userId;
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + server.address().port + '/api/auth/';
    async function request(path, status, body, headers = {}) {
      const response = await fetch(url + path, {
        method: body ? 'POST' : 'GET',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body)
      });
      console.log(path, response.status);
      assert.equal(response.status, status);
      const result = await response.json();
      assert(!result.user?.password_hash);
      return { result, headers: response.headers };
    }
    const { result: signup } = await request('signup', 201, account);
    userId = signup.user.id;
    await request('signup', 409, account);
    await request('login', 401, { ...account, password: 'incorrect' });
    const { result: login, headers: loginHeaders } = await request('login', 200, account);
    assert.equal(login.token.split('.').length, 3);
    const setCookie = loginHeaders.get('set-cookie') || '';
    assert(setCookie.includes('admin_token='));
    assert(setCookie.includes('HttpOnly'));
    const cookiePair = setCookie.split(';')[0];

    await request('me', 401);
    const { result: me } = await request('me', 200, undefined, { Cookie: cookiePair });
    assert.equal(me.user.id, signup.user.id);

    const { headers: logoutHeaders } = await request('logout', 200, {}, { Cookie: cookiePair });
    assert((logoutHeaders.get('set-cookie') || '').includes('Max-Age=0'));
    await request('me', 401, undefined, { Cookie: cookiePair });
  } finally {
    server.close();
    if (userId) await db.user.delete({ where: { id: userId } });
  }
}

test().catch(error => {
  console.error(error.code, error.message);
  process.exitCode = 1;
}).finally(() => db.$disconnect());
