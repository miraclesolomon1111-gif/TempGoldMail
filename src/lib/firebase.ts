// Import the functions you need from the SDKs you need
import { initializeApp, getApps, getApp } from "firebase/app";
import {
  getAuth,
  setPersistence,
  indexedDBLocalPersistence,
  browserLocalPersistence,
  onAuthStateChanged,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signOut,
  updatePassword,
  sendPasswordResetEmail,
  User as FirebaseUser
} from "firebase/auth";
import {
  getFirestore,
  doc,
  setDoc,
  getDoc,
  updateDoc,
  deleteDoc,
  collection,
  query,
  where,
  onSnapshot,
  addDoc,
  getDocs,
  Unsubscribe
} from "firebase/firestore";
import { getAnalytics, isSupported, Analytics } from "firebase/analytics";
import { EmailMessage, UserProfile, MailFolder } from "../types";

// Safe dynamic environment variable resolver
const getEnvVal = (key: string, fallback: string): string => {
  try {
    if (typeof import.meta !== 'undefined' && (import.meta as any).env && (import.meta as any).env[key]) {
      return String((import.meta as any).env[key]);
    }
  } catch {}
  try {
    if (typeof process !== 'undefined' && process.env && process.env[key]) {
      return String(process.env[key]);
    }
  } catch {}
  return fallback;
};

// Your web app's Firebase configuration with env var fallbacks
export const firebaseConfig = {
  apiKey: getEnvVal("VITE_FIREBASE_API_KEY", "AIzaSyDRWzRgWbAjVI-mYXGnLDc9Ea9ST2IGyiw"),
  authDomain: getEnvVal("VITE_FIREBASE_AUTH_DOMAIN", "myassetpay-24c2d.firebaseapp.com"),
  projectId: getEnvVal("VITE_FIREBASE_PROJECT_ID", "myassetpay-24c2d"),
  storageBucket: getEnvVal("VITE_FIREBASE_STORAGE_BUCKET", "myassetpay-24c2d.firebasestorage.app"),
  messagingSenderId: getEnvVal("VITE_FIREBASE_MESSAGING_SENDER_ID", "914618622784"),
  appId: getEnvVal("VITE_FIREBASE_APP_ID", "1:914618622784:web:868b35828e4eb2419f50a5"),
  measurementId: getEnvVal("VITE_FIREBASE_MEASUREMENT_ID", "G-4YPZR6HX9Z")
};

// Initialize Firebase
export const app = getApps().length === 0 ? initializeApp(firebaseConfig) : getApp();
export const auth = getAuth(app);
export const db = getFirestore(app);

export {
  doc,
  setDoc,
  getDoc,
  updateDoc,
  deleteDoc,
  collection,
  query,
  where,
  onSnapshot,
  addDoc,
  getDocs
};

// 2. Set Firebase Auth Persistence: prune any old oversized localStorage cache first, then use IndexedDB
if (typeof window !== "undefined") {
  try {
    // Purge any bloated legacy email cache keys from localStorage to prevent quota exhaustion
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k && (k.startsWith('goldmail_cached_emails_') || k.startsWith('cached_emails_'))) {
        localStorage.removeItem(k);
      }
    }
  } catch {}

  // Prefer indexedDBLocalPersistence (does not hit the 5MB localStorage quota)
  setPersistence(auth, indexedDBLocalPersistence).catch(() => {
    setPersistence(auth, browserLocalPersistence).catch((err) => {
      console.warn("Firebase Auth persistence error:", err);
    });
  });
}

// Initialize Analytics safely
export let analytics: Analytics | null = null;
if (typeof window !== "undefined") {
  isSupported().then((supported) => {
    if (supported) {
      analytics = getAnalytics(app);
    }
  }).catch(() => {});
}

// Normalizer: preserve full external/Gmail addresses; map bare usernames to @goldmailer.xyz
export function normalizeGoldEmail(input: string): string {
  const clean = input.trim().toLowerCase();
  if (!clean) return "";
  if (clean.includes("@")) return clean;
  return `${clean}@goldmailer.xyz`;
}

