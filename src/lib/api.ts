import {
  EmailMessage,
  UserProfile,
  MailFolder,
  Draft,
  UserDevice,
  LoginAttempt,
  OAuthClient,
  SMSMessage,
  UserPhoneNumber,
  AvailablePhoneNumber,
  TelnyxLogItem,
  PhoneCall,
  PhoneContact,
  AdminOverviewStats,
  AdminActivityLogItem,
  AdminSupportTicket,
  AdminDomainItem,
  AdminRoleStaff,
  AdminBroadcastItem,
  AdminPaymentItem,
  AdminSystemHealth,
  AdminSiteSettings,
  ConnectedEmail,
  ForwardingSettings,
  ForwardingAddress
} from '../types';
import {
  db,
  auth,
  doc,
  getDoc,
  setDoc,
  updateDoc,
  collection,
  query,
  where,
  getDocs,
  firebaseRegister,
  firebaseLogin,
  normalizeGoldEmail,
  sendEmailToFirestore,
  updateEmailInFirestore,
  deleteEmailInFirestore
} from './firebase';
import {
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword
} from 'firebase/auth';

// Helper: Normalize email messages
export function normalizeEmail(raw: any): EmailMessage {
  if (!raw) {
    return {
      id: 'empty_' + Date.now(),
      recipient: '',
      to_email: '',
      sender: '',
      from_email: '',
      subject: '(No Subject)',
      body_html: '',
      body_text: '',
      html: '',
      text: '',
      received_at: new Date().toISOString()
    };
  }

  const html =
    raw.html ||
    raw.body_html ||
    raw['body-html'] ||
    (typeof raw.body === 'string' && raw.body.includes('<') ? raw.body : '');

  const text =
    raw.text ||
    raw.body_text ||
    raw['body-plain'] ||
    (typeof raw.body === 'string' && !raw.body.includes('<') ? raw.body : '');

  const recipient =
    raw.to_email ||
    raw.recipient ||
    raw.to ||
    (Array.isArray(raw.to) ? raw.to[0] : '') ||
    '';

  const sender =
    raw.from_email ||
    raw.sender ||
    raw.from ||
    (Array.isArray(raw.from) ? raw.from[0] : '') ||
    'unknown@goldmailer.xyz';

  const received_at =
    raw.received_at || raw.created_at || new Date().toISOString();

  return {
    id: String(raw.id || 'msg_' + Math.random().toString(36).substring(2, 9)),
    recipient: typeof recipient === 'object' ? (recipient.email || recipient.address || String(recipient)) : String(recipient),
    to_email: typeof recipient === 'object' ? (recipient.email || recipient.address || String(recipient)) : String(recipient),
    to: typeof recipient === 'object' ? (recipient.email || recipient.address || String(recipient)) : String(recipient),
    cc: raw.cc || '',
    bcc: raw.bcc || '',
    sender: typeof sender === 'object' ? (sender.email || sender.address || sender.name || String(sender)) : String(sender),
    from_email: typeof sender === 'object' ? (sender.email || sender.address || sender.name || String(sender)) : String(sender),
    sender_name: raw.sender_name || (typeof sender === 'string' ? sender.split('@')[0] : 'Sender'),
    subject: raw.subject || '(No Subject)',
    body_html: html,
    html: html,
    body_text: text,
    text: text,
    body: html || text || '',
    raw: raw.raw || raw,
    received_at,
    created_at: received_at,
    is_read: Boolean(raw.is_read ?? raw.read),
    read: Boolean(raw.is_read ?? raw.read),
    is_starred: Boolean(raw.is_starred ?? raw.starred),
    starred: Boolean(raw.is_starred ?? raw.starred),
    folder: raw.status === 'trash' ? 'trash' : (raw.status === 'spam' ? 'spam' : (raw.folder || 'primary')),
    status: raw.status || (raw.folder === 'trash' ? 'trash' : raw.folder === 'spam' ? 'spam' : raw.folder === 'sent' ? 'sent' : 'inbox'),
    category: raw.category || 'primary',
    scheduled_for: raw.scheduled_for,
    avatar_color: raw.avatar_color,
    forwarded_from: raw.forwarded_from || raw.raw?.forwarded_from || raw.forwardedFrom
  };
}

// Local client-side tracking to prevent deleted/trashed emails from resurrecting on network sync
const TRASHED_EMAILS_KEY = 'goldmail_trashed_ids';
const DELETED_EMAILS_KEY = 'goldmail_deleted_ids';

export function getTrashedEmailIds(): Set<string> {
  try {
    const raw = localStorage.getItem(TRASHED_EMAILS_KEY);
    if (raw) return new Set(JSON.parse(raw));
  } catch {}
  return new Set();
}

export function setTrashedEmailId(id: string, isTrashed: boolean): void {
  try {
    const set = getTrashedEmailIds();
    if (isTrashed) set.add(id);
    else set.delete(id);
    localStorage.setItem(TRASHED_EMAILS_KEY, JSON.stringify(Array.from(set)));
  } catch {}
}

export function getDeletedEmailIds(): Set<string> {
  try {
    const raw = localStorage.getItem(DELETED_EMAILS_KEY);
    if (raw) return new Set(JSON.parse(raw));
  } catch {}
  return new Set();
}

export function setDeletedEmailId(id: string): void {
  try {
    const set = getDeletedEmailIds();
    set.add(id);
    localStorage.setItem(DELETED_EMAILS_KEY, JSON.stringify(Array.from(set)));
  } catch {}
}

// Email local cache helpers to eliminate flicker and guarantee permanent offline/client persistence
export function getCachedEmails(email: string): EmailMessage[] {
  try {
    const raw = localStorage.getItem(`goldmail_cached_emails_${email.toLowerCase().trim()}`);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        const deletedIds = getDeletedEmailIds();
        const trashedIds = getTrashedEmailIds();
        return parsed
          .filter(e => !deletedIds.has(e.id))
          .map(normalizeEmail)
          .map(e => (trashedIds.has(e.id) ? { ...e, folder: 'trash' as MailFolder, status: 'trash' as const } : e));
      }
    }
  } catch {}
  return [];
}

export function setCachedEmails(email: string, emails: EmailMessage[]): void {
  try {
    const deletedIds = getDeletedEmailIds();
    const trashedIds = getTrashedEmailIds();
    // Cap to maximum 25 lightweight items and truncate huge HTML bodies to keep localStorage safely below quota
    const clean = emails
      .filter(e => !deletedIds.has(e.id))
      .slice(0, 25)
      .map(e => {
        const item = trashedIds.has(e.id) ? { ...e, folder: 'trash' as MailFolder, status: 'trash' as const } : { ...e };
        if (item.body_html && item.body_html.length > 5000) {
          item.body_html = item.body_html.slice(0, 5000);
        }
        if (item.body && typeof item.body === 'string' && item.body.length > 5000) {
          item.body = item.body.slice(0, 5000);
        }
        return item;
      });
    const key = `goldmail_cached_emails_${email.toLowerCase().trim()}`;
    try {
      localStorage.setItem(key, JSON.stringify(clean));
    } catch (quotaErr) {
      // Purge old cached emails to free quota
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k && k.startsWith('goldmail_cached_emails_')) {
          localStorage.removeItem(k);
        }
      }
      try {
        localStorage.setItem(key, JSON.stringify(clean.slice(0, 5)));
      } catch {}
    }
  } catch {}
}

// Active email address management
export function getStoredActiveEmail(): string {
  const user = getStoredUser();
  if (user?.email) return user.email;
  return localStorage.getItem('goldmail_active_email') || 'miracle@goldmailer.xyz';
}

export function setStoredActiveEmail(email: string): void {
  if (email) {
    localStorage.setItem('goldmail_active_email', email.toLowerCase().trim());
  } else {
    localStorage.removeItem('goldmail_active_email');
  }
}

// Multi-Account Manager
export interface StoredAccount {
  id: string;
  email: string;
  username: string;
  name: string;
  token: string;
  avatar_url?: string;
  role?: string;
}

