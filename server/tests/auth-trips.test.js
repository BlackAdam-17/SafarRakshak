import test from 'node:test';
import assert from 'node:assert/strict';

process.env.JWT_SECRET = 'test-secret-that-is-at-least-32-characters-long';

const bcrypt = (await import('bcryptjs')).default;
const jwt = (await import('jsonwebtoken')).default;
const { app } = await import('../app.js');
const { User } = await import('../models/User.js');
const { Trip } = await import('../models/Trip.js');

const USER_ID = '64b7f0f2a1b2c3d4e5f60718';
const TRIP_ID = '64b7f0f2a1b2c3d4e5f60719';

let server;
let base;

test.before(async () => {
  server = app.listen(0);
  base = 'http://127.0.0.1:' + server.address().port;
});

test.after(async () => {
  await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
});

const call = (path, { method = 'GET', body, token } = {}) =>
  fetch(base + path, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: 'Bearer ' + token } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });

const validToken = () =>
  jwt.sign({}, process.env.JWT_SECRET, {
    subject: USER_ID,
    expiresIn: '1h',
    issuer: 'safarrakshak-api',
    audience: 'safarrakshak-client'
  });

// Replace database calls so the routes can be tested without MongoDB.
const stubUserLookup = () => {
  User.findById = () => ({ select: async () => ({ _id: USER_ID, fullName: 'Test User', email: 'test@example.com' }) });
};

test('register rejects invalid input', async () => {
  const response = await call('/api/auth/register', {
    method: 'POST',
    body: { fullName: 'A', email: 'not-an-email', password: 'short' }
  });
  assert.equal(response.status, 400);
});

test('register creates an account and returns a token', async () => {
  User.exists = async () => false;
  User.create = async (data) => {
    assert.notEqual(data.passwordHash, 'password123', 'password must be hashed');
    return { _id: USER_ID, id: USER_ID, fullName: data.fullName, email: data.email };
  };
  const response = await call('/api/auth/register', {
    method: 'POST',
    body: { fullName: 'Test User', email: 'Test@Example.com', password: 'password123' }
  });
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.user.email, 'test@example.com');
  assert.equal(typeof body.token, 'string');
  assert.equal(body.user.passwordHash, undefined);
});

test('register rejects a duplicate email', async () => {
  User.exists = async () => true;
  const response = await call('/api/auth/register', {
    method: 'POST',
    body: { fullName: 'Test User', email: 'test@example.com', password: 'password123' }
  });
  assert.equal(response.status, 409);
});

test('login succeeds with the right password and fails with the wrong one', async () => {
  const passwordHash = await bcrypt.hash('password123', 4);
  User.findOne = () => ({
    select: async () => ({ _id: USER_ID, id: USER_ID, fullName: 'Test User', email: 'test@example.com', passwordHash })
  });
  const good = await call('/api/auth/login', {
    method: 'POST',
    body: { email: 'test@example.com', password: 'password123' }
  });
  assert.equal(good.status, 200);
  assert.equal(typeof (await good.json()).token, 'string');

  const bad = await call('/api/auth/login', {
    method: 'POST',
    body: { email: 'test@example.com', password: 'wrong-password' }
  });
  assert.equal(bad.status, 401);
});

test('trip routes require a valid token', async () => {
  assert.equal((await call('/api/trips')).status, 401);
  assert.equal((await call('/api/trips', { token: 'garbage' })).status, 401);
});

test('trip create, update and delete work for the signed-in user', async () => {
  stubUserLookup();
  const token = validToken();
  const stored = { _id: TRIP_ID, destination: 'Goa', checkIns: [] };
  Trip.create = async (data) => {
    assert.equal(String(data.user), USER_ID);
    return { ...stored, ...data };
  };
  Trip.findOneAndUpdate = async (filter, data) => {
    assert.equal(String(filter.user), USER_ID, 'updates must be scoped to the owner');
    return { ...stored, ...data };
  };
  Trip.findOneAndDelete = async (filter) => {
    assert.equal(String(filter.user), USER_ID, 'deletes must be scoped to the owner');
    return stored;
  };

  const created = await call('/api/trips', { method: 'POST', token, body: { destination: 'Goa' } });
  assert.equal(created.status, 201);

  const invalid = await call('/api/trips', { method: 'POST', token, body: { destination: '' } });
  assert.equal(invalid.status, 400);

  const updated = await call('/api/trips/' + TRIP_ID, { method: 'PUT', token, body: { destination: 'Jaipur' } });
  assert.equal(updated.status, 200);
  assert.equal((await updated.json()).trip.destination, 'Jaipur');

  const deleted = await call('/api/trips/' + TRIP_ID, { method: 'DELETE', token });
  assert.equal(deleted.status, 204);
});

test('a malformed trip id returns 404 instead of a server error', async () => {
  stubUserLookup();
  const token = validToken();
  const put = await call('/api/trips/not-an-id', { method: 'PUT', token, body: { destination: 'Goa' } });
  assert.equal(put.status, 404);
  const del = await call('/api/trips/not-an-id', { method: 'DELETE', token });
  assert.equal(del.status, 404);
});

test('a trip that does not belong to the user returns 404', async () => {
  stubUserLookup();
  Trip.findOneAndUpdate = async () => null;
  const response = await call('/api/trips/' + TRIP_ID, {
    method: 'PUT',
    token: validToken(),
    body: { destination: 'Goa' }
  });
  assert.equal(response.status, 404);
});

test('invalid JSON bodies return 400', async () => {
  const response = await fetch(base + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{not json'
  });
  assert.equal(response.status, 400);
});

test('repeated sign-in attempts are rate limited', async () => {
  let limited = false;
  for (let attempt = 0; attempt < 15 && !limited; attempt += 1) {
    const response = await call('/api/auth/login', { method: 'POST', body: { email: 'bad', password: 'x' } });
    limited = response.status === 429;
  }
  assert.equal(limited, true);
});