// Normalizer: extract username from email
export function getUsernameFromEmail(email: string): string {
  return email.replace(/@.*$/, "").trim().toLowerCase();
}

// Deterministic email category classifier so Primary / Promotions / Social / Updates filter accurately
export function classifyEmailCategory(email: {
  from?: string;
  sender?: string;
  subject?: string;
  body_text?: string;
  body?: string;
  folder?: string;
  category?: string;
}): 'primary' | 'promotions' | 'social' | 'updates' {
  const existingFolder = (email.folder || '').toLowerCase();
  if (existingFolder === 'promotions' || existingFolder === 'social' || existingFolder === 'updates') {
    return existingFolder as 'promotions' | 'social' | 'updates';
  }
  const existingCat = (email.category || '').toLowerCase();
  if (existingCat === 'promotions' || existingCat === 'social' || existingCat === 'updates') {
    return existingCat as 'promotions' | 'social' | 'updates';
  }

  const from = (email.from || email.sender || '').toLowerCase();
  const subject = (email.subject || '').toLowerCase();
  const body = (email.body_text || email.body || '').slice(0, 1500).toLowerCase();
  const text = `${from} ${subject}`;

  // Social networks & community notifications
  if (
    /@(facebookmail|facebook|instagram|twitter|x\.com|linkedin|tiktok|reddit|pinterest|discord|snapchat|youtube|medium|quora|slack|telegram|whatsapp)\./i.test(from) ||
    /(friend request|started following|mentioned you|liked your|commented on|new follower|connection request|invited you to join)/i.test(text)
  ) {
    return 'social';
  }

  // Promotions / marketing / deals
  if (
    /(unsubscribe|% off|flash sale|limited time|special offer|exclusive deal|promo code|coupon|discount|clearance|black friday|cyber monday|shop now|buy now|newsletter|weekly digest|free shipping)/i.test(`${text} ${body.slice(0, 600)}`) ||
    /^(deals?|offers?|promo|marketing|newsletter|sales?|shop|store)@/i.test(from)
  ) {
    return 'promotions';
  }

  // Updates / receipts / security / verification / billing
  if (
    /(verification code|one-time password|\botp\b|security alert|new sign-in|password reset|receipt|invoice|order confirmation|shipping confirmation|tracking number|statement|billing|payment received|account update|subscription|confirm your email)/i.test(text) ||
    /^(noreply|no-reply|donotreply|notifications?|alerts?|billing|receipts?|orders?|security|verify|support|updates?)@/i.test(from)
  ) {
    return 'updates';
  }

  return 'primary';
}

/**
 * Sync any existing account record directly to Firestore users/{uid}
 */
export async function syncAccountToFirestore(account: Partial<UserProfile> & { id: string; email: string }): Promise<void> {
  const cleanEmail = account.email.trim().toLowerCase();
  const cleanUsername = (account.username || getUsernameFromEmail(cleanEmail)).trim().toLowerCase();
  const docId = account.id || `usr_${cleanUsername}`;
  const isAdmin = cleanEmail === 'miracle@goldmailer.xyz';
  const payload = {
    id: docId,
    email: cleanEmail,
    username: cleanUsername,
    name: account.name || `${account.first_name || ''} ${account.last_name || ''}`.trim() || cleanUsername,
    first_name: account.first_name || '',
    last_name: account.last_name || '',
    dob: account.dob || '',
    gender: account.gender || 'Prefer not to say',
    phone: account.phone || '',
    recovery_phone: account.recovery_phone || account.phone || '',
    backup_email: account.backup_email || account.recovery_email || '',
    country: account.country || '',
    role: isAdmin ? 'admin' : 'user',
    plan: account.plan || 'free',
    plan_status: account.plan_status || 'active',
    is_banned: Boolean(account.is_banned),
    two_factor_enabled: Boolean(account.two_factor_enabled),
    storage_used_bytes: account.storage_used_bytes || 0,
    storage_limit_bytes: account.storage_limit_bytes || 15 * 1024 * 1024 * 1024,
    forwarding_enabled: Boolean(account.forwarding_enabled || account.forwarding?.enabled),
    forwarding_email: account.forwarding_email || account.forwarding?.forwardTo || '',
    forwarding_action: account.forwarding_action || 'keep',
    forwarding_addresses: account.forwarding_addresses || [],
    forwarding: account.forwarding || {
      enabled: Boolean(account.forwarding_enabled),
      forwardTo: account.forwarding_email || '',
      keepCopy: true
    },
    created_at: account.created_at || new Date().toISOString(),
    synced_at: new Date().toISOString()
  };

  await setDoc(doc(db, "users", docId), payload, { merge: true });
}