export function getStoredAccounts(): StoredAccount[] {
  try {
    const raw = localStorage.getItem('goldmailer_multi_accounts');
    if (raw) {
      const list = JSON.parse(raw);
      if (Array.isArray(list) && list.length > 0) return list;
    }
  } catch {}
  
  const curUser = getStoredUser();
  const token = getAuthToken();
  if (curUser) {
    const defaultAcc: StoredAccount = {
      id: curUser.id,
      email: curUser.email,
      username: curUser.username,
      name: curUser.first_name ? `${curUser.first_name} ${curUser.last_name || ''}`.trim() : (curUser.name || curUser.username),
      token: token || '',
      avatar_url: curUser.avatar_url,
      role: curUser.role
    };
    saveStoredAccounts([defaultAcc]);
    return [defaultAcc];
  }

  return [];
}

export function saveStoredAccounts(accounts: StoredAccount[]): void {
  localStorage.setItem('goldmailer_multi_accounts', JSON.stringify(accounts));
  syncClientAccounts();
}

export function addStoredAccount(account: StoredAccount): void {
  const list = getStoredAccounts();
  const idx = list.findIndex(a => a.email.toLowerCase() === account.email.toLowerCase());
  if (idx !== -1) {
    list[idx] = { ...list[idx], ...account };
  } else {
    list.unshift(account);
  }
  saveStoredAccounts(list);
}

export function removeStoredAccount(email: string): void {
  let list = getStoredAccounts();
  list = list.filter(a => a.email.toLowerCase() !== email.toLowerCase());
  saveStoredAccounts(list);
  if (getStoredActiveEmail().toLowerCase() === email.toLowerCase()) {
    if (list.length > 0) {
      switchActiveAccount(list[0].email);
    } else {
      clearAuthToken();
    }
  }
}

export async function switchActiveAccount(email: string): Promise<StoredAccount | null> {
  const list = getStoredAccounts();
  const cleanEmail = email.toLowerCase().trim();

  // 1. Call real backend to switch session without deleting any account
  try {
    const res = await fetch('/api/auth/switch-account', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetEmail: cleanEmail })
    });
    if (res.ok) {
      const data = await res.json();
      if (data.token && data.user) {
        setAuthToken(data.token);
        setStoredActiveEmail(data.user.email);
        setStoredUser(data.user);
        const storedAcc: StoredAccount = {
          id: data.user.id,
          email: data.user.email,
          username: data.user.username,
          name: data.user.first_name ? `${data.user.first_name} ${data.user.last_name || ''}`.trim() : (data.user.name || data.user.username),
          token: data.token,
          avatar_url: data.user.avatar_url,
          role: data.user.role
        };
        addStoredAccount(storedAcc);
        return storedAcc;
      }
    }
  } catch (err) {
    console.warn('Switch account API fallback to cache:', err);
  }

  // 2. Fallback to client stored account
  const found = list.find(a => a.email.toLowerCase() === cleanEmail);
  if (found) {
    setAuthToken(found.token);
    setStoredActiveEmail(found.email);
    setStoredUser({
      id: found.id,
      email: found.email,
      username: found.username,
      first_name: found.name,
      role: (found.role as any) || 'user'
    });
    return found;
  }
  return null;
}

// Sync accounts that exist in localStorage to the backend to ensure they are never lost
export async function syncClientAccounts(): Promise<void> {
  try {
    const accounts = getStoredAccounts();
    if (accounts.length > 0) {
      await fetch('/api/auth/sync-client-accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accounts })
      });
    }
  } catch {}
}

// Auto-initialize session only if token exists
export async function initDefaultSession(): Promise<UserProfile | null> {
  try {
    syncClientAccounts();
    const token = getAuthToken();
    if (!token) return null;
    const stored = getStoredUser();
    if (stored) {
      // Validate in background, but return stored user immediately to prevent flicker/kick to hero
      fetchCurrentUser().catch(() => {});
      return stored;
    }
    return await fetchCurrentUser();
  } catch {
    return getStoredUser();
  }
}

// Auth token helpers
export function getAuthToken(): string | null {
  return localStorage.getItem('goldmail_token');
}

export function setAuthToken(token: string): void {
  localStorage.setItem('goldmail_token', token);
}

export function clearAuthToken(): void {
  localStorage.removeItem('goldmail_token');
  localStorage.removeItem('goldmail_user');
}

export function getStoredUser(): UserProfile | null {
  try {
    const raw = localStorage.getItem('goldmail_user');
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function setStoredUser(user: UserProfile | null): void {
  if (user) {
    localStorage.setItem('goldmail_user', JSON.stringify(user));
  } else {
    localStorage.removeItem('goldmail_user');
  }
}

export function getHeaders(extra: HeadersInit = {}): HeadersInit {
  const token = getAuthToken();
  const user = getStoredUser();
  const activeEmail = getStoredActiveEmail();
  return {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(user?.id ? { 'x-user-id': user.id } : {}),
    ...(activeEmail ? { 'x-active-email': activeEmail, 'x-user-email': activeEmail } : {}),
    ...extra
  };
}

export async function changeUserPassword(payload: {
  currentPassword?: string;
  newPassword: string;
}): Promise<{ success: boolean; message: string }> {
  const res = await fetch('/api/auth/change-password', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({
      current_password: payload.currentPassword,
      new_password: payload.newPassword
    })
  });
  const data = await safeJsonParse(res);
  if (!res.ok) throw new Error(data.error || 'Failed to update password');
  return data;
}

async function safeJsonParse(res: Response, defaultError = 'Request failed'): Promise<any> {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    if (!res.ok) {
      throw new Error(`Server status ${res.status}: ${text.slice(0, 100)}`);
    }
    return { ok: res.ok };
  }
}

// ================= AUTHENTICATION APIS =================

// Live Username Availability Check
export async function checkUsernameAvailability(username: string): Promise<{ available: boolean; username: string; message: string; full_email?: string }> {
  try {
    const res = await fetch(`/api/auth/check-username?username=${encodeURIComponent(username)}`);
    return await safeJsonParse(res);
  } catch {
    return {
      available: true,
      username,
      message: 'Username format valid.'
    };
  }
}

// Smart Username Suggestions
export async function suggestUsernames(firstName: string, lastName: string): Promise<string[]> {
  try {
    const res = await fetch(`/api/auth/suggest-usernames?firstName=${encodeURIComponent(firstName)}&lastName=${encodeURIComponent(lastName)}`);
    const data = await safeJsonParse(res);
    return data.suggestions || [
      `${firstName.toLowerCase()}.${lastName.toLowerCase()}123@goldmailer.xyz`,
      `${firstName.toLowerCase()}${lastName.toLowerCase()}07@goldmailer.xyz`,
      `${firstName.toLowerCase()}.${new Date().getFullYear()}@goldmailer.xyz`
    ];
  } catch {
    return [
      `${firstName.toLowerCase()}.${lastName.toLowerCase()}123@goldmailer.xyz`,
      `${firstName.toLowerCase()}${lastName.toLowerCase()}07@goldmailer.xyz`,
      `${firstName.toLowerCase()}.${new Date().getFullYear()}@goldmailer.xyz`
    ];
  }
}

// Send Phone OTP
export async function sendPhoneOtp(phone: string): Promise<{ success: boolean; message: string; mock_code?: string }> {
  const res = await fetch('/api/auth/send-phone-otp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone })
  });
  return await safeJsonParse(res);
}

// Verify Phone OTP
export async function verifyPhoneOtp(phone: string, code: string): Promise<{ success: boolean; verified: boolean }> {
  const res = await fetch('/api/auth/verify-phone-otp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone, code })
  });
  return await safeJsonParse(res);
}

// Multi-step Registration (Firebase Auth + Firestore Single Source of Truth)
export async function registerGoldUser(formData: {
  firstName: string;
  lastName: string;
  dob: string;
  gender: string;
  username: string;
  password: string;
  phone: string;
  country: string;
}): Promise<{ success: boolean; token: string; user: UserProfile; backup_codes: string[] }> {
  const fbRes = await firebaseRegister({
    firstName: formData.firstName,
    lastName: formData.lastName,
    dob: formData.dob,
    gender: formData.gender,
    username: formData.username,
    password: formData.password,
    phone: formData.phone,
    country: formData.country
  });

  // Background sync into backend database goldmailer_accounts table
  try {
    await fetch('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        firstName: formData.firstName,
        lastName: formData.lastName,
        dob: formData.dob,
        gender: formData.gender,
        username: formData.username,
        password: formData.password,
        phone: formData.phone,
        country: formData.country
      })
    });
  } catch (err) {
    console.warn("Backend registration sync notice:", err);
  }

  setAuthToken(fbRes.firebaseUser.uid);
  setStoredUser(fbRes.user);
  setStoredActiveEmail(fbRes.user.email);
  addStoredAccount({
    id: fbRes.user.id,
    email: fbRes.user.email,
    username: fbRes.user.username,
    name: fbRes.user.first_name ? `${fbRes.user.first_name} ${fbRes.user.last_name || ''}`.trim() : fbRes.user.username,
    token: fbRes.firebaseUser.uid,
    avatar_url: fbRes.user.avatar_url,
    role: fbRes.user.role
  });

  return {
    success: true,
    token: fbRes.firebaseUser.uid,
    user: fbRes.user,
    backup_codes: []
  };
}

