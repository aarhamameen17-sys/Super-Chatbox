import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import fetch from 'node-fetch';
import cors from 'cors';
import dotenv from 'dotenv';
import multer from 'multer';
import mysql from 'mysql2/promise';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const app = express();
const upload = multer({ dest: path.join(__dirname, 'uploads') });

const PORT = Number(process.env.PORT || 3000);
const DOMAIN = process.env.PUBLIC_DOMAIN || 'superchatbox.eu.org';
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || `https://${DOMAIN}`;
const TORGPT_ENDPOINT = process.env.TORGPT_ENDPOINT || 'https://torgpt.space/api/v1/chat';
const TORGPT_API_KEY = process.env.TORGPT_API_KEY || process.env.API_KEY || '';
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
const GITHUB_CLIENT_ID = process.env.GITHUB_CLIENT_ID || '';
const GITHUB_CLIENT_SECRET = process.env.GITHUB_CLIENT_SECRET || '';

const MYSQL_CONFIG = {
  host: process.env.MYSQL_HOST || '127.0.0.1',
  user: process.env.MYSQL_USER || 'root',
  password: process.env.MYSQL_PASSWORD || '',
  database: process.env.MYSQL_DATABASE || 'superchatbox_super',
  waitForConnections: true,
  connectionLimit: 10
};

const db = mysql.createPool(MYSQL_CONFIG);

app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '10mb' }));
app.use(express.static(__dirname));

function parseCookies(cookieHeader = '') {
  return cookieHeader.split(';').reduce((acc, entry) => {
    const [rawKey, ...rest] = entry.trim().split('=');
    if (!rawKey) return acc;
    acc[rawKey] = decodeURIComponent(rest.join('='));
    return acc;
  }, {});
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.pbkdf2Sync(password, salt, 120000, 64, 'sha512').toString('hex');
  return { salt, hash };
}

function verifyPassword(password, salt, hash) {
  const comparison = crypto.pbkdf2Sync(password, salt, 120000, 64, 'sha512').toString('hex');
  return crypto.timingSafeEqual(Buffer.from(comparison, 'hex'), Buffer.from(hash, 'hex'));
}

function createSessionToken() {
  return crypto.randomBytes(32).toString('hex');
}