/**
 * Register user via Firebase Auth and persist profile to Firestore users/{uid}
 */
export async function firebaseRegister(data: {
  username: string;
  password: string;
  firstName?: string;
  lastName?: string;
  dob?: string;
  gender?: string;
  phone?: string;
  country?: string;
}): Promise<{ user: UserProfile; firebaseUser: FirebaseUser }> {
  const cleanUsername = data.username.trim().toLowerCase().replace(/@.*$/, "");
  const email = `${cleanUsername}@goldmailer.xyz`;

  // 1. Create Firebase Auth user
  const userCredential = await createUserWithEmailAndPassword(auth, email, data.password);
  const fbUser = userCredential.user;
  const uid = fbUser.uid;

  // 2. Build profile matching UserProfile schema
  const profile: UserProfile = {
    id: uid,
    email,
    username: cleanUsername,
    name: `${data.firstName || ''} ${data.lastName || ''}`.trim() || cleanUsername,
    first_name: data.firstName || '',
    last_name: data.lastName || '',
    dob: data.dob || '1998-05-15',
    gender: data.gender || 'Prefer not to say',
    phone: data.phone || '',
    country: data.country || 'United States',
    role: 'user',
    created_at: new Date().toISOString(),
    plan: 'free',
    plan_status: 'active',
    storage_used_bytes: 0,
    storage_limit_bytes: 15 * 1024 * 1024 * 1024,
    forwarding_enabled: false,
    forwarding_email: '',
    forwarding_action: 'keep',
    forwarding_addresses: [],
    // Firebase requested single source of truth forwarding object:
    forwarding: {
      enabled: false,
      forwardTo: '',
      keepCopy: true
    }
  } as any;

  // 3. Save to Firestore users/{uid} (clean inbox — no hardcoded placeholder emails)
  await setDoc(doc(db, "users", uid), profile);

  return { user: profile, firebaseUser: fbUser };
}

/**
 * Login user via Firebase Auth signInWithEmailAndPassword with seamless backend DB sync
 */