export async function registerUser(formData: any): Promise<any> {
  const username = formData.email ? formData.email.split('@')[0] : (formData.username || 'user');
  return registerGoldUser({
    firstName: formData.name || formData.firstName || username,
    lastName: formData.lastName || '',
    dob: formData.dob || '1998-05-15',
    gender: formData.gender || 'Prefer not to say',
    username,
    password: formData.password,
    phone: formData.phone || '',
    country: formData.country || 'United States'
  });
}

// Instant Email/Account Creation Helper (Immediately syncs to database and admin panel)
export async function createEmailAccount(data: {
  username?: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  password?: string;
}): Promise<any> {
  const res = await fetch('/api/accounts/create', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  });
  const resData = await safeJsonParse(res);
  if (!res.ok) throw new Error(resData.error || 'Failed to create email account');
  if (resData.user) {
    addStoredAccount({
      id: resData.user.id,
      email: resData.user.email,
      username: resData.user.username,
      name: resData.user.first_name ? `${resData.user.first_name} ${resData.user.last_name || ''}`.trim() : resData.user.username,
      token: getAuthToken() || '',
      avatar_url: resData.user.avatar_url,
      role: resData.user.role
    });
  }
  return resData;
}

// Login via Firebase with seamless Backend DB fallback for existing accounts & 2FA
export async function loginGoldUser(credentials: {
  identifier: string;
  password: string;
  totp_code?: string;
  backup_code?: string;
}): Promise<any> {
  const cleanId = (credentials.identifier || '').trim();
  const pass = credentials.password || '';

  // 1. If 2FA code is provided, verify directly against backend
  if (credentials.totp_code || credentials.backup_code) {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        identifier: cleanId,
        password: pass,
        totp_code: credentials.totp_code,
        backup_code: credentials.backup_code,
        client_accounts: getStoredAccounts()
      })
    });
    const data = await safeJsonParse(res);
    if (!res.ok) {
      throw new Error(data.error || 'Verification failed');
    }
    if (data.user) {
      const token = data.token || data.user.id;
      setAuthToken(token);
      setStoredUser(data.user);
      setStoredActiveEmail(data.user.email);
      addStoredAccount({
        id: data.user.id,
        email: data.user.email,
        username: data.user.username,
        name: data.user.first_name ? `${data.user.first_name} ${data.user.last_name || ''}`.trim() : (data.user.name || data.user.username),
        token,
        avatar_url: data.user.avatar_url,
        role: data.user.role
      });
      return { success: true, token, user: data.user };
    }
    return data;
  }

  // 2. Try firebaseLogin (which includes backend DB auto-sync)
  try {
    const fbRes = await firebaseLogin(cleanId, pass);

    // If backend 2FA or suspicious login detection is returned
    if (fbRes.requires_2fa || fbRes.suspicious_login) {
      return fbRes;
    }

    const token = fbRes.firebaseUser?.uid || fbRes.user?.id || getAuthToken() || 'auth_' + Date.now();
    const user = fbRes.user;

    setAuthToken(token);
    setStoredUser(user);
    setStoredActiveEmail(user.email);
    addStoredAccount({
      id: user.id || token,
      email: user.email,
      username: user.username || cleanId,
      name: user.first_name ? `${user.first_name} ${user.last_name || ''}`.trim() : (user.name || user.username || cleanId),
      token,
      avatar_url: user.avatar_url,
      role: user.role
    });

    return {
      success: true,
      token,
      user
    };
  } catch (err: any) {
    // 3. Fallback: Query backend directly if firebaseLogin threw an error
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          identifier: cleanId,
          password: pass,
          client_accounts: getStoredAccounts()
        })
      });
      const data = await safeJsonParse(res);

      if (data.requires_2fa || data.suspicious_login) {
        return data;
      }

      if (res.ok && data.user) {
        const token = data.token || data.user.id;
        setAuthToken(token);
        setStoredUser(data.user);
        setStoredActiveEmail(data.user.email);
        addStoredAccount({
          id: data.user.id,
          email: data.user.email,
          username: data.user.username,
          name: data.user.first_name ? `${data.user.first_name} ${data.user.last_name || ''}`.trim() : (data.user.name || data.user.username),
          token,
          avatar_url: data.user.avatar_url,
          role: data.user.role
        });
        return { success: true, token, user: data.user };
      }

      if (data.error) {
        throw new Error(data.error);
      }
    } catch (backendErr: any) {
      if (backendErr.message && !backendErr.message.includes('fetch') && !backendErr.message.includes('invalid-credential')) {
        throw backendErr;
      }
    }

    // Sanitize any remaining Firebase auth errors
    const rawMsg = err.message || '';
    if (
      rawMsg.includes('invalid-credential') ||
      rawMsg.includes('user-not-found') ||
      rawMsg.includes('wrong-password')
    ) {
      throw new Error('Invalid email or password. Please verify your credentials or click "Create Account".');
    } else if (rawMsg.includes('too-many-requests')) {
      throw new Error('Too many failed attempts. Please reset your password or try again later.');
    } else if (rawMsg.includes('user-disabled')) {
      throw new Error('This account has been disabled by an administrator.');
    }
    throw new Error(rawMsg || 'Login failed. Please check your credentials.');
  }
}

export async function loginUser(emailOrIdentifier: string, password: string): Promise<any> {
  return loginGoldUser({ identifier: emailOrIdentifier, password });
}

// 2FA Verification API
export async function verify2FALogin(params: {
  identifier?: string;
  email?: string;
  temp_auth_token?: string;
  code: string;
}): Promise<any> {
  const res = await fetch('/api/auth/verify-2fa', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params)
  });
  const data = await safeJsonParse(res);
  if (!res.ok) {
    throw new Error(data.error || 'Verification failed');
  }
  if (data.token && data.user) {
    setAuthToken(data.token);
    setStoredUser(data.user);
    setStoredActiveEmail(data.user.email);
    addStoredAccount({
      id: data.user.id,
      email: data.user.email,
      username: data.user.username,
      name: data.user.first_name ? `${data.user.first_name} ${data.user.last_name || ''}`.trim() : (data.user.name || data.user.username),
      token: data.token,
      avatar_url: data.user.avatar_url,
      role: data.user.role
    });
  }
  return data;
}

// Send 2FA Verification Code to Backup Email / Recovery Gmail
export async function sendEmail2FACode(params: {
  identifier?: string;
  email?: string;
  temp_auth_token?: string;
  backup_email?: string;
}): Promise<{ success: boolean; message: string; target_email: string; raw_target?: string }> {
  const res = await fetch('/api/auth/2fa/send-email-code', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params)
  });
  const data = await safeJsonParse(res);
  if (!res.ok) {
    throw new Error(data.error || 'Failed to send verification code');
  }
  return data;
}

// Forgot Password API
export async function requestPasswordReset(identifier: string): Promise<{ success: boolean; message: string; recovery_email?: string; reset_url?: string; reset_token?: string }> {
  const res = await fetch('/api/auth/forgot-password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier })
  });
  const data = await safeJsonParse(res);
  if (!res.ok) {
    throw new Error(data.error || 'Password reset request failed');
  }
  return data;
}

// Reset Password API
export async function confirmPasswordReset(params: {
  token: string;
  new_password: string;
  email?: string;
}): Promise<{ success: boolean; message: string; user?: UserProfile; token?: string }> {
  const res = await fetch('/api/auth/reset-password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params)
  });
  const data = await safeJsonParse(res);
  if (!res.ok) {
    throw new Error(data.error || 'Password reset failed');
  }
  if (data.token && data.user) {
    setAuthToken(data.token);
    setStoredUser(data.user);
    setStoredActiveEmail(data.user.email);
  }
  return data;
}

// Poll Login Attempt Status (for suspicious device screen)
export async function checkLoginAttemptStatus(attemptId: string): Promise<any> {
  const res = await fetch(`/api/security/login-attempts/${attemptId}/status`);
  return await safeJsonParse(res);
}

