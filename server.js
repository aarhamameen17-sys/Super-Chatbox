import express from 'express';
import fetch from 'node-fetch';
import cors from 'cors';
import dotenv from 'dotenv';
import multer from 'multer';
import session from 'express-session';

dotenv.config();

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static('.'));

app.use(
  session({
    secret: process.env.SESSION_SECRET || 'dev-session-secret',
    resave: false,
    saveUninitialized: false,
    cookie: {
      sameSite: 'lax'
    }
  })
);

const HF_API_TOKEN = process.env.HF_API_TOKEN;

// Multer setup for file uploads
const upload = multer({ dest: 'uploads/' });

// --- Text Chat Endpoint ---
app.post('/chat', async (req, res) => {
  const { message, chatHistory } = req.body;

  // Override for "who made you"
  if (message.toLowerCase().includes("who made you") || message.toLowerCase().includes("who created you")) {
    return res.json({ reply: "I was made by Aarham." });
  }

  try {
    const response = await fetch('https://api-inference.huggingface.co/models/gpt2', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${HF_API_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ inputs: message, type: "write" })
    });

    const data = await response.json();
    const reply = data[0]?.generated_text || "No response";

    res.json({ reply });
  } catch (err) {
    console.error(err);
    res.json({ reply: "Error contacting GPT-2 API." });
  }
});

// --- Google OAuth helpers ---
const googleBaseAuth = 'https://accounts.google.com/o/oauth2/v2/auth';
const googleTokenEndpoint = 'https://oauth2.googleapis.com/token';
const googleUserInfo = 'https://www.googleapis.com/oauth2/v3/userinfo';
const scope = 'openid email profile';

const buildGoogleRedirect = (state) => {
  const params = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID ?? '',
    redirect_uri: process.env.GOOGLE_REDIRECT_URI ?? '',
    response_type: 'code',
    scope,
    access_type: 'offline',
    prompt: 'consent',
    state: state || '/'
  });
  return `${googleBaseAuth}?${params.toString()}`;
};

app.get('/auth/google', (req, res) => {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const redirectUri = process.env.GOOGLE_REDIRECT_URI;
  if (!clientId || !redirectUri) {
    return res.status(500).send('Google OAuth is not configured.');
  }

  const state = req.query.state ? decodeURIComponent(req.query.state) : '/';
  res.redirect(buildGoogleRedirect(state));
});

app.get('/auth/google/callback', async (req, res) => {
  const code = req.query.code;
  const state = req.query.state || '/';
  if (!code) {
    return res.redirect(`/?error=missing_code`);
  }

  try {
    const tokenResponse = await fetch(googleTokenEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams({
        code: code.toString(),
        client_id: process.env.GOOGLE_CLIENT_ID ?? '',
        client_secret: process.env.GOOGLE_CLIENT_SECRET ?? '',
        redirect_uri: process.env.GOOGLE_REDIRECT_URI ?? '',
        grant_type: 'authorization_code'
      })
    });

    const tokenData = await tokenResponse.json();
    if (!tokenResponse.ok || !tokenData.access_token) {
      console.error('Failed to exchange Google code', tokenData);
      return res.redirect('/?error=token');
    }

    const profileResponse = await fetch(googleUserInfo, {
      headers: {
        Authorization: `Bearer ${tokenData.access_token}`
      }
    });

    const profile = await profileResponse.json();
    req.session.user = {
      name: profile.name ?? profile.email,
      email: profile.email,
      picture: profile.picture
    };

    res.redirect(state);
  } catch (err) {
    console.error('Google OAuth error:', err);
    res.redirect('/?error=oauth');
  }
});

app.get('/auth/status', (req, res) => {
  res.json({ user: req.session.user || null });
});

app.post('/auth/logout', (req, res) => {
  req.session.destroy(() => res.json({ success: true }));
});

// --- Image Generation Endpoint ---
app.post('/generate-image', async (req, res) => {
  const { prompt } = req.body;

  try {
    const response = await fetch('https://api-inference.huggingface.co/models/stable-diffusion-v1-4', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${HF_API_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ inputs: prompt })
    });

    const data = await response.json();
    res.json({ image: data[0]?.image_base64 || null });
  } catch (err) {
    console.error(err);
    res.json({ image: null });
  }
});

// --- File Upload Endpoint ---
app.post('/upload', upload.single('file'), async (req, res) => {
  const file = req.file;
  if (!file) return res.status(400).json({ message: "No file uploaded" });

  res.json({ message: `File ${file.originalname} uploaded successfully.` });
});

// --- Start server ---
app.listen(3000, () => console.log('Super Chatbox running at http://localhost:3000'));