export async function firebaseLogin(identifier: string, password: string): Promise<any> {
  const cleanId = (identifier || '').trim();
  const email = normalizeGoldEmail(cleanId);
  try {
    const userCredential = await signInWithEmailAndPassword(auth, email, password);
    const fbUser = userCredential.user;
    const uid = fbUser.uid;

    let profile = await fetchFirestoreUserProfile(uid);
    if (!profile) {
      // Self-heal profile doc if missing
      profile = {
        id: uid,
        email,
        username: getUsernameFromEmail(email),
        name: getUsernameFromEmail(email),
        role: email === 'miracle@goldmailer.xyz' ? 'admin' : 'user',
        created_at: new Date().toISOString(),
        forwarding_enabled: false,
        forwarding_email: '',
        forwarding: {
          enabled: false,
          forwardTo: '',
          keepCopy: true
        }
      } as UserProfile;
      await setDoc(doc(db, "users", uid), profile, { merge: true });
    }

    return { user: profile as UserProfile, firebaseUser: fbUser };
  } catch (err: any) {
    const errorCode = err.code || '';
    const errMessage = err.message || '';
    if (
      errorCode === 'auth/invalid-credential' ||
      errorCode === 'auth/user-not-found' ||
      errorCode === 'auth/wrong-password' ||
      errMessage.includes('invalid-credential')
    ) {
      // Check if user account exists in backend database (e.g. seed accounts or existing users)
      try {
        const res = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ identifier: cleanId || email, password })
        });
        const data = await res.json();
        
        // Handle 2FA requirement from backend
        if (data.requires_2fa || data.suspicious_login) {
          return data;
        }

        if (res.ok && data.user) {
          // Credentials match in DB! Seamlessly auto-register in Firebase Auth
          try {
            const newCred = await createUserWithEmailAndPassword(auth, data.user.email || email, password);
            const fbUser = newCred.user;
            const profile: UserProfile = {
              id: fbUser.uid,
              email: data.user.email || email,
              username: data.user.username || getUsernameFromEmail(email),
              name: data.user.first_name ? `${data.user.first_name} ${data.user.last_name || ''}`.trim() : (data.user.name || getUsernameFromEmail(email)),
              role: data.user.role || (email === 'miracle@goldmailer.xyz' ? 'admin' : 'user'),
              created_at: data.user.created_at || new Date().toISOString(),
              forwarding_enabled: Boolean(data.user.forwarding_enabled),
              forwarding_email: data.user.forwarding_email || '',
              forwarding: {
                enabled: Boolean(data.user.forwarding_enabled),
                forwardTo: data.user.forwarding_email || '',
                keepCopy: true
              }
            } as any;
            await setDoc(doc(db, "users", fbUser.uid), profile, { merge: true });
            return { user: profile, firebaseUser: fbUser };
          } catch (createErr: any) {
            if (createErr.code === 'auth/email-already-in-use') {
              try {
                const retryCred = await signInWithEmailAndPassword(auth, data.user.email || email, password);
                const fbUser = retryCred.user;
                let profile = await fetchFirestoreUserProfile(fbUser.uid);
                if (!profile) {
                  profile = {
                    id: fbUser.uid,
                    email: data.user.email || email,
                    username: data.user.username || getUsernameFromEmail(email),
                    name: data.user.name || data.user.username,
                    role: data.user.role || (email === 'miracle@goldmailer.xyz' ? 'admin' : 'user'),
                    created_at: new Date().toISOString()
                  } as any;
                  await setDoc(doc(db, "users", fbUser.uid), profile, { merge: true });
                }
                return { user: profile as UserProfile, firebaseUser: fbUser };
              } catch {
                // Return synthetic FirebaseUser with the authenticated DB user
                const fallbackFbUser = {
                  uid: data.user.id || 'usr_' + data.user.username,
                  email: data.user.email,
                  displayName: data.user.name || data.user.username
                } as any;
                return { user: data.user as UserProfile, firebaseUser: fallbackFbUser };
              }
            }
            // Fallback to authenticated DB user
            const fallbackFbUser = {
              uid: data.user.id || 'usr_' + data.user.username,
              email: data.user.email,
              displayName: data.user.name || data.user.username
            } as any;
            return { user: data.user as UserProfile, firebaseUser: fallbackFbUser };
          }
        } else if (data.error) {
          throw new Error(data.error);
        }
      } catch (backendErr: any) {
        if (backendErr.message && !backendErr.message.includes('fetch') && !backendErr.message.includes('invalid-credential')) {
          throw backendErr;
        }
      }
      throw new Error('Invalid email or password. Please verify your credentials or click "Create Account".');
    } else if (errorCode === 'auth/too-many-requests') {
      throw new Error('Too many failed attempts. Please reset your password or try again later.');
    } else if (errorCode === 'auth/user-disabled') {
      throw new Error('This account has been disabled by an administrator.');
    }
    
    // Fallback error sanitization - never leak raw Firebase error
    if (errMessage.includes('invalid-credential')) {
      throw new Error('Invalid email or password. Please verify your credentials or click "Create Account".');
    }
    throw new Error(err.message || 'Login failed. Please check your credentials.');
  }
}

/**
 * Sign out from Firebase Auth
 */
export async function firebaseLogout(): Promise<void> {
  await signOut(auth);
}

/**
 * Fetch user profile from Firestore users/{uid}
 */