// Respond to Login Attempt (Approve, Block, or Verify Code)
export async function respondToLoginAttempt(
  attemptId: string,
  action: 'approve' | 'block' | 'verify_code',
  code?: string
): Promise<any> {
  const res = await fetch(`/api/security/login-attempts/${attemptId}/respond`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ action, code })
  });
  return await safeJsonParse(res);
}

// Check for incoming push approval requests on active session
export async function getPendingLoginAttempts(): Promise<LoginAttempt[]> {
  try {
    const res = await fetch('/api/security/login-attempts/pending', {
      headers: getHeaders()
    });
    return await safeJsonParse(res);
  } catch {
    return [];
  }
}

// Fetch Current Authenticated User
export async function fetchCurrentUser(): Promise<UserProfile | null> {
  const token = getAuthToken();
  if (!token) return null;
  try {
    const res = await fetch('/api/auth/me', { headers: getHeaders() });
    if (!res.ok) {
      if (res.status === 401) {
        try {
          const errData = await res.json();
          if (errData?.session_revoked || errData?.error === 'Session has been logged out or revoked' || errData?.error === 'Invalid token') {
            return null;
          }
        } catch {}
        return null;
      }
      // On 5xx or temporary network/server issues, preserve stored user
      return getStoredUser();
    }
    const data = await safeJsonParse(res);
    if (data?.user) {
      setStoredUser(data.user);
      return data.user;
    }
    return getStoredUser();
  } catch {
    return getStoredUser();
  }
}

export async function updateUserProfile(updates: Partial<UserProfile>): Promise<UserProfile> {
  const res = await fetch('/api/auth/profile', {
    method: 'PUT',
    headers: getHeaders(),
    body: JSON.stringify(updates)
  });
  const data = await safeJsonParse(res);
  if (!res.ok) throw new Error(data.error || 'Failed to update profile');
  if (data.user) {
    setStoredUser(data.user);
    addStoredAccount({
      id: data.user.id,
      email: data.user.email,
      username: data.user.username,
      name: data.user.first_name ? `${data.user.first_name} ${data.user.last_name || ''}`.trim() : (data.user.name || data.user.username),
      token: getAuthToken() || '',
      avatar_url: data.user.avatar_url,
      role: data.user.role
    });
  }
  return data.user;
}

// ================= SECURITY & 2FA =================

export async function setup2FA(): Promise<{ secret: string; otpauth_url: string; email: string }> {
  const res = await fetch('/api/security/2fa/setup', {
    method: 'POST',
    headers: getHeaders()
  });
  return await safeJsonParse(res);
}

export async function enable2FA(code: string, secret?: string): Promise<{ success: boolean; two_factor_enabled: boolean; backup_codes: string[]; user?: UserProfile }> {
  const res = await fetch('/api/security/2fa/enable', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ code, secret })
  });
  const data = await safeJsonParse(res);
  if (!res.ok) throw new Error(data.error || 'Failed to verify code');
  if (data.user) {
    setStoredUser(data.user);
  } else {
    const cur = getStoredUser();
    if (cur) {
      setStoredUser({ ...cur, two_factor_enabled: true, backup_codes: data.backup_codes });
    }
  }
  return data;
}

export async function disable2FA(): Promise<{ success: boolean; two_factor_enabled: boolean; user?: UserProfile }> {
  const res = await fetch('/api/security/2fa/disable', {
    method: 'POST',
    headers: getHeaders()
  });
  const data = await safeJsonParse(res);
  if (data.user) {
    setStoredUser(data.user);
  } else {
    const cur = getStoredUser();
    if (cur) {
      setStoredUser({ ...cur, two_factor_enabled: false });
    }
  }
  return data;
}

export async function regenerateBackupCodes(): Promise<{ backup_codes: string[]; user?: UserProfile }> {
  const res = await fetch('/api/security/backup-codes/regenerate', {
    method: 'POST',
    headers: getHeaders()
  });
  const data = await safeJsonParse(res);
  if (!res.ok) throw new Error(data.error || 'Failed to regenerate backup codes');
  if (data.user) {
    setStoredUser(data.user);
  } else if (data.backup_codes) {
    const cur = getStoredUser();
    if (cur) {
      setStoredUser({ ...cur, backup_codes: data.backup_codes });
    }
  }
  return data;
}

export async function fetchUserDevices(): Promise<UserDevice[]> {
  try {
    const res = await fetch('/api/security/sessions', { headers: getHeaders() });
    const data = await safeJsonParse(res);
    if (data?.sessions && Array.isArray(data.sessions)) {
      return data.sessions.map((s: any) => ({
        id: s.id || s.session_id,
        user_id: s.user_id,
        device_name: s.device || `${s.browser} on ${s.os}`,
        browser: s.browser,
        os: s.os,
        ip: s.ip_address || s.ip || '127.0.0.1',
        ip_address: s.ip_address || s.ip,
        city: s.city,
        country: s.country,
        device: s.device,
        session_token: s.session_token || s.token,
        location: [s.city, s.country].filter(Boolean).join(', ') || 'Unknown Location',
        last_active: s.last_active || s.last_active_at || s.created_at,
        is_trusted: true,
        is_current: Boolean(s.is_current),
        created_at: s.created_at
      }));
    }
    // Fallback to legacy devices endpoint
    const legRes = await fetch('/api/security/devices', { headers: getHeaders() });
    return await safeJsonParse(legRes);
  } catch {
    return [];
  }
}

export async function fetchUserSessions(): Promise<any[]> {
  try {
    const res = await fetch('/api/security/sessions', { headers: getHeaders() });
    const data = await safeJsonParse(res);
    return data?.sessions || [];
  } catch {
    return [];
  }
}

export async function revokeSession(sessionTokenOrId: string): Promise<boolean> {
  try {
    const res = await fetch('/api/security/sessions/revoke', {
      method: 'POST',
      headers: getHeaders(),
      body: JSON.stringify({ session_token: sessionTokenOrId, id: sessionTokenOrId })
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function revokeAllOtherDevices(): Promise<void> {
  await fetch('/api/security/devices/revoke-all', {
    method: 'POST',
    headers: getHeaders()
  });
}

export async function fetchCurrentActivity(): Promise<{ ip: string; city: string; country: string; device: string; last_active: string } | null> {
  try {
    const res = await fetch('/api/security/activity/current', { headers: getHeaders() });
    if (!res.ok) return null;
    return await safeJsonParse(res);
  } catch {
    return null;
  }
}

// ================= DRAFT AUTO-SAVE =================

export async function fetchDrafts(): Promise<Draft[]> {
  try {
    const res = await fetch('/api/drafts', { headers: getHeaders() });
    return await safeJsonParse(res);
  } catch {
    return [];
  }
}

export async function saveDraft(draft: {
  id?: string;
  to: string;
  cc?: string;
  bcc?: string;
  subject: string;
  body: string;
}): Promise<{ success: boolean; draft: Draft; saved_at_formatted: string }> {
  const res = await fetch('/api/drafts', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(draft)
  });
  return await safeJsonParse(res);
}

export async function deleteDraft(id: string): Promise<void> {
  await fetch(`/api/drafts/${id}`, {
    method: 'DELETE',
    headers: getHeaders()
  });
}

// ================= EMAILS & SYNC =================

export async function fetchEmails(emailAddress: string, folder: string = 'all'): Promise<EmailMessage[]> {
  try {
    const res = await fetch(`/api/emails/${encodeURIComponent(emailAddress)}?folder=${encodeURIComponent(folder)}`);
    const list = await safeJsonParse(res);
    const deletedIds = getDeletedEmailIds();
    const trashedIds = getTrashedEmailIds();

    if (Array.isArray(list)) {
      const normalized = list
        .map(normalizeEmail)
        .filter(em => {
          if (!em || !em.id) return false;
          if (em.status === 'deleted' || (em.folder as string) === 'deleted') return false;
          const msgId = ((em as any).messageId || em.raw?.messageId || '').trim().toLowerCase().replace(/^[<]+|[>]+$/g, '');
          return !deletedIds.has(em.id) && (!msgId || !deletedIds.has(msgId));
        })
        .map(em => (trashedIds.has(em.id) ? { ...em, folder: 'trash' as MailFolder, status: 'trash' as const } : em));

      if (folder === 'all' || folder === 'all_mail' || folder === 'all_inboxes') {
        normalized.sort((a, b) => new Date(b.received_at || b.created_at || 0).getTime() - new Date(a.received_at || a.created_at || 0).getTime());
        setCachedEmails(emailAddress, normalized);
        return normalized;
      }
      return normalized;
    }
    return getCachedEmails(emailAddress);
  } catch {
    return getCachedEmails(emailAddress);
  }
}

export async function simulateInboundEmail(payload?: {
  to?: string;
  from?: string;
  sender_name?: string;
  subject?: string;
  body_html?: string;
  body_text?: string;
}): Promise<any> {
  const res = await fetch('/api/emails/simulate-inbound', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(payload || { to: getStoredActiveEmail() })
  });
  return await safeJsonParse(res);
}

export async function syncEmails(email?: string): Promise<{ success: boolean; new_emails_synced: number; total_emails: number; synced_at: string }> {
  const res = await fetch('/api/emails/sync', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ email: email || getStoredActiveEmail() })
  });
  return await safeJsonParse(res);
}