function createCookie(token) {
  const parts = [
    `superchatbox_session=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=604800'
  ];

  if (process.env.NODE_ENV === 'production') {
    parts.push('Secure');
  }

  return parts.join('; ');
}

function buildFallbackSummary(message, reply) {
  const input = `${message} ${reply}`.replace(/\s+/g, ' ').trim();
  if (!input) return 'Conversation started.';
  return input.slice(0, 120) + (input.length > 120 ? '...' : '');
}

async function runSafeAlter(query) {
  try {
    await db.query(query);
  } catch (error) {
    if (error.code !== 'ER_DUP_FIELDNAME' && error.code !== 'ER_CANT_DROP_FIELD_OR_KEY') {
      throw error;
    }
  }
}

async function initDb() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS users (
      id INT AUTO_INCREMENT PRIMARY KEY,
      display_name VARCHAR(120) NOT NULL,
      username VARCHAR(120) NOT NULL UNIQUE,
      password_hash CHAR(128) NULL,
      password_salt CHAR(32) NULL,
      oauth_provider VARCHAR(40) NULL,
      oauth_subject VARCHAR(191) NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uniq_oauth_identity (oauth_provider, oauth_subject)
    )
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS sessions (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      session_token CHAR(64) NOT NULL UNIQUE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      expires_at TIMESTAMP NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS chats (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      title VARCHAR(160) NOT NULL,
      summary TEXT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS messages (
      id INT AUTO_INCREMENT PRIMARY KEY,
      chat_id INT NOT NULL,
      user_id INT NOT NULL,
      role ENUM('user', 'assistant') NOT NULL,
      content TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (chat_id) REFERENCES chats(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS oauth_states (
      id INT AUTO_INCREMENT PRIMARY KEY,
      provider VARCHAR(40) NOT NULL,
      state_token CHAR(64) NOT NULL UNIQUE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await runSafeAlter('ALTER TABLE users ADD COLUMN oauth_provider VARCHAR(40) NULL');
  await runSafeAlter('ALTER TABLE users ADD COLUMN oauth_subject VARCHAR(191) NULL');
  await runSafeAlter('ALTER TABLE messages ADD COLUMN chat_id INT NULL');
}

async function getCurrentUser(req) {
  const cookies = parseCookies(req.headers.cookie);
  const sessionToken = cookies.superchatbox_session;
  if (!sessionToken) return null;

  const [rows] = await db.query(
    `SELECT users.id, users.display_name AS displayName, users.username
     FROM sessions
     INNER JOIN users ON users.id = sessions.user_id
     WHERE sessions.session_token = ? AND sessions.expires_at > NOW()
     LIMIT 1`,
    [sessionToken]
  );

  return rows[0] || null;
}

async function requireUser(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ message: 'Please log in first.' });
  }
  return next();
}

async function findChatForUser(userId, chatId) {
  const [rows] = await db.query(
    'SELECT id, title, summary, created_at AS createdAt, updated_at AS updatedAt FROM chats WHERE id = ? AND user_id = ? LIMIT 1',
    [chatId, userId]
  );
  return rows[0] || null;
}

async function createChatForUser(userId, title = 'New Chat') {
  const [result] = await db.query(
    'INSERT INTO chats (user_id, title, summary) VALUES (?, ?, ?)',
    [userId, title.trim() || 'New Chat', 'Conversation ready.']
  );
  return findChatForUser(userId, result.insertId);
}

async function createUserSession(res, userId) {
  const sessionToken = createSessionToken();
  await db.query(
    'INSERT INTO sessions (user_id, session_token, expires_at) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL 7 DAY))',
    [userId, sessionToken]
  );
  res.setHeader('Set-Cookie', createCookie(sessionToken));
}

function makeUsernameSeed(value, fallback) {
  return String(value || fallback)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
    .slice(0, 24) || fallback;
}

async function ensureOauthUser({ provider, subject, displayName, usernameSeed }) {
  const [existing] = await db.query(
    'SELECT id, display_name AS displayName, username FROM users WHERE oauth_provider = ? AND oauth_subject = ? LIMIT 1',
    [provider, subject]
  );

  if (existing[0]) {
    return existing[0];
  }

  let username = `${usernameSeed}_${Math.floor(Math.random() * 100000)}`;
  let inserted = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const [result] = await db.query(
        'INSERT INTO users (display_name, username, oauth_provider, oauth_subject) VALUES (?, ?, ?, ?)',
        [displayName, username, provider, subject]
      );
      inserted = result.insertId;
      break;
    } catch (error) {
      if (error.code !== 'ER_DUP_ENTRY') {
        throw error;
      }
      username = `${usernameSeed}_${Math.floor(Math.random() * 100000)}`;
    }
  }

  const [rows] = await db.query(
    'SELECT id, display_name AS displayName, username FROM users WHERE id = ? LIMIT 1',
    [inserted]
  );
  return rows[0];
}

async function startOauth(provider, res) {
  const stateToken = createSessionToken();
  await db.query('INSERT INTO oauth_states (provider, state_token) VALUES (?, ?)', [provider, stateToken]);

  if (provider === 'google') {
    if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
      return res.status(500).send('Google OAuth is not configured yet.');
    }

    const redirectUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    redirectUrl.searchParams.set('client_id', GOOGLE_CLIENT_ID);
    redirectUrl.searchParams.set('redirect_uri', `${PUBLIC_BASE_URL}/api/auth/google/callback`);
    redirectUrl.searchParams.set('response_type', 'code');
    redirectUrl.searchParams.set('scope', 'openid profile email');
    redirectUrl.searchParams.set('state', stateToken);
    return res.redirect(redirectUrl.toString());
  }

  if (!GITHUB_CLIENT_ID || !GITHUB_CLIENT_SECRET) {
    return res.status(500).send('GitHub OAuth is not configured yet.');
  }

  const redirectUrl = new URL('https://github.com/login/oauth/authorize');
  redirectUrl.searchParams.set('client_id', GITHUB_CLIENT_ID);
  redirectUrl.searchParams.set('redirect_uri', `${PUBLIC_BASE_URL}/api/auth/github/callback`);
  redirectUrl.searchParams.set('scope', 'read:user user:email');
  redirectUrl.searchParams.set('state', stateToken);
  return res.redirect(redirectUrl.toString());
}

async function verifyOauthState(provider, state) {
  const [rows] = await db.query(
    'SELECT id FROM oauth_states WHERE provider = ? AND state_token = ? LIMIT 1',
    [provider, state]
  );

  if (!rows[0]) {
    return false;
  }

  await db.query('DELETE FROM oauth_states WHERE id = ?', [rows[0].id]);
  return true;
}

app.use(async (req, res, next) => {
  try {
    req.user = await getCurrentUser(req);
    next();
  } catch (error) {
    next(error);
  }
});

app.get('/terms', (_req, res) => {
  res.sendFile(path.join(__dirname, 'terms.html'));
});

app.get('/privacy_policy', (_req, res) => {
  res.sendFile(path.join(__dirname, 'privacy_policy.html'));
});

app.get('/api/meta', (_req, res) => {
  res.json({
    appName: 'Super ChatBox',
    madeBy: 'Aarham',
    domain: DOMAIN,
    endpoint: TORGPT_ENDPOINT
  });
});

app.post('/api/auth/register', async (req, res) => {
  const { displayName, username, password } = req.body;
  if (!displayName || !username || !password) {
    return res.status(400).json({ message: 'Display name, username, and password are required.' });
  }
  if (password.length < 8) {
    return res.status(400).json({ message: 'Password must be at least 8 characters long.' });
  }

  const normalizedUsername = String(username).trim().toLowerCase();
  const normalizedDisplayName = String(displayName).trim();

  try {
    const { salt, hash } = hashPassword(password);
    const [result] = await db.query(
      'INSERT INTO users (display_name, username, password_hash, password_salt) VALUES (?, ?, ?, ?)',
      [normalizedDisplayName, normalizedUsername, hash, salt]
    );

    await createUserSession(res, result.insertId);
    return res.status(201).json({
      user: {
        id: result.insertId,
        displayName: normalizedDisplayName,
        username: normalizedUsername
      }
    });
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ message: 'That username is already taken.' });
    }
    console.error(error);
    return res.status(500).json({ message: 'Could not create your account right now.' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) {
    return res.status(400).json({ message: 'Username and password are required.' });
  }

  try {
    const [rows] = await db.query(
      'SELECT id, display_name AS displayName, username, password_hash AS passwordHash, password_salt AS passwordSalt FROM users WHERE username = ? LIMIT 1',
      [String(username).trim().toLowerCase()]
    );

    const user = rows[0];
    if (!user || !user.passwordHash || !verifyPassword(password, user.passwordSalt, user.passwordHash)) {
      return res.status(401).json({ message: 'Invalid username or password.' });
    }

    await createUserSession(res, user.id);
    return res.json({
      user: {
        id: user.id,
        displayName: user.displayName,
        username: user.username
      }
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: 'Could not sign you in right now.' });
  }
});

app.get('/api/auth/google/start', async (_req, res) => {
  await startOauth('google', res);
});

app.get('/api/auth/github/start', async (_req, res) => {
  await startOauth('github', res);
});

app.get('/api/auth/google/callback', async (req, res) => {
  if (!(await verifyOauthState('google', req.query.state))) {
    return res.status(400).send('Invalid Google login state.');
  }

  const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: GOOGLE_CLIENT_ID,
      client_secret: GOOGLE_CLIENT_SECRET,
      code: String(req.query.code || ''),
      grant_type: 'authorization_code',
      redirect_uri: `${PUBLIC_BASE_URL}/api/auth/google/callback`
    })
  });

  const tokenData = await tokenResponse.json();
  const profileResponse = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
    headers: { Authorization: `Bearer ${tokenData.access_token}` }
  });
  const profile = await profileResponse.json();

  const user = await ensureOauthUser({
    provider: 'google',
    subject: profile.id,
    displayName: profile.name || 'Google User',
    usernameSeed: makeUsernameSeed(profile.email, 'googleuser')
  });

  await createUserSession(res, user.id);
  res.redirect('/');
});

app.get('/api/auth/github/callback', async (req, res) => {
  if (!(await verifyOauthState('github', req.query.state))) {
    return res.status(400).send('Invalid GitHub login state.');
  }

  const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: GITHUB_CLIENT_ID,
      client_secret: GITHUB_CLIENT_SECRET,
      code: String(req.query.code || ''),
      redirect_uri: `${PUBLIC_BASE_URL}/api/auth/github/callback`
    })
  });

  const tokenData = await tokenResponse.json();
  const profileResponse = await fetch('https://api.github.com/user', {
    headers: {
      Authorization: `Bearer ${tokenData.access_token}`,
      'User-Agent': 'Super-ChatBox'
    }
  });
  const profile = await profileResponse.json();

  const user = await ensureOauthUser({
    provider: 'github',
    subject: String(profile.id),
    displayName: profile.name || profile.login || 'GitHub User',
    usernameSeed: makeUsernameSeed(profile.login, 'githubuser')
  });

  await createUserSession(res, user.id);
  res.redirect('/');
});

app.get('/api/auth/me', (req, res) => {
  if (!req.user) {
    return res.status(401).json({ user: null });
  }
  return res.json({ user: req.user });
});

app.post('/api/auth/logout', async (req, res) => {
  const cookies = parseCookies(req.headers.cookie);
  const sessionToken = cookies.superchatbox_session;
  if (sessionToken) {
    await db.query('DELETE FROM sessions WHERE session_token = ?', [sessionToken]);
  }
  res.setHeader('Set-Cookie', 'superchatbox_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  res.json({ ok: true });
});

app.get('/api/chats', requireUser, async (req, res) => {
  const [rows] = await db.query(
    'SELECT id, title, summary, created_at AS createdAt, updated_at AS updatedAt FROM chats WHERE user_id = ? ORDER BY updated_at DESC',
    [req.user.id]
  );
  res.json({ chats: rows });
});

app.post('/api/chats', requireUser, async (req, res) => {
  const chat = await createChatForUser(req.user.id, req.body.title || 'New Chat');
  res.status(201).json({ chat });
});

app.get('/api/chats/:chatId', requireUser, async (req, res) => {
  const chat = await findChatForUser(req.user.id, Number(req.params.chatId));
  if (!chat) {
    return res.status(404).json({ message: 'Chat not found.' });
  }

  const [messages] = await db.query(
    'SELECT role, content, created_at AS createdAt FROM messages WHERE chat_id = ? ORDER BY id ASC',
    [chat.id]
  );

  res.json({ chat, messages });
});

app.patch('/api/chats/:chatId', requireUser, async (req, res) => {
  const title = String(req.body.title || '').trim();
  if (!title) {
    return res.status(400).json({ message: 'Title is required.' });
  }

  const chat = await findChatForUser(req.user.id, Number(req.params.chatId));
  if (!chat) {
    return res.status(404).json({ message: 'Chat not found.' });
  }

  await db.query('UPDATE chats SET title = ? WHERE id = ?', [title, chat.id]);
  res.json({ chat: await findChatForUser(req.user.id, chat.id) });
});

app.post('/chat', requireUser, async (req, res) => {
  const cleanMessage = String(req.body.message || '').trim();
  if (!cleanMessage) {
    return res.status(400).json({ reply: 'Please send a message first.' });
  }

  let chat = null;
  if (req.body.chatId) {
    chat = await findChatForUser(req.user.id, Number(req.body.chatId));
  }
  if (!chat) {
    chat = await createChatForUser(req.user.id, cleanMessage.slice(0, 40));
  }

  let reply = '';
  if (cleanMessage.toLowerCase().includes('who made you') || cleanMessage.toLowerCase().includes('who created you')) {
    reply = 'I was made by Aarham for Super ChatBox.';
  } else {
    try {
      const upstreamResponse = await fetch(TORGPT_ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(TORGPT_API_KEY ? { Authorization: `Bearer ${TORGPT_API_KEY}` } : {})
        },
        body: JSON.stringify({
          message: cleanMessage,
          app: 'Super ChatBox',
          domain: DOMAIN
        })
      });

      const data = await upstreamResponse.json().catch(() => ({}));
      reply =
        data.reply ||
        data.message ||
        data.response ||
        data.output ||
        'Super ChatBox could not understand the reply from the AI endpoint.';
    } catch (error) {
      console.error(error);
      reply = 'Super ChatBox could not reach the chat endpoint right now.';
    }
  }

  await db.query(
    'INSERT INTO messages (chat_id, user_id, role, content) VALUES (?, ?, ?, ?), (?, ?, ?, ?)',
    [chat.id, req.user.id, 'user', cleanMessage, chat.id, req.user.id, 'assistant', reply]
  );

  const currentSummary = buildFallbackSummary(cleanMessage, reply);
  const chatTitle = chat.title === 'New Chat' ? cleanMessage.slice(0, 40) || 'New Chat' : chat.title;
  await db.query('UPDATE chats SET title = ?, summary = ? WHERE id = ?', [chatTitle, currentSummary, chat.id]);

  res.json({
    reply,
    chat: await findChatForUser(req.user.id, chat.id)
  });
});

app.post('/upload', requireUser, upload.single('file'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ message: 'No file uploaded.' });
  }
  res.json({ message: `File ${req.file.originalname} uploaded successfully.` });
});

app.use((error, _req, res, _next) => {
  console.error(error);
  res.status(500).json({ message: 'Internal server error.' });
});

initDb()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Super ChatBox running at http://localhost:${PORT}`);
    });
  })
  .catch((error) => {
    console.error('Failed to start Super ChatBox:', error);
    process.exit(1);
  });