export async function fetchFirestoreUserProfile(uid: string): Promise<UserProfile | null> {
  try {
    const userSnap = await getDoc(doc(db, "users", uid));
    if (userSnap.exists()) {
      const data = userSnap.data();
      const forwardingObj = data.forwarding || {
        enabled: Boolean(data.forwarding_enabled),
        forwardTo: data.forwarding_email || '',
        keepCopy: true
      };
      return {
        id: uid,
        email: data.email || '',
        username: data.username || (data.email ? getUsernameFromEmail(data.email) : 'user'),
        name: data.name || data.first_name || 'User',
        first_name: data.first_name || '',
        last_name: data.last_name || '',
        dob: data.dob,
        gender: data.gender,
        phone: data.phone,
        country: data.country,
        role: data.role || 'user',
        created_at: data.created_at || data.createdAt || new Date().toISOString(),
        forwarding_enabled: forwardingObj.enabled,
        forwarding_email: forwardingObj.forwardTo,
        forwarding_action: data.forwarding_action || 'keep',
        forwarding_addresses: data.forwarding_addresses || [],
        forwarding: forwardingObj,
        plan: data.plan || 'free',
        plan_status: data.plan_status || 'active',
        storage_used_bytes: data.storage_used_bytes || 0,
        storage_limit_bytes: data.storage_limit_bytes || 15 * 1024 * 1024 * 1024
      } as UserProfile;
    }
  } catch (err) {
    console.warn("Error reading Firestore user profile:", err);
  }
  return null;
}

/**
 * Save / Update forwarding settings in Firestore users/{uid}.forwarding = { enabled, forwardTo, keepCopy: true }
 */
export async function saveFirestoreForwarding(
  uid: string,
  forwarding: { enabled: boolean; forwardTo: string; keepCopy?: boolean; action?: string }
): Promise<void> {
  const forwardingData = {
    enabled: Boolean(forwarding.enabled),
    forwardTo: forwarding.forwardTo ? forwarding.forwardTo.trim().toLowerCase() : '',
    keepCopy: forwarding.keepCopy !== false
  };

  await setDoc(doc(db, "users", uid), {
    forwarding: forwardingData,
    forwarding_enabled: forwardingData.enabled,
    forwarding_email: forwardingData.forwardTo,
    ...(forwarding.action ? { forwarding_action: forwarding.action } : {})
  }, { merge: true });
}

/**
 * Save / Update verified forwarding addresses queue in Firestore users/{uid}.forwarding_addresses
 */
export async function saveFirestoreForwardingAddresses(
  uid: string,
  addresses: any[]
): Promise<void> {
  await setDoc(doc(db, "users", uid), {
    forwarding_addresses: addresses
  }, { merge: true });
}

/**
 * Real-time Email subscription: onSnapshot(query(collection(db, "emails"), where("userId", "==", uid)))
 */
export function subscribeToInboxEmails(
  uid: string,
  userEmail: string,
  onEmailsUpdated: (emails: EmailMessage[]) => void,
  onError?: (err: any) => void
): Unsubscribe {
  // Primary query requested by user: where("userId", "==", uid)
  const emailsQuery = query(
    collection(db, "emails"),
    where("userId", "==", uid)
  );

  return onSnapshot(
    emailsQuery,
    (snapshot) => {
      const emailList: EmailMessage[] = [];
      snapshot.forEach((docSnap) => {
        const d = docSnap.data();
        const dateStr = d.date || d.received_at || d.created_at || new Date().toISOString();
        const toEmail = d.to || d.recipient || userEmail;
        const fromEmail = d.from || d.sender || 'unknown@goldmailer.xyz';
        const senderName = d.sender_name || fromEmail.replace(/@.*$/, '');

        emailList.push({
          id: docSnap.id,
          to: toEmail,
          recipient: toEmail,
          to_email: toEmail,
          from: fromEmail,
          sender: fromEmail,
          from_email: fromEmail,
          sender_name: senderName,
          subject: d.subject || '(No Subject)',
          body: d.body || d.body_html || d.body_text || '',
          body_html: d.body_html || d.body || '',
          body_text: d.body_text || (typeof d.body === 'string' ? d.body.replace(/<[^>]+>/g, '') : ''),
          date: dateStr,
          received_at: dateStr,
          created_at: dateStr,
          read: Boolean(d.read ?? d.is_read),
          is_read: Boolean(d.read ?? d.is_read),
          starred: Boolean(d.starred ?? d.is_starred),
          is_starred: Boolean(d.starred ?? d.is_starred),
          folder: (d.folder as MailFolder) || 'primary',
          category: d.category || 'primary',
          status: d.status || 'inbox',
          forwarded_from: d.forwarded_from,
          forwarded_to: d.forwarded_to
        });
      });

      // Sort newest first by date
      emailList.sort((a, b) => {
        const timeA = new Date(a.date || a.received_at || 0).getTime();
        const timeB = new Date(b.date || b.received_at || 0).getTime();
        return timeB - timeA;
      });

      onEmailsUpdated(emailList);
    },
    (err) => {
      console.warn("Firestore emails snapshot error:", err);
      if (onError) onError(err);
    }
  );
}