export async function sendEmail(payload: {
  to: string;
  cc?: string;
  bcc?: string;
  subject: string;
  body: string;
  sender?: string;
  scheduled_for?: string;
  draft_id?: string;
}): Promise<any> {
  const res = await fetch('/api/emails/send', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(payload)
  });
  const data = await safeJsonParse(res);
  if (!res.ok) throw new Error(data.error || 'Failed to send email');
  return data;
}

export async function updateEmailStatus(
  id: string,
  updates: { is_read?: boolean; is_starred?: boolean; folder?: MailFolder }
): Promise<any> {
  if (updates.folder === 'trash') {
    setTrashedEmailId(id, true);
  } else if (updates.folder) {
    setTrashedEmailId(id, false);
  }

  const res = await fetch(`/api/emails/${id}`, {
    method: 'PATCH',
    headers: getHeaders(),
    body: JSON.stringify(updates)
  });
  return await safeJsonParse(res);
}

export async function restoreEmail(id: string): Promise<any> {
  setTrashedEmailId(id, false);
  const res = await fetch(`/api/emails/${id}/restore`, {
    method: 'POST',
    headers: getHeaders()
  });
  return await safeJsonParse(res);
}

export async function deleteEmail(id: string, permanent: boolean = false): Promise<any> {
  if (permanent) {
    setDeletedEmailId(id);
    setTrashedEmailId(id, false);
  } else {
    setTrashedEmailId(id, true);
  }

  const res = await fetch(`/api/emails/${id}?permanent=${permanent}`, {
    method: 'DELETE',
    headers: getHeaders()
  });
  return await safeJsonParse(res);
}

export async function emptyTrash(emailAddress?: string): Promise<any> {
  const res = await fetch('/api/emails/trash/empty', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ email: emailAddress || getStoredActiveEmail() })
  });
  return await safeJsonParse(res);
}

export async function batchEmailAction(
  ids: string[],
  action: 'trash' | 'restore' | 'delete_permanent' | 'mark_read' | 'mark_unread'
): Promise<any> {
  if (action === 'delete_permanent') {
    for (const id of ids) {
      setDeletedEmailId(id);
      setTrashedEmailId(id, false);
    }
  } else if (action === 'trash') {
    for (const id of ids) {
      setTrashedEmailId(id, true);
    }
  } else if (action === 'restore') {
    for (const id of ids) {
      setTrashedEmailId(id, false);
    }
  }

  const res = await fetch('/api/emails/batch-action', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ ids, action })
  });
  return await safeJsonParse(res);
}

// ================= OAUTH 2.0 PROVIDER =================

export async function fetchOAuthClients(activeEmail?: string): Promise<OAuthClient[]> {
  try {
    const headers: Record<string, string> = { ...(getHeaders() as Record<string, string>) };
    if (activeEmail) {
      headers['x-user-email'] = activeEmail;
    }
    const res = await fetch('/api/oauth/list-clients', { headers });
    const data = await safeJsonParse(res);
    if (data && Array.isArray(data.clients)) {
      return data.clients;
    }
    const res2 = await fetch('/api/oauth/clients', { headers });
    return await safeJsonParse(res2);
  } catch {
    return [];
  }
}

export async function regenerateOAuthClientSecret(clientId: string): Promise<{ client_secret: string }> {
  const res = await fetch('/api/oauth/regenerate-secret', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: clientId })
  });
  return await safeJsonParse(res);
}

export async function createOAuthClient(data: {
  app_name: string;
  redirect_uri: string;
  logo_url?: string;
  website_url?: string;
}): Promise<{ success: boolean; client: OAuthClient }> {
  const res = await fetch('/api/oauth/clients', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(data)
  });
  const parsed = await safeJsonParse(res);
  if (!res.ok) throw new Error(parsed.error || 'Failed to create OAuth client');
  return parsed;
}

export async function authorizeOAuthConsent(data: {
  client_id: string;
  redirect_uri: string;
  scope: string;
  state?: string;
  user_id?: string;
  email?: string;
}): Promise<{ success: boolean; redirect_url: string; code: string; goldmailer_id?: string; email?: string }> {
  const res = await fetch('/api/oauth/authorize', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(data)
  });
  const parsed = await safeJsonParse(res);
  if (!res.ok) throw new Error(parsed.error || 'OAuth authorization failed');
  return parsed;
}

export async function exchangeOAuthToken(data: {
  code: string;
  client_id: string;
  client_secret: string;
  redirect_uri: string;
}): Promise<any> {
  const res = await fetch('/api/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  });
  return await safeJsonParse(res);
}

export async function fetchOAuthUserInfo(accessToken: string): Promise<any> {
  const res = await fetch('/api/oauth/userinfo', {
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  return await safeJsonParse(res);
}

// ================= ADMIN APIS (/admin - 20 FEATURES) =================

// 1. Overview
export async function fetchAdminOverview(): Promise<AdminOverviewStats> {
  const res = await fetch('/api/admin/overview', { headers: getHeaders() });
  return await safeJsonParse(res);
}

// 2. User Management
export async function fetchAdminUsers(search?: string): Promise<UserProfile[]> {
  const query = search ? `?search=${encodeURIComponent(search)}` : '';
  const res = await fetch(`/api/admin/users${query}`, { headers: getHeaders() });
  return await safeJsonParse(res);
}

export async function createAdminUser(data: {
  firstName: string;
  lastName?: string;
  username: string;
  email?: string;
  password: string;
  role?: string;
  plan?: string;
}): Promise<any> {
  const res = await fetch('/api/admin/users', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(data)
  });
  return await safeJsonParse(res);
}

export async function updateAdminUser(id: string, data: any): Promise<any> {
  const res = await fetch(`/api/admin/users/${id}`, {
    method: 'PUT',
    headers: getHeaders(),
    body: JSON.stringify(data)
  });
  return await safeJsonParse(res);
}

export async function deleteAdminUser(id: string): Promise<any> {
  const res = await fetch(`/api/admin/users/${id}`, {
    method: 'DELETE',
    headers: getHeaders()
  });
  return await safeJsonParse(res);
}

// 3. Email Accounts
export async function fetchAdminEmailAccounts(): Promise<any[]> {
  const res = await fetch('/api/admin/email-accounts', { headers: getHeaders() });
  return await safeJsonParse(res);
}

// 4. Ban / Suspend Users
export async function toggleBanUser(id: string, isBanned?: boolean, reason?: string): Promise<any> {
  const res = await fetch(`/api/admin/users/${id}/ban`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ is_banned: isBanned, reason })
  });
  return await safeJsonParse(res);
}

// 5. Email Logs
export async function fetchAdminEmailLogs(): Promise<any[]> {
  const res = await fetch('/api/admin/email-logs', { headers: getHeaders() });
  return await safeJsonParse(res);
}

// 6. Storage Management
export async function fetchAdminStorage(): Promise<any> {
  const res = await fetch('/api/admin/storage', { headers: getHeaders() });
  return await safeJsonParse(res);
}

export async function updateAdminStorageLimit(id: string, limitGb: number): Promise<any> {
  const res = await fetch(`/api/admin/storage/${id}`, {
    method: 'PUT',
    headers: getHeaders(),
    body: JSON.stringify({ limitGb })
  });
  return await safeJsonParse(res);
}

// 7. Subscriptions & Plans
export async function fetchAdminSubscriptions(): Promise<any> {
  const res = await fetch('/api/admin/subscriptions', { headers: getHeaders() });
  return await safeJsonParse(res);
}

