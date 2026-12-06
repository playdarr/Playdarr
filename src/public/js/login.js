'use strict';

const params = new URLSearchParams(location.search);
const messages = {
  plex: 'Could not connect to Plex. Please try again.',
  no_token: 'Authorization was not completed. Please try again.',
  access: "You don't have access to this Plex server.",
  auth: 'Authentication failed. Please try again.'
};
const errEl = document.getElementById('error-msg');
function showError(msg) {
  errEl.textContent = msg;
  errEl.style.display = 'block';
}
const error = params.get('error');
if (error && messages[error]) showError(messages[error]);

const plexWrap  = document.getElementById('plex-login-wrap');
const credForm  = document.getElementById('cred-login-form');
const userIn    = document.getElementById('login-username');
const passIn    = document.getElementById('login-password');
const submitBtn = document.getElementById('login-submit');
const loginNote = document.getElementById('login-note');
const qcWrap    = document.getElementById('qc-wrap');
const qcBtn     = document.getElementById('qc-btn');
const qcPanel   = document.getElementById('qc-panel');
const qcCode    = document.getElementById('qc-code');
const qcStatus  = document.getElementById('qc-status');

let providerName = 'Plex';
let qcTimer = null;

fetch('/api/config').then(r => r.json()).then(cfg => {
  providerName = cfg.providerName || 'Plex';
  if (loginNote) {
    loginNote.textContent = `Have an invite link? Use it to join as a guest — no ${providerName} account needed.`;
  }
  if (cfg.authMode === 'credentials') {
    if (plexWrap) plexWrap.style.display = 'none';
    if (credForm) credForm.style.display = 'flex';
    if (submitBtn) submitBtn.textContent = `Sign in with ${providerName}`;
    if (userIn) { userIn.placeholder = `${providerName} username`; userIn.focus(); }
    if (cfg.quickConnect && qcWrap) qcWrap.style.display = 'block';
  }
}).catch(() => {});

credForm?.addEventListener('submit', async e => {
  e.preventDefault();
  errEl.style.display = 'none';
  submitBtn.disabled = true;
  const orig = submitBtn.textContent;
  submitBtn.textContent = 'Signing in…';
  try {
    const res = await fetch('/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ username: userIn.value.trim(), password: passIn.value }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Sign-in failed');
    window.location.href = '/';
  } catch (err) {
    showError(err.message);
    submitBtn.disabled = false;
    submitBtn.textContent = orig;
  }
});

qcBtn?.addEventListener('click', async () => {
  errEl.style.display = 'none';
  clearInterval(qcTimer);
  qcBtn.disabled = true;
  try {
    const res = await fetch('/auth/quickconnect', { method: 'POST', credentials: 'same-origin' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not start Quick Connect');
    qcCode.textContent = data.code;
    qcStatus.textContent = 'Waiting for approval…';
    qcPanel.style.display = 'flex';
    qcTimer = setInterval(async () => {
      try {
        const sr = await fetch('/auth/quickconnect/status', { credentials: 'same-origin' });
        const sd = await sr.json().catch(() => ({}));
        if (sd.ok) {
          clearInterval(qcTimer);
          window.location.href = '/';
        } else if (!sd.pending) {
          clearInterval(qcTimer);
          qcStatus.textContent = sd.error || 'Code expired';
          qcBtn.disabled = false;
        }
      } catch { /* keep polling */ }
    }, 3000);
  } catch (err) {
    showError(err.message);
    qcBtn.disabled = false;
  }
});