/**
 * Send an email & store permanently in Firestore 'emails' collection
 */
export async function sendEmailToFirestore(payload: {
  userId: string;
  senderEmail: string;
  to: string;
  subject: string;
  body: string;
  cc?: string;
  bcc?: string;
}): Promise<EmailMessage> {
  const emailId = `msg_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const now = new Date().toISOString();

  // 1. Store sender copy in sent folder
  const sentDocData = {
    id: emailId,
    userId: payload.userId,
    to: payload.to.trim().toLowerCase(),
    recipient: payload.to.trim().toLowerCase(),
    from: payload.senderEmail.trim().toLowerCase(),
    sender: payload.senderEmail.trim().toLowerCase(),
    sender_name: payload.senderEmail.replace(/@.*$/, ''),
    subject: payload.subject.trim() || '(No Subject)',
    body: payload.body,
    body_html: payload.body,
    body_text: payload.body.replace(/<[^>]+>/g, ''),
    date: now,
    received_at: now,
    created_at: now,
    read: true,
    is_read: true,
    starred: false,
    is_starred: false,
    folder: 'sent',
    status: 'sent'
  };

  await setDoc(doc(db, "emails", emailId), sentDocData);

  // 2. If the recipient is registered in GoldMailer, deliver to recipient's inbox in Firestore
  try {
    const cleanTo = payload.to.trim().toLowerCase();
    const recipientUserQuery = query(collection(db, "users"), where("email", "==", cleanTo));
    const recipientSnapshot = await getDocs(recipientUserQuery);

    if (!recipientSnapshot.empty) {
      const recipientDoc = recipientSnapshot.docs[0];
      const recipientUid = recipientDoc.id;
      const recipientEmailId = `msg_${Date.now()}_rcv_${Math.random().toString(36).substring(2, 7)}`;

      await setDoc(doc(db, "emails", recipientEmailId), {
        id: recipientEmailId,
        userId: recipientUid,
        to: cleanTo,
        recipient: cleanTo,
        from: payload.senderEmail.trim().toLowerCase(),
        sender: payload.senderEmail.trim().toLowerCase(),
        sender_name: payload.senderEmail.replace(/@.*$/, ''),
        subject: payload.subject.trim() || '(No Subject)',
        body: payload.body,
        body_html: payload.body,
        body_text: payload.body.replace(/<[^>]+>/g, ''),
        date: now,
        received_at: now,
        created_at: now,
        read: false,
        is_read: false,
        starred: false,
        is_starred: false,
        folder: 'primary',
        category: 'primary',
        status: 'inbox'
      });

      // Forward to recipient's configured forwarding address if active
      const recData = recipientDoc.data();
      const recForwarding = recData?.forwarding || {};
      const isFwd = Boolean(recData?.forwarding_enabled || recForwarding.enabled);
      const fwdTarget = (recData?.forwarding_email || recForwarding.forwardTo || recData?.forwardingAddress || '').trim().toLowerCase();

      if (isFwd && fwdTarget && fwdTarget !== cleanTo) {
        try {
          fetch('/api/forwarding/test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              forwardTo: fwdTarget,
              email: {
                id: recipientEmailId,
                recipient: cleanTo,
                sender: payload.senderEmail.trim().toLowerCase(),
                from: payload.senderEmail.trim().toLowerCase(),
                subject: payload.subject.trim() || '(No Subject)',
                body_html: payload.body,
                body_text: payload.body.replace(/<[^>]+>/g, ''),
                _auto_forward_target: fwdTarget
              }
            })
          }).catch(() => {});
        } catch {}
      }
    }
  } catch (deliveryErr) {
    console.debug("Internal recipient delivery note:", deliveryErr);
  }

  return sentDocData as any;
}

/**
 * Update an email document in Firestore (read, starred, folder, category, status)
 */
export async function updateEmailInFirestore(emailId: string, updates: Partial<EmailMessage>): Promise<void> {
  if (!emailId) return;
  const firestoreUpdates: Record<string, any> = {};
  const readVal = updates.is_read !== undefined ? updates.is_read : updates.read;
  if (readVal !== undefined) {
    firestoreUpdates.read = Boolean(readVal);
    firestoreUpdates.is_read = Boolean(readVal);
  }
  const starredVal = updates.is_starred !== undefined ? updates.is_starred : updates.starred;
  if (starredVal !== undefined) {
    firestoreUpdates.starred = Boolean(starredVal);
    firestoreUpdates.is_starred = Boolean(starredVal);
  }
  if (updates.category !== undefined) {
    firestoreUpdates.category = updates.category;
  }
  if (updates.folder !== undefined) {
    firestoreUpdates.folder = updates.folder;
    if (updates.folder === 'trash') {
      firestoreUpdates.status = 'trash';
      firestoreUpdates.trashed_at = new Date().toISOString();
    } else if (updates.folder === 'spam') {
      firestoreUpdates.status = 'spam';
      firestoreUpdates.trashed_at = null;
    } else if (updates.folder === 'sent' || updates.folder === 'outbox') {
      firestoreUpdates.status = 'sent';
      firestoreUpdates.trashed_at = null;
    } else if (updates.folder === 'drafts') {
      firestoreUpdates.status = 'draft';
      firestoreUpdates.trashed_at = null;
    } else {
      firestoreUpdates.status = updates.status || 'inbox';
      firestoreUpdates.trashed_at = null;
    }
  } else if (updates.status !== undefined) {
    firestoreUpdates.status = updates.status;
  }

  if (Object.keys(firestoreUpdates).length === 0) return;
  firestoreUpdates.updated_at = new Date().toISOString();

  await setDoc(doc(db, "emails", emailId), firestoreUpdates, { merge: true });
}

/**
 * Permanently delete (with Firestore tombstone so it never resurrects) or move email to trash
 */
export async function deleteEmailInFirestore(emailId: string, permanent: boolean = false, messageId?: string): Promise<void> {
  if (!emailId) return;
  if (permanent) {
    // Write lightweight tombstone first so sync / cold starts never resurrect this email
    await setDoc(doc(db, "deleted_emails", emailId), {
      id: emailId,
      ...(messageId ? { messageId } : {}),
      deleted_at: new Date().toISOString()
    }, { merge: true });
    await deleteDoc(doc(db, "emails", emailId));
  } else {
    await setDoc(doc(db, "emails", emailId), {
      folder: 'trash',
      status: 'trash',
      trashed_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    }, { merge: true });
  }
}

/**
 * Fetch permanently deleted email ID tombstones from Firestore
 */
export async function fetchDeletedEmailTombstones(): Promise<Set<string>> {
  const result = new Set<string>();
  try {
    const snap = await getDocs(collection(db, "deleted_emails"));
    snap.forEach((docSnap) => {
      result.add(docSnap.id);
      const data = docSnap.data();
      if (data?.messageId) result.add(String(data.messageId));
    });
  } catch (err) {
    console.warn("fetchDeletedEmailTombstones note:", err);
  }
  return result;
}

/**
 * Change authenticated user's password securely in Firebase Auth
 */
export async function firebaseChangePassword(newPassword: string): Promise<void> {
  if (!auth.currentUser) {
    throw new Error("No active Firebase session found. Please sign in to change your password.");
  }
  await updatePassword(auth.currentUser, newPassword);
}

/**
 * Send password reset email via Firebase Auth
 */
export async function firebaseSendPasswordReset(email: string): Promise<void> {
  const clean = normalizeGoldEmail(email);
  await sendPasswordResetEmail(auth, clean);
}

export default app;