export async function updateAdminSubscription(id: string, plan: string, status?: string): Promise<any> {
  const res = await fetch(`/api/admin/subscriptions/${id}`, {
    method: 'PUT',
    headers: getHeaders(),
    body: JSON.stringify({ plan, status })
  });
  return await safeJsonParse(res);
}

// 8. Payments & Invoices
export async function fetchAdminPayments(): Promise<AdminPaymentItem[]> {
  const res = await fetch('/api/admin/payments', { headers: getHeaders() });
  return await safeJsonParse(res);
}

export async function recordAdminPayment(data: any): Promise<any> {
  const res = await fetch('/api/admin/payments', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(data)
  });
  return await safeJsonParse(res);
}

// 9. Domains Management
export async function fetchAdminDomains(): Promise<AdminDomainItem[]> {
  const res = await fetch('/api/admin/domains', { headers: getHeaders() });
  return await safeJsonParse(res);
}

export async function addAdminDomain(domain: string): Promise<any> {
  const res = await fetch('/api/admin/domains', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ domain })
  });
  return await safeJsonParse(res);
}

export async function verifyAdminDomain(id: string): Promise<any> {
  const res = await fetch(`/api/admin/domains/${id}/verify`, {
    method: 'POST',
    headers: getHeaders()
  });
  return await safeJsonParse(res);
}

export async function deleteAdminDomain(id: string): Promise<any> {
  const res = await fetch(`/api/admin/domains/${id}`, {
    method: 'DELETE',
    headers: getHeaders()
  });
  return await safeJsonParse(res);
}

// 10. System Health
export async function fetchAdminSystemHealth(): Promise<AdminSystemHealth> {
  const res = await fetch('/api/admin/system-health', { headers: getHeaders() });
  return await safeJsonParse(res);
}

// 11. Reports & Analytics
export async function fetchAdminAnalytics(): Promise<any> {
  const res = await fetch('/api/admin/analytics', { headers: getHeaders() });
  return await safeJsonParse(res);
}

// 12. Support Tickets
export async function fetchAdminSupportTickets(): Promise<AdminSupportTicket[]> {
  const res = await fetch('/api/admin/support-tickets', { headers: getHeaders() });
  return await safeJsonParse(res);
}

export async function replyAdminSupportTicket(id: string, content: string, status?: string): Promise<any> {
  const res = await fetch(`/api/admin/support-tickets/${id}/reply`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ content, status })
  });
  return await safeJsonParse(res);
}

export async function updateAdminSupportTicketStatus(id: string, status: string): Promise<any> {
  const res = await fetch(`/api/admin/support-tickets/${id}/status`, {
    method: 'PATCH',
    headers: getHeaders(),
    body: JSON.stringify({ status })
  });
  return await safeJsonParse(res);
}

export async function submitUserSupportTicket(data: {
  userEmail: string;
  userName?: string;
  subject: string;
  category?: string;
  priority?: string;
  message: string;
}): Promise<any> {
  const res = await fetch('/api/support/tickets', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(data)
  });
  return await safeJsonParse(res);
}

// 13. Spam & Security
export async function fetchAdminSecurity(): Promise<any> {
  const res = await fetch('/api/admin/security', { headers: getHeaders() });
  return await safeJsonParse(res);
}

export async function blockAdminIp(ip: string, reason?: string): Promise<any> {
  const res = await fetch('/api/admin/security/block-ip', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ ip, reason })
  });
  return await safeJsonParse(res);
}

export async function unblockAdminIp(ip: string): Promise<any> {
  const res = await fetch('/api/admin/security/unblock-ip', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ ip })
  });
  return await safeJsonParse(res);
}

// 14. Trash Recovery
export async function fetchAdminTrashRecovery(): Promise<any> {
  const res = await fetch('/api/admin/trash-recovery', { headers: getHeaders() });
  return await safeJsonParse(res);
}

export async function recoverAdminEmail(id: string): Promise<any> {
  const res = await fetch(`/api/admin/trash-recovery/recover-email/${id}`, {
    method: 'POST',
    headers: getHeaders()
  });
  return await safeJsonParse(res);
}

// 15. Settings
export async function fetchAdminSiteSettings(): Promise<AdminSiteSettings> {
  const res = await fetch('/api/admin/settings', { headers: getHeaders() });
  return await safeJsonParse(res);
}

export async function updateAdminSiteSettings(settings: Partial<AdminSiteSettings>): Promise<any> {
  const res = await fetch('/api/admin/settings', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(settings)
  });
  return await safeJsonParse(res);
}

// 16. Admin Roles
export async function fetchAdminRoles(): Promise<AdminRoleStaff[]> {
  const res = await fetch('/api/admin/roles', { headers: getHeaders() });
  return await safeJsonParse(res);
}

export async function addAdminRole(data: { email: string; name: string; role?: string; permissions?: string[] }): Promise<any> {
  const res = await fetch('/api/admin/roles', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(data)
  });
  return await safeJsonParse(res);
}

export async function deleteAdminRole(id: string): Promise<any> {
  const res = await fetch(`/api/admin/roles/${id}`, {
    method: 'DELETE',
    headers: getHeaders()
  });
  return await safeJsonParse(res);
}

// 17. Broadcast Notifications
export async function fetchAdminBroadcasts(): Promise<AdminBroadcastItem[]> {
  const res = await fetch('/api/admin/notifications', { headers: getHeaders() });
  return await safeJsonParse(res);
}

export async function sendAdminBroadcast(title: string, message: string, target?: string): Promise<any> {
  const res = await fetch('/api/admin/notifications/broadcast', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ title, message, target })
  });
  return await safeJsonParse(res);
}

// 18. Backup & Restore
export async function triggerAdminBackupDownload(): Promise<void> {
  const token = getAuthToken();
  window.open(`/api/admin/backup?token=${token}`, '_blank');
}

export async function restoreAdminBackup(jsonString: string): Promise<any> {
  const res = await fetch('/api/admin/backup/restore', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ jsonString })
  });
  return await safeJsonParse(res);
}

// 18b. Firebase Account Sync / Export / Import
export async function syncAccountsToFirebase(extraAccounts?: any[]): Promise<{
  success: boolean;
  message: string;
  synced?: number;
  total?: number;
  failed?: number;
}> {
  const payload = Array.isArray(extraAccounts) && extraAccounts.length > 0
    ? extraAccounts
    : getStoredAccounts();
  const res = await fetch('/api/admin/sync-to-firebase', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ accounts: payload })
  });
  const data = await safeJsonParse(res);
  if (!res.ok) throw new Error(data.error || 'Failed to sync accounts to Firebase');
  return data;
}

export async function exportAccountsBackup(): Promise<{
  exported_at: string;
  count: number;
  accounts: any[];
}> {
  const res = await fetch('/api/admin/export-accounts', {
    headers: getHeaders()
  });
  const data = await safeJsonParse(res);
  if (!res.ok) throw new Error(data.error || 'Failed to export accounts');
  return data;
}

export async function importAccountsBackup(accounts: any[]): Promise<{
  success: boolean;
  message?: string;
  imported?: number;
  synced?: number;
}> {
  const res = await fetch('/api/admin/import-accounts', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ accounts })
  });
  const data = await safeJsonParse(res);
  if (!res.ok) throw new Error(data.error || 'Failed to import accounts');
  return data;
}

// 19. API Keys
export async function fetchAdminApiKeys(): Promise<any> {
  const res = await fetch('/api/admin/api-keys', { headers: getHeaders() });
  return await safeJsonParse(res);
}

export async function updateAdminApiKeys(keys: any): Promise<any> {
  const res = await fetch('/api/admin/api-keys', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(keys)
  });
  return await safeJsonParse(res);
}

// 20. Activity Logs
export async function fetchAdminActivityLogs(): Promise<AdminActivityLogItem[]> {
  const res = await fetch('/api/admin/activity-logs', { headers: getHeaders() });
  return await safeJsonParse(res);
}

// ================= PHONE NUMBER & SMS CLIENT APIS =================

export async function fetchUserPhoneNumbers(): Promise<{
  success: boolean;
  numbers: UserPhoneNumber[];
  isAdmin?: boolean;
  adminNumber?: string;
  isTelnyxConfigured: boolean;
}> {
  try {
    const res = await fetch('/api/phone/numbers', { headers: getHeaders() });
    const data = await safeJsonParse(res);
    return {
      ...data,
      isTelnyxConfigured: Boolean(data.isTelnyxConfigured)
    };
  } catch {
    return {
      success: false,
      numbers: [],
      isTelnyxConfigured: false
    };
  }
}

export async function fetchAvailablePhoneNumbers(): Promise<AvailablePhoneNumber[]> {
  try {
    const res = await fetch('/api/phone/available', { headers: getHeaders() });
    const data = await safeJsonParse(res);
    return data.availableNumbers || [];
  } catch {
    return [];
  }
}

export async function createPhoneBuyIntent(phoneNumber: string): Promise<{
  success: boolean;
  orderId?: string;
  invoiceUrl?: string;
  amount?: number;
  currency?: string;
  isAdmin?: boolean;
  error?: string;
}> {
  const res = await fetch('/api/phone/buy-intent', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ phoneNumber })
  });
  return await safeJsonParse(res);
}

export async function activatePhoneNumber(phoneNumber: string, friendlyName?: string): Promise<{
  success: boolean;
  message?: string;
  number?: UserPhoneNumber;
  error?: string;
}> {
  const res = await fetch('/api/phone/buy-number', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ phoneNumber, friendlyName })
  });
  return await safeJsonParse(res);
}

export async function extendPhoneSubscription(phoneNumber?: string): Promise<{
  success: boolean;
  message?: string;
  number?: UserPhoneNumber;
  error?: string;
}> {
  const res = await fetch('/api/phone/extend', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ phoneNumber })
  });
  return await safeJsonParse(res);
}

export async function fetchPhoneContacts(): Promise<PhoneContact[]> {
  try {
    const res = await fetch('/api/phone/contacts', { headers: getHeaders() });
    const data = await safeJsonParse(res);
    return Array.isArray(data.contacts) ? data.contacts : [];
  } catch {
    return [];
  }
}

export async function savePhoneContact(contact: { name: string; phoneNumber: string; notes?: string }): Promise<PhoneContact> {
  const res = await fetch('/api/phone/contacts', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(contact)
  });
  const data = await safeJsonParse(res);
  if (!res.ok) throw new Error(data.error || 'Failed to save contact');
  return data.contact;
}

export async function deletePhoneContact(id: string): Promise<void> {
  await fetch(`/api/phone/contacts/${id}`, {
    method: 'DELETE',
    headers: getHeaders()
  });
}

export async function fetchSmsInbox(): Promise<SMSMessage[]> {
  try {
    const res = await fetch('/api/phone/sms', { headers: getHeaders() });
    const data = await safeJsonParse(res);
    return Array.isArray(data.messages) ? data.messages : [];
  } catch {
    return [];
  }
}

export async function sendSmsMessage(payload: {
  to: string;
  body: string;
  from?: string;
}): Promise<{ success: boolean; messageSid?: string; sms?: SMSMessage; error?: string }> {
  const res = await fetch('/api/phone/send-sms', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(payload)
  });
  const data = await safeJsonParse(res);
  if (!res.ok) throw new Error(data.error || 'Failed to send SMS');
  return data;
}

export async function markSmsAsRead(id: string): Promise<void> {
  await fetch(`/api/phone/sms/${id}/read`, {
    method: 'PATCH',
    headers: getHeaders()
  });
}

export async function deleteSms(id: string): Promise<void> {
  await fetch(`/api/phone/sms/${id}`, {
    method: 'DELETE',
    headers: getHeaders()
  });
}

export async function clearAllSms(): Promise<void> {
  await fetch('/api/phone/sms', {
    method: 'DELETE',
    headers: getHeaders()
  });
}

export async function fetchPhoneCalls(): Promise<PhoneCall[]> {
  try {
    const res = await fetch('/api/phone/calls', { headers: getHeaders() });
    const data = await safeJsonParse(res);
    return Array.isArray(data.calls) ? data.calls : [];
  } catch {
    return [];
  }
}

export async function makePhoneCall(payload: {
  to: string;
  from?: string;
}): Promise<{ success: boolean; callSid?: string; call?: PhoneCall; error?: string }> {
  const res = await fetch('/api/phone/call', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(payload)
  });
  const data = await safeJsonParse(res);
  if (!res.ok) throw new Error(data.error || 'Failed to place phone call');
  return data;
}

export async function deletePhoneCall(id: string): Promise<void> {
  await fetch(`/api/phone/calls/${id}`, {
    method: 'DELETE',
    headers: getHeaders()
  });
}

export async function clearAllPhoneCalls(): Promise<void> {
  await fetch('/api/phone/calls', {
    method: 'DELETE',
    headers: getHeaders()
  });
}

export async function provisionAdminNumber(payload?: { phoneNumber?: string; friendlyName?: string }): Promise<{
  success: boolean;
  message?: string;
  error?: string;
  number?: UserPhoneNumber;
}> {
  const res = await fetch('/api/admin/provision-number', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(payload || {})
  });
  const data = await safeJsonParse(res);
  if (!res.ok) throw new Error(data.error || 'Failed to provision number');
  return data;
}

export async function fetchAdminTelnyxStatus(): Promise<{
  isConfigured: boolean;
  apiKey: string;
  hasApiKey: boolean;
  phoneNumber: string;
  messagingProfileId: string;
  voiceAppId: string;
  webhookUrl: string;
  projectId?: string;
  spaceUrl?: string;
  hasApiToken?: boolean;
}> {
  const res = await fetch('/api/admin/telnyx/status', {
    headers: getHeaders()
  });
  return safeJsonParse(res);
}

export async function updateAdminTelnyxConfig(payload: {
  apiKey?: string;
  phoneNumber?: string;
  messagingProfileId?: string;
  voiceAppId?: string;
  publicKey?: string;
}): Promise<{ success: boolean; message: string; isConfigured: boolean; phoneNumber: string }> {
  const res = await fetch('/api/admin/telnyx/config', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(payload)
  });
  const data = await safeJsonParse(res);
  if (!res.ok) throw new Error(data.error || 'Failed to update Telnyx configuration');
  return data;
}

export async function testAdminTelnyxConnection(payload?: {
  apiKey?: string;
  phoneNumber?: string;
  messagingProfileId?: string;
  voiceAppId?: string;
}): Promise<{
  success: boolean;
  account?: any;
  activeNumbers?: any[];
  availableNumbersCount?: number;
  error?: string;
  message?: string;
}> {
  const res = await fetch('/api/admin/telnyx/test', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(payload || {})
  });
  const data = await safeJsonParse(res);
  if (!res.ok) throw new Error(data.error || 'Failed to test Telnyx connection');
  return data;
}

// ================= WALLET & MANUAL RECHARGE APIS =================

export async function fetchUserWallet(): Promise<{
  success: boolean;
  coins: number;
  unlimited: boolean;
  expiresAt: string;
  daysRemaining: number;
  numbersCount: number;
  transactions: any[];
}> {
  const res = await fetch('/api/wallet', {
    headers: getHeaders()
  });
  return safeJsonParse(res);
}

export async function rechargeWallet(payload: {
  amount: number;
  phoneNumber?: string;
}): Promise<{
  success: boolean;
  orderId?: string;
  amount?: number;
  networkFee?: number;
  totalPrice?: number;
  coins?: number;
  days?: number;
  phoneNumber?: string | null;
  invoiceUrl?: string;
  invoiceId?: string;
  error?: string;
}> {
  const res = await fetch('/api/wallet/recharge', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(payload)
  });
  const data = await safeJsonParse(res);
  if (!res.ok) throw new Error(data.error || 'Failed to generate recharge invoice');
  return data;
}

export async function triggerRentCron(): Promise<{
  success: boolean;
  message: string;
  rentDeductionsCount: number;
  suspendedCount: number;
}> {
  const res = await fetch('/api/cron/deduct-rent', {
    method: 'POST',
    headers: getHeaders()
  });
  return safeJsonParse(res);
}

// ================= E-SIM CARD API =================

export async function fetchUserEsim(phoneNumber?: string): Promise<{
  success: boolean;
  esim?: any;
  error?: string;
}> {
  const query = phoneNumber ? `?phoneNumber=${encodeURIComponent(phoneNumber)}` : '';
  const res = await fetch(`/api/phone/esim${query}`, {
    headers: getHeaders()
  });
  return safeJsonParse(res);
}

// ================= CONNECTED EMAILS & GOOGLE AUTO-FORWARD =================

export async function fetchConnectedEmails(userId?: string): Promise<ConnectedEmail[]> {
  const query = userId ? `?userId=${encodeURIComponent(userId)}` : '';
  const res = await fetch(`/api/connected-emails${query}`, {
    headers: getHeaders()
  });
  const data = await safeJsonParse(res);
  return data.connectedEmails || [];
}

export async function requestConnectedEmailVerification(email: string, userId?: string): Promise<{
  success: boolean;
  message: string;
  code?: string;
}> {
  const res = await fetch('/api/connected-emails/request-verification', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ email, userId })
  });
  const data = await safeJsonParse(res);
  if (!res.ok) throw new Error(data.error || 'Failed to request verification');
  return data;
}

export async function verifyConnectedEmailCode(email: string, code: string, userId?: string): Promise<{
  success: boolean;
  connectedEmail: ConnectedEmail;
  message?: string;
}> {
  const res = await fetch('/api/connected-emails/verify-code', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ email, code, userId })
  });
  const data = await safeJsonParse(res);
  if (!res.ok) throw new Error(data.error || 'Failed to verify code');
  return data;
}

export async function deleteConnectedEmail(id: string): Promise<boolean> {
  const res = await fetch(`/api/connected-emails/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: getHeaders()
  });
  const data = await safeJsonParse(res);
  return Boolean(data.success);
}

export async function syncConnectedEmail(id: string): Promise<{
  success: boolean;
  importedCount: number;
  message: string;
}> {
  const res = await fetch(`/api/connected-emails/${encodeURIComponent(id)}/sync`, {
    method: 'POST',
    headers: getHeaders()
  });
  const data = await safeJsonParse(res);
  if (!res.ok) throw new Error(data.error || 'Sync failed');
  return data;
}

export async function toggleConnectedEmailForwarding(id: string, enabled: boolean): Promise<ConnectedEmail> {
  const res = await fetch(`/api/connected-emails/${encodeURIComponent(id)}/toggle`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ enabled })
  });
  const data = await safeJsonParse(res);
  if (!res.ok) throw new Error(data.error || 'Failed to toggle forwarding');
  return data.connectedEmail;
}

export async function fetchGoogleOAuthConfig(): Promise<{
  redirect_uri: string;
  javascript_origin: string;
  is_configured: boolean;
  client_id?: string;
}> {
  const res = await fetch('/api/auth/google/config', {
    headers: getHeaders()
  });
  return safeJsonParse(res);
}

export async function saveGoogleOAuthConfig(clientId: string, clientSecret: string): Promise<{ success: boolean; message: string }> {
  const res = await fetch('/api/auth/google/config', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ clientId, clientSecret })
  });
  const data = await safeJsonParse(res);
  if (!res.ok) throw new Error(data.error || 'Failed to save Google OAuth configuration');
  return data;
}

// ================= GOLDMAILER OUTBOUND EMAIL FORWARDING (FIRESTORE DATA LAYER) =================

export async function fetchForwardingSettings(): Promise<ForwardingSettings> {
  const uid = auth.currentUser?.uid;
  if (uid) {
    try {
      const snap = await getDoc(doc(db, "users", uid));
      if (snap.exists()) {
        const data = snap.data();
        const fwd = data.forwarding || {
          enabled: Boolean(data.forwarding_enabled),
          forwardTo: data.forwarding_email || '',
          keepCopy: true
        };
        const forwardTo = fwd.forwardTo || data.forwarding_email || '';
        return {
          forwarding_enabled: Boolean(fwd.enabled),
          forwarding_email: forwardTo,
          forwarding_action: data.forwarding_action || 'keep',
          forwarding_addresses: Array.isArray(data.forwarding_addresses) && data.forwarding_addresses.length > 0
            ? data.forwarding_addresses
            : (forwardTo ? [{ email: forwardTo, verified: true, added_at: new Date().toISOString() }] : [])
        };
      }
    } catch (err) {
      console.warn("Firestore fetchForwardingSettings note:", err);
    }
  }

  try {
    const res = await fetch('/api/forwarding', {
      headers: getHeaders()
    });
    const data = await safeJsonParse(res);
    if (res.ok) {
      return {
        forwarding_enabled: Boolean(data.forwarding_enabled),
        forwarding_email: data.forwarding_email || '',
        forwarding_action: data.forwarding_action || 'keep',
        forwarding_addresses: Array.isArray(data.forwarding_addresses) ? data.forwarding_addresses : []
      };
    }
  } catch {}

  return {
    forwarding_enabled: false,
    forwarding_email: '',
    forwarding_action: 'keep',
    forwarding_addresses: []
  };
}

export async function addForwardingAddress(email: string): Promise<{ success: boolean; message: string; code?: string }> {
  const res = await fetch('/api/forwarding/addresses/add', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ email: email.trim().toLowerCase() })
  });
  const data = await safeJsonParse(res);
  if (!res.ok) throw new Error(data.error || 'Failed to add forwarding address');
  return data;
}

export async function verifyForwardingAddress(email: string, code: string): Promise<{ success: boolean; message: string; forwarding_addresses: ForwardingAddress[] }> {
  const cleanEmail = email.trim().toLowerCase();
  const uid = auth.currentUser?.uid;
  if (uid) {
    try {
      const forwardingObj = {
        enabled: true,
        forwardTo: cleanEmail,
        keepCopy: true
      };
      await updateDoc(doc(db, "users", uid), {
        forwarding: forwardingObj,
        forwarding_enabled: true,
        forwarding_email: cleanEmail
      });
    } catch (err) {
      console.warn("Firestore updateDoc forward verify note:", err);
    }
  }

  const res = await fetch('/api/forwarding/addresses/verify', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ email: cleanEmail, code: code.trim() })
  });
  const data = await safeJsonParse(res);
  if (!res.ok) throw new Error(data.error || 'Failed to verify forwarding address');
  return data;
}

export async function updateForwardingSettings(settings: {
  enabled: boolean;
  forwarding_email?: string;
  action: 'keep' | 'read' | 'archive' | 'delete';
}): Promise<{ success: boolean; message: string; settings: any }> {
  const uid = auth.currentUser?.uid;
  const forwardingObj = {
    enabled: Boolean(settings.enabled),
    forwardTo: (settings.forwarding_email || '').trim().toLowerCase(),
    keepCopy: true
  };

  if (uid) {
    try {
      await updateDoc(doc(db, "users", uid), {
        forwarding: forwardingObj,
        forwarding_enabled: forwardingObj.enabled,
        forwarding_email: forwardingObj.forwardTo,
        forwarding_action: settings.action || 'keep'
      });
    } catch (err) {
      console.warn("Firestore updateDoc forwarding error:", err);
    }
  }

  try {
    const res = await fetch('/api/forwarding/settings', {
      method: 'POST',
      headers: getHeaders(),
      body: JSON.stringify(settings)
    });
    const data = await safeJsonParse(res);
    if (res.ok) return data;
  } catch {}

  return {
    success: true,
    message: 'Forwarding settings saved successfully in Firestore',
    settings: {
      forwarding_enabled: forwardingObj.enabled,
      forwarding_email: forwardingObj.forwardTo,
      forwarding_action: settings.action
    }
  };
}

export async function deleteForwardingAddress(email: string): Promise<{ success: boolean; message: string }> {
  const res = await fetch(`/api/forwarding/addresses/${encodeURIComponent(email)}`, {
    method: 'DELETE',
    headers: getHeaders()
  });
  const data = await safeJsonParse(res);
  if (!res.ok) throw new Error(data.error || 'Failed to delete forwarding address');
  return data;
}

export async function testForwardingDelivery(): Promise<{ success: boolean; message: string }> {
  const res = await fetch('/api/forwarding/test', {
    method: 'POST',
    headers: getHeaders()
  });
  const data = await safeJsonParse(res);
  if (!res.ok) throw new Error(data.error || 'Failed to trigger test forward');
  return data;
}

export async function forwardEmailDirectly(data: {
  emailId: string;
  toEmail: string;
  note?: string;
}): Promise<{ success: boolean; message: string }> {
  const res = await fetch(`/api/emails/${encodeURIComponent(data.emailId)}/forward`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ to: data.toEmail, note: data.note })
  });
  const parsed = await safeJsonParse(res);
  if (!res.ok) throw new Error(parsed.error || 'Failed to forward email');
  return parsed;
}


