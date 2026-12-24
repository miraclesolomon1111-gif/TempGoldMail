import React, { useState, useEffect, useCallback, useRef } from 'react';
import { MailFolder, EmailMessage, UserProfile, Draft } from './types';
import {
  getStoredActiveEmail,
  setStoredActiveEmail,
  getStoredUser,
  setStoredUser,
  clearAuthToken,
  getAuthToken,
  fetchCurrentUser,
  initDefaultSession,
  getCachedEmails,
  setCachedEmails,
  switchActiveAccount,
  fetchEmails,
  syncEmails,
  fetchDrafts,
  deleteDraft,
  updateEmailStatus,
  deleteEmail,
  restoreEmail,
  emptyTrash,
  batchEmailAction,
  syncClientAccounts,
  fetchCurrentActivity,
  getHeaders,
  getDeletedEmailIds,
  setDeletedEmailId,
  getTrashedEmailIds,
  setTrashedEmailId
} from './lib/api';

import { useAuth } from './context/AuthContext.tsx';
import {
  db,
  collection,
  query,
  where,
  onSnapshot,
  deleteEmailInFirestore,
  updateEmailInFirestore,
  classifyEmailCategory,
  fetchDeletedEmailTombstones
} from './lib/firebase.ts';

import { GmailHeader } from './components/GmailHeader';
import { GmailSidebar } from './components/GmailSidebar';
import { GmailDrawer } from './components/GmailDrawer';
import { EmailListView } from './components/EmailListView';
import { EmailDetailModal } from './components/EmailDetailModal';
import { ComposeModal } from './components/ComposeModal';
import { AuthWizardModal } from './components/AuthWizardModal';
import { SuspiciousLoginModal } from './components/SuspiciousLoginModal';
import { DeviceApprovalPrompt } from './components/DeviceApprovalPrompt';
import { OAuthConsentModal } from './components/OAuthConsentModal';
import { OAuthDeveloperModal } from './components/OAuthDeveloperModal';
import { SettingsModal } from './components/SettingsModal';
import { AdminPanelModal } from './components/AdminPanelModal';
import { AccountSwitcherSheet } from './components/AccountSwitcherSheet';
import { HeroLegalPage } from './components/HeroLegalPage';
import { PhoneHubView } from './components/PhoneHubView';
import { Phone, Mail, Bell, X } from 'lucide-react';
import {
  initPushNotifications,
  getNotificationPermission,
  requestNotificationPermission,
  triggerPushNotification
} from './lib/notifications';

function extractCleanAddress(raw?: string): string {
  if (!raw) return '';
  const match = String(raw).match(/<([^>]+)>/);
  return (match ? match[1] : String(raw)).trim().toLowerCase();
}

function getAllCleanAddresses(raw?: string): string[] {
  if (!raw) return [];
  return String(raw)
    .split(/[,;]/)
    .map(part => extractCleanAddress(part))
    .filter(Boolean);
}

function isTrashedEmail(e: EmailMessage): boolean {
  return e.folder === 'trash' || e.status === 'trash';
}

function isSpamEmail(e: EmailMessage): boolean {
  return e.folder === 'spam' || e.status === 'spam';
}

function isSentEmail(e: EmailMessage): boolean {
  return e.folder === 'sent' || e.status === 'sent';
}

function isScheduledOrOutboxEmail(e: EmailMessage): boolean {
  return e.folder === 'scheduled' || e.folder === 'outbox' || e.status === 'scheduled' || e.status === 'outbox';
}

export function deduplicateEmailList(list: EmailMessage[]): EmailMessage[] {
  if (!Array.isArray(list)) return [];
  const result: EmailMessage[] = [];

  for (const incoming of list) {
    if (!incoming || !incoming.id) continue;
    if (incoming.status === 'deleted') continue;

    const inMsgId = ((incoming as any).messageId || incoming.raw?.messageId || '')
      .trim()
      .toLowerCase()
      .replace(/^[<]+|[>]+$/g, '');
    const inFrom = (incoming.from_email || incoming.sender || incoming.from || '').trim().toLowerCase();
    const inTo = (incoming.to_email || incoming.recipient || incoming.to || '').trim().toLowerCase();
    const inSub = (incoming.subject || '').trim().toLowerCase().replace(/^(re|fwd|fw):\s*/i, '');
    const inTime = new Date(incoming.received_at || incoming.created_at || 0).getTime();
    const inBodyLen = (incoming.body_text || incoming.text || incoming.body || '')
      .replace(/<[^>]+>/g, '')
      .trim().length;

    const existingIdx = result.findIndex((existing) => {
      if (existing.id === incoming.id) return true;

      const exMsgId = ((existing as any).messageId || existing.raw?.messageId || '')
        .trim()
        .toLowerCase()
        .replace(/^[<]+|[>]+$/g, '');
      if (inMsgId && exMsgId && inMsgId === exMsgId) return true;

      const exFrom = (existing.from_email || existing.sender || existing.from || '').trim().toLowerCase();
      const exTo = (existing.to_email || existing.recipient || existing.to || '').trim().toLowerCase();
      const exSub = (existing.subject || '').trim().toLowerCase().replace(/^(re|fwd|fw):\s*/i, '');

      const sameSender = inFrom === exFrom || (inFrom && exFrom && inFrom.split('@')[0] === exFrom.split('@')[0]);
      const sameTo = !inTo || !exTo || inTo === exTo || inTo.split('@')[0] === exTo.split('@')[0];

      if (sameSender && sameTo && inSub === exSub) {
        const exTime = new Date(existing.received_at || existing.created_at || 0).getTime();
        const timeDiff = Math.abs(inTime - exTime);

        // Within 2 hours: identical email transmission
        if (timeDiff <= 2 * 60 * 60 * 1000) return true;

        // If one has empty body and one has content within 24 hours: same email
        const exBodyLen = (existing.body_text || existing.text || existing.body || '')
          .replace(/<[^>]+>/g, '')
          .trim().length;
        if ((inBodyLen === 0 || exBodyLen === 0) && timeDiff <= 24 * 60 * 60 * 1000) return true;

        // Or if body snippet is identical
        const inSnip = (incoming.body_text || incoming.text || incoming.body || '').slice(0, 50).trim();
        const exSnip = (existing.body_text || existing.text || existing.body || '').slice(0, 50).trim();
        if (inSnip && exSnip && inSnip === exSnip) return true;
      }

      return false;
    });

    if (existingIdx !== -1) {
      const existing = result[existingIdx];
      const exBodyLen = (existing.body_text || existing.text || existing.body || '')
        .replace(/<[^>]+>/g, '')
        .trim().length;

      // Prefer the version with richer content over empty body
      if (inBodyLen >= exBodyLen) {
        result[existingIdx] = {
          ...existing,
          ...incoming,
          // Preserve user interactions (star, read status)
          is_read: existing.is_read || incoming.is_read,
          is_starred: existing.is_starred || incoming.is_starred
        };
      } else {
        result[existingIdx] = {
          ...incoming,
          ...existing,
          messageId: (incoming as any).messageId || (existing as any).messageId
        };
      }
    } else {
      result.push(incoming);
    }
  }

  return result;
}

export default function App() {
  // Theme State
  const [darkMode, setDarkMode] = useState<boolean>(() => {
    const saved = localStorage.getItem('goldmailer_theme');
    return saved !== 'light';
  });

  useEffect(() => {
    if (darkMode) {
      document.documentElement.classList.add('dark');
      localStorage.setItem('goldmailer_theme', 'dark');
    } else {
      document.documentElement.classList.remove('dark');
      localStorage.setItem('goldmailer_theme', 'light');
    }
  }, [darkMode]);

  const toggleDarkMode = () => setDarkMode(!darkMode);

  // User & Auth State (Firebase as Single Source of Truth)
  const { user: authUser, firebaseUser, loading: authLoading, logout: authLogout } = useAuth();
  const [user, setUser] = useState<UserProfile | null>(() => authUser || getStoredUser());
  const [activeEmail, setActiveEmail] = useState<string>(() => {
    return authUser?.email || getStoredActiveEmail() || '';
  });

  // Current IP & Geo-Location Activity (Requirement 5)
  const [activity, setActivity] = useState<{ ip: string; city: string; country: string } | null>(null);

  useEffect(() => {
    fetchCurrentActivity().then((act) => {
      if (act) setActivity(act);
    });
  }, [user, activeEmail]);

  // Strict Miracle Admin Access Check
  const isMiracleAdmin = (user?.email || activeEmail || '').toLowerCase().trim() === 'miracle@goldmailer.xyz';

  // View Mode: 'app' (Webmail) for authenticated users vs 'hero' (Landing Page) for visitors/public routes
  const [viewMode, setViewMode] = useState<'app' | 'hero'>(() => {
    if (typeof window !== 'undefined') {
      const path = window.location.pathname.toLowerCase();
      const hash = window.location.hash.toLowerCase();
      if (
        path === '/terms' ||
        hash === '#terms' ||
        path === '/privacy' ||
        hash === '#privacy' ||
        path === '/hero' ||
        hash === '#hero' ||
        path === '/home' ||
        hash === '#home'
      ) {
        return 'hero';
      }
      if (getStoredUser()) {
        return 'app';
      }
    }
    return 'hero';
  });
  const [heroInitialSection, setHeroInitialSection] = useState<'hero' | 'terms' | 'privacy'>('hero');

  // Main Section Navigation: 'email' (Mailbox) or 'phone' (Phone Numbers & SMS Hub)
  const [mainTab, setMainTab] = useState<'email' | 'phone'>(() => {
    if (typeof window !== 'undefined' && window.location.hash.toLowerCase().includes('phone')) {
      return 'phone';
    }
    return 'email';
  });

  useEffect(() => {
    const handleHashSync = () => {
      const hash = window.location.hash.toLowerCase();
      if (hash.includes('phone')) {
        setMainTab('phone');
      } else if (hash.includes('email') || hash.includes('mail') || hash.includes('inbox')) {
        setMainTab('email');
      }
    };
    handleHashSync();
    window.addEventListener('hashchange', handleHashSync);
    return () => window.removeEventListener('hashchange', handleHashSync);
  }, []);

  // Sync client accounts on mount
  useEffect(() => {
    syncClientAccounts();
  }, []);

  // Mailbox State: initialize with cached emails so emails never flash or disappear on load
  const [currentFolder, setCurrentFolder] = useState<MailFolder | 'all_inboxes'>('primary');
  const [folderFilter, setFolderFilter] = useState<'all' | 'unread' | 'starred'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [allEmails, setAllEmails] = useState<EmailMessage[]>(() => {
    const initialEmail = getStoredActiveEmail() || getStoredUser()?.email;
    return initialEmail ? getCachedEmails(initialEmail) : [];
  });
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [isLoadingEmails, setIsLoadingEmails] = useState(false);
  const deletedTombstonesRef = useRef<Set<string>>(new Set());
  const [isSyncing, setIsSyncing] = useState(false);
  const [isCopied, setIsCopied] = useState(false);

  // Push Notification State
  const [notifPermission, setNotifPermission] = useState<string>(() => getNotificationPermission());
  const [showNotifBanner, setShowNotifBanner] = useState<boolean>(() => {
    return localStorage.getItem('goldmail_hide_notif_banner') !== 'true' && getNotificationPermission() === 'default';
  });

  useEffect(() => {
    initPushNotifications();
    if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
      const handleSwMsg = (event: MessageEvent) => {
        if (event.data?.type === 'OPEN_EMAIL' && event.data?.emailId) {
          const target = allEmails.find((e) => e.id === event.data.emailId);
          if (target) setSelectedEmail(target);
        }
      };
      navigator.serviceWorker.addEventListener('message', handleSwMsg);
      return () => navigator.serviceWorker.removeEventListener('message', handleSwMsg);
    }
  }, [allEmails]);

  const handleToggleNotifications = async () => {
    if (notifPermission !== 'granted') {
      const granted = await requestNotificationPermission();
      setNotifPermission(getNotificationPermission());
      if (granted) setShowNotifBanner(false);
    } else {
      triggerPushNotification({
        title: '🔔 Push Notifications Active',
        body: 'TempGoldMail notifications are functioning properly on your device!',
        tag: 'test-push'
      });
    }
  };

  // Modals
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [isAccountSwitcherOpen, setIsAccountSwitcherOpen] = useState(false);
  const [selectedEmail, setSelectedEmail] = useState<EmailMessage | null>(null);
  const [isComposeOpen, setIsComposeOpen] = useState(false);
  const [activeDraft, setActiveDraft] = useState<Draft | null>(null);
  const [composeInitialTo, setComposeInitialTo] = useState('');
  const [composeInitialSubject, setComposeInitialSubject] = useState('');
  const [composeInitialBody, setComposeInitialBody] = useState('');

  const [isAuthOpen, setIsAuthOpen] = useState(false);
  const [authMode, setAuthMode] = useState<'login' | 'register' | 'forgot' | 'reset'>('login');
  const [resetToken, setResetToken] = useState<string>('');
  const [resetEmail, setResetEmail] = useState<string>('');
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<'general' | 'security' | 'devices' | 'connected_emails' | 'forwarding'>('devices');
  const [isAdminOpen, setIsAdminOpen] = useState(false);
  const [isOAuthDevOpen, setIsOAuthDevOpen] = useState(false);

  // Suspicious Login Modal
  const [suspiciousLoginData, setSuspiciousLoginData] = useState<any>(null);
  const [isSuspiciousModalOpen, setIsSuspiciousModalOpen] = useState(false);

  // OAuth 2.0 Consent Screen
  const [isOAuthConsentOpen, setIsOAuthConsentOpen] = useState(false);
  const [oauthParams, setOauthParams] = useState<{
    clientId: string;
    redirectUri: string;
    scope: string;
    state: string;
  }>({
    clientId: '',
    redirectUri: '',
    scope: 'openid email profile',
    state: ''
  });

  // Handle URL Hash and Query Routes
  useEffect(() => {
    const handleRouteCheck = () => {
      const url = new URL(window.location.href);
      const hash = url.hash.toLowerCase();
      const path = url.pathname.toLowerCase();

      // Admin route - strictly for miracle@goldmailer.xyz
      if (path === '/admin' || hash === '#admin') {
        if (isMiracleAdmin) {
          setIsAdminOpen(true);
        } else {
          setIsAdminOpen(false);
        }
      }

      // Specific sub-routes and hashes
      if (path === '/privacy' || hash === '#privacy') {
        setViewMode('hero');
        setHeroInitialSection('privacy');
      } else if (path === '/terms' || hash === '#terms') {
        setViewMode('hero');
        setHeroInitialSection('terms');
      } else if (path === '/hero' || hash === '#hero' || path === '/home' || hash === '#home') {
        setViewMode('hero');
        setHeroInitialSection('hero');
      } else if (path === '/login' || path === '/signin' || hash === '#login' || hash === '#signin') {
        if (!getStoredUser() && !authUser) {
          setViewMode('hero');
          setAuthMode('login');
          setIsAuthOpen(true);
        }
      } else if (path === '/signup' || path === '/register' || hash === '#signup' || hash === '#register') {
        if (!getStoredUser() && !authUser) {
          setViewMode('hero');
          setAuthMode('register');
          setIsAuthOpen(true);
        }
      } else if (
        path === '/app' ||
        hash === '#app' ||
        hash === '#mail' ||
        hash === '#inbox' ||
        hash === '#email' ||
        hash === '#phone' ||
        hash.startsWith('#email') ||
        hash.startsWith('#inbox') ||
        hash.startsWith('#phone')
      ) {
        if (getStoredUser() || authUser) {
          setViewMode('app');
        } else {
          setViewMode('hero');
          setAuthMode('login');
          setIsAuthOpen(true);
        }
      } else {
        // Authenticated users stay in app dashboard (never bounce back to hero)
        if (getStoredUser() || authUser) {
          setViewMode('app');
        } else {
          setViewMode('hero');
          setHeroInitialSection('hero');
        }
      }

      // Reset Password route from email link
      if (hash.startsWith('#reset-password') || path === '/reset-password') {
        let rawToken = url.searchParams.get('token') || '';
        let rawEmail = url.searchParams.get('email') || '';
        if (!rawToken && hash.includes('?')) {
          try {
            const hashParams = new URLSearchParams(hash.substring(hash.indexOf('?')));
            rawToken = hashParams.get('token') || '';
            if (!rawEmail) rawEmail = hashParams.get('email') || '';
          } catch {}
        }
        setResetToken(rawToken);
        setResetEmail(rawEmail);
        setAuthMode('reset');
        setIsAuthOpen(true);
      }

      // OAuth Consent query
      if (url.searchParams.get('oauth_consent') === 'true' || path === '/oauth/authorize' || path === '/api/oauth/authorize') {
        const cId = url.searchParams.get('client_id') || '';
        const rUri = url.searchParams.get('redirect_uri') || '';
        const scp = url.searchParams.get('scope') || 'openid email profile';
        const st = url.searchParams.get('state') || '';
        if (cId) {
          setOauthParams({ clientId: cId, redirectUri: rUri, scope: scp, state: st });
          setIsOAuthConsentOpen(true);
        }
      }

      // Developer Portal route
      if (path === '/dev' || path === '/developer' || path === '/dashboard/dev' || hash === '#dev' || hash === '#developer') {
        setIsOAuthDevOpen(true);
      }

      // Account Security & Devices route
      if (
        path === '/account/security' ||
        path.startsWith('/account/security') ||
        hash === '#security' ||
        hash === '#account-security' ||
        hash === '#devices'
      ) {
        setSettingsInitialTab('devices');
        setIsSettingsOpen(true);
      }

      // Connected Emails & Gmail Auto-Forward route
      if (
        url.searchParams.get('tab') === 'connected_emails' ||
        url.searchParams.get('connected_email') ||
        path === '/settings/connected-emails' ||
        hash === '#connected-emails'
      ) {
        setSettingsInitialTab('connected_emails');
        setIsSettingsOpen(true);
      }

      // Email Forwarding route (Google Gmail-style forwarding)
      if (
        url.searchParams.get('tab') === 'forwarding' ||
        path === '/settings/forwarding' ||
        hash === '#forwarding'
      ) {
        setSettingsInitialTab('forwarding');
        setIsSettingsOpen(true);
      }
    };

    handleRouteCheck();
    window.addEventListener('hashchange', handleRouteCheck);
    return () => window.removeEventListener('hashchange', handleRouteCheck);
  }, []);

  // Synchronize authenticated session from Firebase Auth (single source of truth)
  useEffect(() => {
    if (authUser) {
      setUser(authUser);
      setActiveEmail(authUser.email);
      setStoredActiveEmail(authUser.email);
      setStoredUser(authUser);

      const path = window.location.pathname.toLowerCase();
      const hash = window.location.hash.toLowerCase();
      if (
        path !== '/terms' &&
        hash !== '#terms' &&
        path !== '/privacy' &&
        hash !== '#privacy' &&
        path !== '/hero' &&
        hash !== '#hero' &&
        path !== '/home' &&
        hash !== '#home'
      ) {
        setViewMode('app');
      }
    } else if (!authLoading && !firebaseUser) {
      const stored = getStoredUser();
      if (!stored) {
        setUser(null);
        setViewMode('hero');
      }
    }
  }, [authUser, firebaseUser, authLoading]);

  // Load server/Firestore deletion tombstones so permanently deleted emails never resurrect across devices
  useEffect(() => {
    let active = true;
    fetchDeletedEmailTombstones()
      .then((remoteSet) => {
        if (!active || remoteSet.size === 0) return;
        const merged = new Set([...deletedTombstonesRef.current, ...remoteSet]);
        deletedTombstonesRef.current = merged;
        remoteSet.forEach(id => setDeletedEmailId(id));
        setAllEmails((prev) => prev.filter(e => {
          const msgId = ((e as any).messageId || e.raw?.messageId || '').trim().toLowerCase().replace(/^[<]+|[>]+$/g, '');
          return !merged.has(e.id) && (!msgId || !merged.has(msgId));
        }));
      })
      .catch(() => {});
    return () => { active = false; };
  }, [firebaseUser?.uid, user?.id, activeEmail]);

  // Real-time Firestore Emails Subscription (Single Source of Truth)
  useEffect(() => {
    const currentUid = firebaseUser?.uid || user?.id || (user as any)?.uid;
    if (!currentUid) {
      setIsLoadingEmails(false);
      return;
    }

    setIsLoadingEmails(true);

    const emailsQuery = query(
      collection(db, "emails"),
      where("userId", "==", currentUid)
    );

    const unsubscribe = onSnapshot(
      emailsQuery,
      (snapshot) => {
        const list: EmailMessage[] = [];
        const deletedIds = getDeletedEmailIds();
        const remoteDeleted = deletedTombstonesRef.current;
        const trashedIds = getTrashedEmailIds();

        snapshot.forEach((docSnap) => {
          const d = docSnap.data();
          if (d.status === 'deleted' || d.folder === 'deleted') return;
          const dateStr = d.date || d.received_at || d.created_at || new Date().toISOString();
          const toEmail = d.to || d.recipient || activeEmail;
          const fromEmail = d.from || d.sender || 'unknown@goldmailer.xyz';
          const senderName = d.sender_name || (fromEmail ? extractCleanAddress(fromEmail).split('@')[0] : 'Sender');
          const msgId = String(d.messageId || '').trim().toLowerCase().replace(/^[<]+|[>]+$/g, '');

          if (deletedIds.has(docSnap.id) || remoteDeleted.has(docSnap.id)) return;
          if (msgId && (deletedIds.has(msgId) || remoteDeleted.has(msgId))) return;

          const rawFolder = (d.folder as MailFolder) || (d.status === 'trash' ? 'trash' : d.status === 'spam' ? 'spam' : d.status === 'sent' ? 'sent' : 'primary');
          const rawStatus = d.status || (rawFolder === 'trash' ? 'trash' : rawFolder === 'spam' ? 'spam' : rawFolder === 'sent' ? 'sent' : 'inbox');
          const isInboxLike = rawFolder !== 'trash' && rawFolder !== 'spam' && rawFolder !== 'sent' && rawFolder !== 'outbox' && rawFolder !== 'scheduled' && rawFolder !== 'drafts';
          const resolvedCategory = d.category && d.category !== 'primary'
            ? d.category
            : (isInboxLike
                ? classifyEmailCategory({
                    from: fromEmail,
                    subject: d.subject || '',
                    body: d.body_text || d.body || d.body_html || ''
                  })
                : (d.category || 'primary'));

          const isLocallyTrashed = trashedIds.has(docSnap.id) || (msgId ? trashedIds.has(msgId) : false);
          const effectiveFolder: MailFolder = isLocallyTrashed ? 'trash' : (rawFolder === ('inbox' as any) ? resolvedCategory : rawFolder);
          const effectiveStatus = isLocallyTrashed ? 'trash' : rawStatus;

          list.push({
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
            folder: effectiveFolder,
            category: resolvedCategory,
            status: effectiveStatus,
            forwarded_from: d.forwarded_from,
            forwarded_to: d.forwarded_to,
            raw: msgId ? { messageId: d.messageId } : undefined
          });
        });

        list.sort((a, b) => new Date(b.date || b.received_at || 0).getTime() - new Date(a.date || a.received_at || 0).getTime());
        setAllEmails(list);
        setCachedEmails(activeEmail, list);
        setIsLoadingEmails(false);
      },
      (err) => {
        console.warn("Firestore emails snapshot error:", err);
        setIsLoadingEmails(false);
      }
    );

    return () => unsubscribe();
  }, [firebaseUser?.uid, user?.id, activeEmail]);

  // Load emails and drafts for active email (API fallback & merge without resurrecting deleted emails)
  const loadMailData = useCallback(async (targetEmail?: string, silent = false) => {
    const emailToFetch = targetEmail || activeEmail;
    if (!emailToFetch) return;
    try {
      const [emailList, draftList] = await Promise.all([
        fetchEmails(emailToFetch, 'all').catch(() => []),
        fetchDrafts().catch(() => [])
      ]);
      if (Array.isArray(emailList)) {
        const deletedIds = getDeletedEmailIds();
        const remoteDeleted = deletedTombstonesRef.current;
        const trashedIds = getTrashedEmailIds();
        const cleanTarget = extractCleanAddress(emailToFetch);

        const clean: EmailMessage[] = emailList
          .filter(e => {
            if (!e || !e.id) return false;
            if (e.status === 'deleted' || (e.folder as string) === 'deleted') return false;
            const msgId = ((e as any).messageId || e.raw?.messageId || '').trim().toLowerCase().replace(/^[<]+|[>]+$/g, '');
            if (deletedIds.has(e.id) || remoteDeleted.has(e.id)) return false;
            if (msgId && (deletedIds.has(msgId) || remoteDeleted.has(msgId))) return false;
            const recips = getAllCleanAddresses(e.recipient || e.to_email || e.to);
            const sender = extractCleanAddress(e.sender || e.from_email || e.from);
            return recips.includes(cleanTarget) || sender === cleanTarget;
          })
          .map(e => {
            const msgId = ((e as any).messageId || e.raw?.messageId || '').trim().toLowerCase().replace(/^[<]+|[>]+$/g, '');
            const isLocallyTrashed = trashedIds.has(e.id) || (msgId ? trashedIds.has(msgId) : false);
            if (isLocallyTrashed || isTrashedEmail(e)) {
              return { ...e, folder: 'trash' as MailFolder, status: 'trash' as const };
            }
            const isInboxLike = !isSpamEmail(e) && !isSentEmail(e) && !isScheduledOrOutboxEmail(e) && e.folder !== 'drafts';
            const category = e.category && e.category !== 'primary'
              ? e.category
              : (isInboxLike
                  ? classifyEmailCategory({
                      from: e.from_email || e.sender || '',
                      subject: e.subject || '',
                      body: e.body_text || e.body || e.body_html || ''
                    })
                  : (e.category || 'primary'));
            const folder = isInboxLike && (e.folder === 'primary' || !e.folder || (e.folder as string) === 'inbox')
              ? (category as MailFolder)
              : e.folder;
            return { ...e, category, folder };
          });

        setAllEmails((prev) => {
          const map = new Map<string, EmailMessage>();
          // Keep existing non-deleted items first
          for (const item of prev) {
            const msgId = ((item as any).messageId || item.raw?.messageId || '').trim().toLowerCase().replace(/^[<]+|[>]+$/g, '');
            if (!deletedIds.has(item.id) && !remoteDeleted.has(item.id) && (!msgId || (!deletedIds.has(msgId) && !remoteDeleted.has(msgId)))) {
              map.set(item.id, item);
            }
          }
          // Merge API results, honoring any local/remote trash or spam state
          for (const item of clean) {
            const existing = map.get(item.id);
            if (existing) {
              const preserveTrash = isTrashedEmail(existing) && !isTrashedEmail(item) && trashedIds.has(item.id);
              map.set(item.id, {
                ...existing,
                ...item,
                folder: preserveTrash ? 'trash' : (item.folder || existing.folder),
                status: preserveTrash ? 'trash' : (item.status || existing.status),
                is_read: Boolean(existing.is_read || item.is_read),
                read: Boolean(existing.is_read || item.is_read),
                is_starred: item.is_starred !== undefined ? Boolean(item.is_starred) : Boolean(existing.is_starred),
                starred: item.is_starred !== undefined ? Boolean(item.is_starred) : Boolean(existing.is_starred)
              });
            } else {
              map.set(item.id, item);
            }
          }
          const merged = Array.from(map.values()).sort(
            (a, b) => new Date(b.received_at || b.date || b.created_at || 0).getTime() - new Date(a.received_at || a.date || a.created_at || 0).getTime()
          );
          setCachedEmails(emailToFetch, merged);
          return merged;
        });
      }
      if (Array.isArray(draftList)) {
        setDrafts(draftList);
      }
    } catch {} finally {
      if (!silent) setIsLoadingEmails(false);
    }
  }, [activeEmail]);

  useEffect(() => {
    loadMailData(activeEmail);
  }, [loadMailData, activeEmail]);

  // Real-time Server-Sent Events (SSE) listener for instantaneous inbound email delivery
  useEffect(() => {
    let eventSource: EventSource | null = null;
    let reconnectTimeout: any = null;
    let isMounted = true;

    const connectSSE = () => {
      if (!isMounted) return;
      try {
        eventSource = new EventSource('/api/emails/stream');
        eventSource.onmessage = (event) => {
          try {
            const data = JSON.parse(event.data);
            if (data.type === 'new_email' && data.email) {
              const incoming: EmailMessage = data.email;
              const myTarget = activeEmail.toLowerCase().trim();
              const myPrefix = myTarget.replace(/@.*$/, '');
              const rawTo = String(incoming.recipient || incoming.to_email || incoming.to || '').toLowerCase();
              const rawFrom = String(incoming.from_email || incoming.sender || incoming.from || '').toLowerCase();

              const isForMe =
                !myTarget ||
                rawTo.includes(myTarget) ||
                rawTo.includes(myPrefix) ||
                rawFrom.includes(myTarget) ||
                rawFrom.includes(myPrefix);

              if (isForMe) {
                setAllEmails((prev) => {
                  const isExisting = prev.some((p) => p.id === incoming.id);
                  const updated = deduplicateEmailList([incoming, ...prev]);
                  setCachedEmails(activeEmail, updated);

                  if (!isExisting && !incoming.is_read) {
                    const senderTitle = incoming.sender_name || (typeof incoming.sender === 'string' ? incoming.sender.split('@')[0] : 'New Email');
                    const snippet = (incoming.body_text || incoming.text || incoming.body || '')
                      .replace(/<[^>]+>/g, '')
                      .trim()
                      .slice(0, 100);
                    triggerPushNotification({
                      title: `✉️ ${senderTitle}`,
                      body: `${incoming.subject || '(No Subject)'}${snippet ? ' — ' + snippet : ''}`,
                      emailId: incoming.id,
                      sender: incoming.from_email || incoming.sender,
                      onClick: () => {
                        setSelectedEmail(incoming);
                      }
                    });
                  }

                  return updated;
                });
              }
            }
          } catch {}
        };
        eventSource.onerror = () => {
          if (eventSource) {
            eventSource.close();
            eventSource = null;
          }
          if (isMounted) {
            clearTimeout(reconnectTimeout);
            reconnectTimeout = setTimeout(connectSSE, 10000);
          }
        };
      } catch {}
    };

    connectSSE();

    return () => {
      isMounted = false;
      clearTimeout(reconnectTimeout);
      if (eventSource) eventSource.close();
    };
  }, [activeEmail]);

  // Periodic background sync every 20 seconds (Firestore onSnapshot handles instant updates)
  useEffect(() => {
    const timer = setInterval(() => {
      loadMailData(activeEmail, true);
    }, 20000);
    return () => clearInterval(timer);
  }, [loadMailData, activeEmail]);

  // Instant sync when user switches back to tab or focuses window
  useEffect(() => {
    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible') {
        loadMailData(activeEmail, true);
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    window.addEventListener('focus', handleVisibilityOrFocus);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      window.removeEventListener('focus', handleVisibilityOrFocus);
    };
  }, [loadMailData, activeEmail]);

  // Sync Emails action (inbound + historical)
  const handleSyncEmails = async () => {
    setIsSyncing(true);
    try {
      await syncEmails(activeEmail);
      await loadMailData(activeEmail, false);
    } catch (e: any) {
      console.warn('Sync note:', e);
    } finally {
      setIsSyncing(false);
    }
  };

  // Copy email
  const handleCopyEmail = () => {
    navigator.clipboard.writeText(activeEmail);
    setIsCopied(true);
    setTimeout(() => setIsCopied(false), 2000);
  };

  // Star toggle (syncs to Firestore + API)
  const handleToggleStar = async (emailId: string, currentStarred: boolean, e: React.MouseEvent) => {
    e.stopPropagation();
    const nextStarred = !currentStarred;
    setAllEmails((prev) => {
      const updated = prev.map((m) => (m.id === emailId ? { ...m, is_starred: nextStarred, starred: nextStarred } : m));
      setCachedEmails(activeEmail, updated);
      return updated;
    });
    setSelectedEmail((prev) => (prev && prev.id === emailId ? { ...prev, is_starred: nextStarred, starred: nextStarred } : prev));
    try {
      await Promise.allSettled([
        updateEmailInFirestore(emailId, { is_starred: nextStarred, starred: nextStarred }),
        updateEmailStatus(emailId, { is_starred: nextStarred })
      ]);
    } catch {}
  };

  // Select email and mark as read in Firestore
  const handleSelectEmail = async (m: EmailMessage) => {
    setSelectedEmail(m);
    if (!m.is_read) {
      setAllEmails((prev) =>
        prev.map((e) => (e.id === m.id ? { ...e, is_read: true, read: true } : e))
      );
      try {
        await updateEmailInFirestore(m.id, { is_read: true, read: true });
        await updateEmailStatus(m.id, { is_read: true });
      } catch {}
    }
  };

  // Open Compose for new email
  const handleOpenCompose = () => {
    setActiveDraft(null);
    setComposeInitialTo('');
    setComposeInitialSubject('');
    setComposeInitialBody('');
    setIsComposeOpen(true);
  };

  // Open Compose to continue editing a saved draft
  const handleSelectDraft = (draft: Draft) => {
    setActiveDraft(draft);
    setComposeInitialTo(draft.to || '');
    setComposeInitialSubject(draft.subject || '');
    setComposeInitialBody(draft.body || '');
    setIsComposeOpen(true);
  };

  // Delete draft
  const handleDeleteDraft = async (draftId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setDrafts((prev) => prev.filter((d) => d.id !== draftId));
    try {
      await deleteDraft(draftId);
    } catch {}
  };

  // Reply handler
  const handleReply = (to: string, subject: string) => {
    setSelectedEmail(null);
    setActiveDraft(null);
    setComposeInitialTo(to);
    setComposeInitialSubject(subject);
    setComposeInitialBody('');
    setIsComposeOpen(true);
  };

  // Forward handler
  const handleForward = (email: EmailMessage) => {
    setSelectedEmail(null);
    setActiveDraft(null);
    setComposeInitialTo('');
    setComposeInitialSubject(`Fwd: ${email.subject}`);
    setComposeInitialBody(`\n\n---------- Forwarded message ---------\nFrom: ${email.sender}\nDate: ${email.received_at}\nSubject: ${email.subject}\nTo: ${email.recipient}\n\n${email.body_text || email.body || ''}`);
    setIsComposeOpen(true);
  };

  // Email Move to trash (instant optimistic update + Firestore update)
  const handleMoveToTrash = async (id: string) => {
    setTrashedEmailId(id, true);
    setAllEmails((prev) => {
      const updated = prev.map((m) => (m.id === id ? { ...m, folder: 'trash' as MailFolder, status: 'trash' as const } : m));
      setCachedEmails(activeEmail, updated);
      return updated;
    });
    setSelectedEmail((prev) => (prev && prev.id === id ? { ...prev, folder: 'trash', status: 'trash' } : prev));
    try {
      await Promise.allSettled([
        deleteEmailInFirestore(id, false),
        updateEmailStatus(id, { folder: 'trash' })
      ]);
    } catch {}
  };

  // Restore email from trash back to Inbox
  const handleRestoreEmail = async (id: string) => {
    setTrashedEmailId(id, false);
    const target = allEmails.find(m => m.id === id);
    const restoredCategory = target
      ? classifyEmailCategory({
          from: target.from_email || target.sender || '',
          subject: target.subject || '',
          body: target.body_text || target.body || target.body_html || ''
        })
      : 'primary';
    setAllEmails((prev) => {
      const updated = prev.map((m) => (m.id === id ? { ...m, folder: restoredCategory as MailFolder, category: restoredCategory, status: 'inbox' as const } : m));
      setCachedEmails(activeEmail, updated);
      return updated;
    });
    setSelectedEmail((prev) => (prev && prev.id === id ? { ...prev, folder: restoredCategory as MailFolder, category: restoredCategory, status: 'inbox' } : prev));
    try {
      await Promise.allSettled([
        updateEmailInFirestore(id, { folder: restoredCategory as MailFolder, category: restoredCategory, status: 'inbox' }),
        restoreEmail(id)
      ]);
    } catch {}
  };

  // Email Move to spam
  const handleMoveToSpam = async (id: string) => {
    setTrashedEmailId(id, false);
    setAllEmails((prev) => {
      const updated = prev.map((m) => (m.id === id ? { ...m, folder: 'spam' as MailFolder, status: 'spam' as const } : m));
      setCachedEmails(activeEmail, updated);
      return updated;
    });
    setSelectedEmail(null);
    try {
      await Promise.allSettled([
        updateEmailInFirestore(id, { folder: 'spam', status: 'spam' }),
        updateEmailStatus(id, { folder: 'spam' })
      ]);
    } catch {}
  };

  // Delete email permanently (with tombstone so it never resurrects)
  const handleDeleteEmail = async (id: string) => {
    const target = allEmails.find(m => m.id === id);
    const messageId = ((target as any)?.messageId || target?.raw?.messageId || '').trim().toLowerCase().replace(/^[<]+|[>]+$/g, '');
    setDeletedEmailId(id);
    deletedTombstonesRef.current.add(id);
    if (messageId) {
      setDeletedEmailId(messageId);
      deletedTombstonesRef.current.add(messageId);
    }
    setTrashedEmailId(id, false);
    setAllEmails((prev) => {
      const updated = prev.filter((m) => m.id !== id);
      setCachedEmails(activeEmail, updated);
      return updated;
    });
    setSelectedEmail(null);
    try {
      await Promise.allSettled([
        deleteEmailInFirestore(id, true, messageId || undefined),
        deleteEmail(id, true)
      ]);
    } catch {}
  };

  // Batch move to trash
  const handleBatchMoveToTrash = async (ids: string[]) => {
    const idSet = new Set(ids);
    ids.forEach(id => setTrashedEmailId(id, true));
    setAllEmails((prev) => {
      const updated = prev.map((m) => (idSet.has(m.id) ? { ...m, folder: 'trash' as MailFolder, status: 'trash' as const } : m));
      setCachedEmails(activeEmail, updated);
      return updated;
    });
    try {
      await Promise.allSettled([
        ...ids.map(id => deleteEmailInFirestore(id, false)),
        batchEmailAction(ids, 'trash')
      ]);
    } catch {}
  };

  // Batch delete permanently
  const handleBatchDeletePermanently = async (ids: string[]) => {
    const idSet = new Set(ids);
    const msgIdMap = new Map<string, string>();
    ids.forEach(id => {
      const target = allEmails.find(m => m.id === id);
      const messageId = ((target as any)?.messageId || target?.raw?.messageId || '').trim().toLowerCase().replace(/^[<]+|[>]+$/g, '');
      setDeletedEmailId(id);
      deletedTombstonesRef.current.add(id);
      if (messageId) {
        setDeletedEmailId(messageId);
        deletedTombstonesRef.current.add(messageId);
        msgIdMap.set(id, messageId);
      }
      setTrashedEmailId(id, false);
    });
    setAllEmails((prev) => {
      const updated = prev.filter((m) => !idSet.has(m.id));
      setCachedEmails(activeEmail, updated);
      return updated;
    });
    try {
      await Promise.allSettled([
        ...ids.map(id => deleteEmailInFirestore(id, true, msgIdMap.get(id))),
        batchEmailAction(ids, 'delete_permanent')
      ]);
    } catch {}
  };

  // Batch restore
  const handleBatchRestore = async (ids: string[]) => {
    const idSet = new Set(ids);
    ids.forEach(id => setTrashedEmailId(id, false));
    setAllEmails((prev) => {
      const updated = prev.map((m) => (idSet.has(m.id) ? { ...m, folder: 'primary' as MailFolder, category: 'primary' as const, status: 'inbox' as const } : m));
      setCachedEmails(activeEmail, updated);
      return updated;
    });
    try {
      await Promise.allSettled([
        ...ids.map(id => updateEmailInFirestore(id, { folder: 'primary', category: 'primary', status: 'inbox' })),
        batchEmailAction(ids, 'restore')
      ]);
    } catch {}
  };

  // Empty trash completely (confirmed inline in EmailListView, no blocking window.confirm)
  const handleEmptyTrash = async () => {
    const trashEmails = allEmails.filter((e) => isTrashedEmail(e));
    if (trashEmails.length === 0) return;

    const trashIds = new Set(trashEmails.map(e => e.id));
    trashEmails.forEach(e => {
      const messageId = ((e as any)?.messageId || e?.raw?.messageId || '').trim().toLowerCase().replace(/^[<]+|[>]+$/g, '');
      setDeletedEmailId(e.id);
      deletedTombstonesRef.current.add(e.id);
      if (messageId) {
        setDeletedEmailId(messageId);
        deletedTombstonesRef.current.add(messageId);
      }
      setTrashedEmailId(e.id, false);
    });
    setAllEmails((prev) => {
      const updated = prev.filter((m) => !trashIds.has(m.id) && !isTrashedEmail(m));
      setCachedEmails(activeEmail, updated);
      return updated;
    });
    try {
      await Promise.allSettled([
        ...trashEmails.map(e => {
          const messageId = ((e as any)?.messageId || e?.raw?.messageId || '').trim().toLowerCase().replace(/^[<]+|[>]+$/g, '');
          return deleteEmailInFirestore(e.id, true, messageId || undefined);
        }),
        emptyTrash(activeEmail)
      ]);
    } catch {}
  };

  // Email sent callback: optimistic insert so sent email never disappears!
  const handleEmailSent = (sentEmail?: any) => {
    if (sentEmail) {
      setAllEmails((prev) => {
        const updated = [sentEmail, ...prev.filter((e) => e.id !== sentEmail.id)];
        setCachedEmails(activeEmail, updated);
        return updated;
      });
    }
    loadMailData(activeEmail, true);
  };

  // Auth Success
  const handleAuthSuccess = (authenticatedUser: UserProfile) => {
    setUser(authenticatedUser);
    setActiveEmail(authenticatedUser.email);
    setStoredActiveEmail(authenticatedUser.email);
    setStoredUser(authenticatedUser);
    setViewMode('app');
    const cached = getCachedEmails(authenticatedUser.email);
    setAllEmails(cached);
    loadMailData(authenticatedUser.email, false);
  };

  // Suspicious login detected during sign-in
  const handleSuspiciousLoginDetected = (data: any) => {
    setSuspiciousLoginData(data);
    setIsSuspiciousModalOpen(true);
  };

  // Multi-account switch handler (Seamless, instant cache switch with no flickering)
  const handleSwitchAccount = async (email: string) => {
    const switched = await switchActiveAccount(email);
    const targetEmail = switched ? switched.email : email;
    if (switched) {
      const newUser: UserProfile = {
        id: switched.id,
        email: switched.email,
        username: switched.username,
        first_name: switched.name,
        role: (switched.role as any) || 'user'
      };
      setUser(newUser);
      setActiveEmail(switched.email);
      setStoredActiveEmail(switched.email);
      setStoredUser(newUser);
    } else {
      setActiveEmail(email);
      setStoredActiveEmail(email);
    }
    // Reset selection and switch to target account's emails
    setSelectedEmail(null);
    const cached = getCachedEmails(targetEmail);
    setAllEmails(cached);
    // Fetch fresh emails for target account
    loadMailData(targetEmail, false);
  };

  // Logout active account via Firebase
  const handleLogout = async () => {
    try {
      await authLogout();
    } catch {}
    try {
      const token = getAuthToken();
      if (token) {
        fetch('/api/security/sessions/revoke', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ session_token: token })
        }).catch(() => {});
      }
    } catch {}
    clearAuthToken();
    setUser(null);
    setActiveEmail('');
    setStoredActiveEmail('');
    setAllEmails([]);
    setViewMode('hero');
  };

  // Logout all accounts
  const handleLogoutAll = () => {
    localStorage.removeItem('goldmailer_multi_accounts');
    clearAuthToken();
    setUser(null);
    setActiveEmail('');
    setStoredActiveEmail('');
    setAllEmails([]);
    setViewMode('hero');
  };

  // Helper to resolve inbox category cleanly for any non-trash/non-spam/non-sent message
  const getEmailCategory = (e: EmailMessage): 'primary' | 'promotions' | 'social' | 'updates' => {
    if (e.category === 'promotions' || e.folder === 'promotions') return 'promotions';
    if (e.category === 'social' || e.folder === 'social') return 'social';
    if (e.category === 'updates' || e.folder === 'updates') return 'updates';
    return classifyEmailCategory({
      from: e.from_email || e.sender || '',
      subject: e.subject || '',
      body: e.body_text || e.body || e.body_html || ''
    });
  };

  // Filter emails for the currently selected folder (Strict isolation)
  const emailsForFolder = React.useMemo(() => {
    const filtered = allEmails.filter((e) => {
      const folder = currentFolder;

      // Trash: ONLY show emails marked as trash
      if (folder === 'trash') {
        return isTrashedEmail(e);
      }

      // Exclude trash from all other folders
      if (isTrashedEmail(e)) return false;

      // Spam: ONLY show spam emails in spam folder
      if (folder === 'spam') {
        return isSpamEmail(e);
      }

      // Exclude spam from all other folders (including Primary, Starred, All Mail)
      if (isSpamEmail(e)) return false;

      // All Inboxes / All Mail: show all non-trash, non-spam emails
      if (folder === 'all_inboxes' || folder === 'all_mail') {
        return true;
      }

      // Sent folder: strictly sent emails
      if (folder === 'sent') {
        return isSentEmail(e);
      }

      // Scheduled / Outbox folder
      if (folder === 'scheduled' || folder === 'outbox') {
        return isScheduledOrOutboxEmail(e);
      }

      // Starred folder (excludes trash & spam)
      if (folder === 'starred') {
        return Boolean(e.is_starred || e.starred);
      }

      // Drafts folder handled separately by drafts state
      if (folder === 'drafts') {
        return false;
      }

      // Exclude sent, scheduled, outbox, drafts from inbox category tabs
      if (isSentEmail(e) || isScheduledOrOutboxEmail(e) || e.folder === 'drafts') {
        return false;
      }

      const cat = getEmailCategory(e);
      if (folder === 'primary') return cat === 'primary';
      if (folder === 'promotions') return cat === 'promotions';
      if (folder === 'social') return cat === 'social';
      if (folder === 'updates') return cat === 'updates';

      return false;
    });

    return deduplicateEmailList(filtered);
  }, [allEmails, currentFolder]);

  // Unread / count metrics for folders (strictly excludes trash & spam)
  const unreadCounts = React.useMemo(() => {
    const counts = {
      primary: 0,
      promotions: 0,
      social: 0,
      updates: 0,
      starred: 0,
      sent: 0,
      scheduled: 0,
      drafts: drafts.length,
      all_mail: 0,
      spam: 0,
      trash: 0
    };
    for (const e of allEmails) {
      if (isTrashedEmail(e)) {
        counts.trash++;
        continue;
      }
      if (isSpamEmail(e)) {
        counts.spam++;
        continue;
      }
      counts.all_mail++;
      if (e.is_starred || e.starred) counts.starred++;
      if (isSentEmail(e)) {
        counts.sent++;
        continue;
      }
      if (isScheduledOrOutboxEmail(e)) {
        counts.scheduled++;
        continue;
      }
      if (e.folder === 'drafts') continue;
      if (!e.is_read && !e.read) {
        const cat = getEmailCategory(e);
        counts[cat]++;
      }
    }
    return counts;
  }, [allEmails, drafts.length]);

  // Filter emails by toolbar chip (all / unread / starred) and search query
  const filteredEmails = emailsForFolder.filter((e) => {
    if (folderFilter === 'unread' && (e.is_read || e.read)) return false;
    if (folderFilter === 'starred' && !e.is_starred && !e.starred) return false;

    if (!searchQuery.trim()) return true;
    const q = searchQuery.toLowerCase().trim();
    const htmlPlain = (e.body_html || e.html || '').replace(/<[^>]+>/g, ' ');
    return (
      (e.subject && e.subject.toLowerCase().includes(q)) ||
      (e.sender && e.sender.toLowerCase().includes(q)) ||
      (e.from_email && e.from_email.toLowerCase().includes(q)) ||
      (e.sender_name && e.sender_name.toLowerCase().includes(q)) ||
      (e.recipient && e.recipient.toLowerCase().includes(q)) ||
      (e.to_email && e.to_email.toLowerCase().includes(q)) ||
      (e.body_text && e.body_text.toLowerCase().includes(q)) ||
      (htmlPlain && htmlPlain.toLowerCase().includes(q))
    );
  });

  // Only show minimal loader if user explicitly requested webmail without any cached session
  if (authLoading && !user && !getStoredUser() && viewMode === 'app') {
    return (
      <div className={`min-h-screen flex flex-col items-center justify-center font-sans ${darkMode ? 'bg-[#121214] text-white' : 'bg-[#faf8f6] text-zinc-900'}`}>
        <div className="flex flex-col items-center space-y-3.5">
          <div className="w-12 h-12 rounded-2xl bg-gradient-to-tr from-[#FF6A00] to-[#FF8C42] flex items-center justify-center shadow-lg shadow-orange-500/20 text-white font-black text-xl">
            G
          </div>
          <div className="w-7 h-7 border-2 border-[#FF6A00]/25 border-t-[#FF6A00] rounded-full animate-spin" />
          <p className="text-xs text-zinc-400 font-medium tracking-wide">Loading GoldMailer...</p>
        </div>
      </div>
    );
  }

  return (
    <div className={`min-h-screen flex flex-col font-sans transition-colors ${
      darkMode ? 'bg-[#121214] text-white' : 'bg-[#faf8f6] text-zinc-900'
    }`}>
      {/* Real-time Push Alert for Other Device Approval */}
      <DeviceApprovalPrompt />

      {/* Hero Landing Page View */}
      {viewMode === 'hero' ? (
        <HeroLegalPage
          initialSection={heroInitialSection}
          onBackToApp={() => setViewMode('app')}
          onOpenLogin={() => {
            setAuthMode('login');
            setIsAuthOpen(true);
          }}
          onOpenRegister={() => {
            setAuthMode('register');
            setIsAuthOpen(true);
          }}
          onGetStarted={() => {
            setAuthMode('register');
            setIsAuthOpen(true);
          }}
          onOpenOAuthDev={() => setIsOAuthDevOpen(true)}
          darkMode={darkMode}
          onToggleDarkMode={toggleDarkMode}
          user={user}
        />
      ) : (
        /* Permanent Webmail View */
        <div className="flex-1 flex flex-col min-h-screen">
          {/* Header */}
          <GmailHeader
            onOpenDrawer={() => setIsDrawerOpen(true)}
            onOpenAccountSwitcher={() => setIsAccountSwitcherOpen(true)}
            searchQuery={searchQuery}
            onSearchChange={setSearchQuery}
            user={user}
            activeEmail={activeEmail}
            isSyncing={isSyncing}
            onSyncEmails={handleSyncEmails}
            darkMode={darkMode}
            onToggleDarkMode={toggleDarkMode}
            onOpenOAuthDev={() => setIsOAuthDevOpen(true)}
            onOpenAdmin={isMiracleAdmin ? () => setIsAdminOpen(true) : undefined}
            notifPermission={notifPermission}
            onToggleNotifications={handleToggleNotifications}
            activity={activity}
            onOpenSecurity={() => {
              setSettingsInitialTab('devices');
              setIsSettingsOpen(true);
            }}
          />

          {/* Push Notification Banner */}
          {showNotifBanner && notifPermission === 'default' && (
            <div className="mx-3 sm:mx-4 mb-2 px-4 py-2.5 rounded-2xl bg-gradient-to-r from-[#FF6A00]/20 via-[#FF8C42]/15 to-transparent border border-[#FF6A00]/30 flex items-center justify-between gap-3 text-xs">
              <div className="flex items-center gap-2.5 text-zinc-200">
                <Bell className="w-4 h-4 text-[#FF8C42] flex-shrink-0 animate-bounce" />
                <span>Enable <strong>Push Notifications</strong> for instant alerts on phone & desktop when new emails arrive.</span>
              </div>
              <div className="flex items-center gap-2 flex-shrink-0">
                <button
                  type="button"
                  onClick={async () => {
                    const granted = await requestNotificationPermission();
                    setNotifPermission(getNotificationPermission());
                    setShowNotifBanner(false);
                    if (!granted) localStorage.setItem('goldmail_hide_notif_banner', 'true');
                  }}
                  className="px-3 py-1 rounded-xl bg-gradient-to-r from-[#FF6A00] to-[#FF8C42] text-white font-bold text-xs hover:opacity-90 shadow-sm cursor-pointer"
                >
                  Enable
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowNotifBanner(false);
                    localStorage.setItem('goldmail_hide_notif_banner', 'true');
                  }}
                  className="p-1 text-zinc-400 hover:text-white rounded-lg hover:bg-white/10 cursor-pointer"
                  title="Dismiss"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* Desktop Sidebar + Content Layout */}
          <div className="flex-1 flex min-h-0 overflow-hidden">
            {/* Desktop Persistent Sidebar */}
            <GmailSidebar
              currentFolder={currentFolder}
              onSelectFolder={(folder) => setCurrentFolder(folder)}
              unreadCounts={unreadCounts}
              user={user}
              onOpenCompose={handleOpenCompose}
              onOpenSettings={() => setIsSettingsOpen(true)}
              onOpenOAuthDev={() => setIsOAuthDevOpen(true)}
              onOpenAdmin={isMiracleAdmin ? () => setIsAdminOpen(true) : undefined}
              darkMode={darkMode}
              activeTab={mainTab}
              onOpenPhone={() => {
                setMainTab('phone');
                window.location.hash = '#phone';
              }}
              onOpenEmail={() => {
                setMainTab('email');
                window.location.hash = '#email';
              }}
            />

            {/* Main Content Area: Phone Hub or Email Inbox + Activity Footer */}
            <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
              {mainTab === 'phone' ? (
                <main className="flex-1 flex flex-col min-h-0 overflow-y-auto">
                  <PhoneHubView
                    user={user}
                    darkMode={darkMode}
                    onOpenEmail={() => {
                      setMainTab('email');
                      window.location.hash = '#email';
                    }}
                  />
                </main>
              ) : (
                <main className="flex-1 flex flex-col min-h-0 overflow-hidden">
                  <EmailListView
                    currentFolder={currentFolder}
                    emails={filteredEmails}
                    drafts={drafts}
                    activeEmail={activeEmail}
                    isLoading={isLoadingEmails}
                    isRefreshing={isSyncing}
                    onRefresh={handleSyncEmails}
                    onSelectEmail={handleSelectEmail}
                    onSelectDraft={handleSelectDraft}
                    onDeleteDraft={handleDeleteDraft}
                    onToggleStar={handleToggleStar}
                    onOpenCompose={handleOpenCompose}
                    isCopied={isCopied}
                    onCopyEmail={handleCopyEmail}
                    darkMode={darkMode}
                    onSelectFolder={(folder) => setCurrentFolder(folder)}
                    unreadCounts={unreadCounts}
                    onMoveToTrash={handleMoveToTrash}
                    onDeletePermanently={handleDeleteEmail}
                    onRestoreEmail={handleRestoreEmail}
                    onBatchMoveToTrash={handleBatchMoveToTrash}
                    onBatchDeletePermanently={handleBatchDeletePermanently}
                    onBatchRestore={handleBatchRestore}
                    onEmptyTrash={handleEmptyTrash}
                    folderFilter={folderFilter}
                    onFolderFilterChange={setFolderFilter}
                  />
                </main>
              )}

              {/* Gmail-style Last Account Activity Footer (Requirement 5) */}
              {activity?.ip && (
                <div className={`px-4 py-1.5 border-t text-[11px] flex items-center justify-between flex-shrink-0 ${
                  darkMode ? 'border-white/5 bg-[#151619]/90 text-zinc-400' : 'border-orange-100 bg-orange-50/80 text-zinc-600'
                }`}>
                  <span className="hidden sm:inline">GoldMailer security protection active</span>
                  <div className="flex items-center gap-2 ml-auto">
                    <span>
                      Last account activity: <strong className="font-mono text-white dark:text-zinc-200">IP {activity.ip} ({activity.city || activity.country || 'Location'})</strong>
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setSettingsInitialTab('devices');
                        setIsSettingsOpen(true);
                      }}
                      className="text-[#FF8C42] hover:underline font-semibold cursor-pointer"
                    >
                      Details
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Down-side Navigation Bar (Email & Phone Tabs) - Compact & Sleek */}
          <nav
            aria-label="Downside Navigation"
            className={`sticky bottom-0 z-30 w-full border-t transition-colors ${
              darkMode
                ? 'bg-[#151619]/95 border-white/10 backdrop-blur-md'
                : 'bg-white/95 border-orange-200/60 backdrop-blur-md shadow-[0_-2px_12px_rgba(0,0,0,0.03)]'
            }`}
          >
            <div className="max-w-md mx-auto px-4 py-1 flex items-center justify-around">
              {/* Email Tab */}
              <button
                type="button"
                onClick={() => {
                  setMainTab('email');
                  window.location.hash = '#email';
                }}
                className={`flex flex-col items-center gap-0.5 px-5 py-1 rounded-xl transition-all cursor-pointer relative ${
                  mainTab === 'email'
                    ? 'text-[#FF6A00] font-bold bg-[#FF6A00]/12 shadow-xs'
                    : darkMode
                      ? 'text-zinc-400 hover:text-zinc-200 hover:bg-white/5'
                      : 'text-zinc-600 hover:text-zinc-900 hover:bg-orange-50'
                }`}
              >
                <div className="relative">
                  <Mail className="w-4 h-4 stroke-[2.2]" />
                  {unreadCounts.primary > 0 && (
                    <span className="absolute -top-1 -right-2 bg-[#FF6A00] text-white text-[9px] font-black px-1 min-w-[15px] h-3.5 rounded-full flex items-center justify-center shadow-xs">
                      {unreadCounts.primary > 99 ? '99+' : unreadCounts.primary}
                    </span>
                  )}
                </div>
                <span className="text-[10px] font-medium tracking-wide">Email</span>
                {mainTab === 'email' && (
                  <span className="w-4 h-0.5 rounded-full bg-[#FF6A00] mt-0.5" />
                )}
              </button>

              {/* Phone Tab */}
              <button
                type="button"
                onClick={() => {
                  setMainTab('phone');
                  window.location.hash = '#phone';
                }}
                className={`flex flex-col items-center gap-0.5 px-5 py-1 rounded-xl transition-all cursor-pointer relative ${
                  mainTab === 'phone'
                    ? 'text-[#FF6A00] font-bold bg-[#FF6A00]/12 shadow-xs'
                    : darkMode
                      ? 'text-zinc-400 hover:text-zinc-200 hover:bg-white/5'
                      : 'text-zinc-600 hover:text-zinc-900 hover:bg-orange-50'
                }`}
              >
                <div className="relative">
                  <Phone className="w-4 h-4 stroke-[2.2]" />
                  <span className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-emerald-500 ring-2 ring-white dark:ring-[#151619] animate-pulse" />
                </div>
                <span className="text-[10px] font-medium tracking-wide">Phone & SMS</span>
                {mainTab === 'phone' && (
                  <span className="w-4 h-0.5 rounded-full bg-[#FF6A00] mt-0.5" />
                )}
              </button>
            </div>
          </nav>

          {/* Drawer Sidebar */}
          <GmailDrawer
            isOpen={isDrawerOpen}
            onClose={() => setIsDrawerOpen(false)}
            currentFolder={currentFolder}
            onSelectFolder={(folder) => setCurrentFolder(folder)}
            unreadCounts={unreadCounts}
            user={user}
            onOpenCompose={handleOpenCompose}
            onOpenSettings={() => setIsSettingsOpen(true)}
            onOpenHelp={() => {
              setSettingsInitialTab('forwarding');
              setIsSettingsOpen(true);
            }}
            onOpenAdmin={isMiracleAdmin ? () => setIsAdminOpen(true) : undefined}
            onOpenHeroPage={(section) => {
              setViewMode('hero');
              if (section) setHeroInitialSection(section);
            }}
            onOpenOAuthDev={() => setIsOAuthDevOpen(true)}
            darkMode={darkMode}
            activeTab={mainTab}
            onOpenPhone={() => {
              setMainTab('phone');
              window.location.hash = '#phone';
            }}
            onOpenEmail={() => {
              setMainTab('email');
              window.location.hash = '#email';
            }}
          />
        </div>
      )}

      {/* Compose Email Modal (with auto-save draft every 3s) */}
      <ComposeModal
        isOpen={isComposeOpen}
        onClose={() => setIsComposeOpen(false)}
        activeEmail={activeEmail}
        onEmailSent={handleEmailSent}
        initialDraft={activeDraft}
        initialTo={composeInitialTo}
        initialSubject={composeInitialSubject}
        initialBody={composeInitialBody}
      />

      {/* Email Detail Reading Modal */}
      {selectedEmail && (
        <EmailDetailModal
          email={selectedEmail}
          onClose={() => setSelectedEmail(null)}
          onDelete={handleDeleteEmail}
          onMoveToTrash={handleMoveToTrash}
          onRestore={handleRestoreEmail}
          onMoveToSpam={handleMoveToSpam}
          onToggleStar={(id, starred) => handleToggleStar(id, starred, { stopPropagation: () => {} } as any)}
          onReply={handleReply}
          onForward={handleForward}
          darkMode={darkMode}
        />
      )}

      {/* Account Creation Flow & Login Wizard */}
      <AuthWizardModal
        isOpen={isAuthOpen}
        onClose={() => setIsAuthOpen(false)}
        onSuccess={handleAuthSuccess}
        initialMode={authMode}
        initialResetToken={resetToken}
        initialResetEmail={resetEmail}
        onSuspiciousLoginDetected={handleSuspiciousLoginDetected}
      />

      {/* Suspicious Login Modal (Screen detected new device) */}
      <SuspiciousLoginModal
        isOpen={isSuspiciousModalOpen}
        onClose={() => setIsSuspiciousModalOpen(false)}
        data={suspiciousLoginData}
        onLoginApproved={(approvedUser) => {
          setIsSuspiciousModalOpen(false);
          handleAuthSuccess(approvedUser);
        }}
      />

      {/* OAuth 2.0 Consent Screen Modal */}
      <OAuthConsentModal
        isOpen={isOAuthConsentOpen}
        onClose={() => setIsOAuthConsentOpen(false)}
        clientId={oauthParams.clientId}
        redirectUri={oauthParams.redirectUri}
        scope={oauthParams.scope}
        state={oauthParams.state}
        user={user}
      />

      {/* OAuth 2.0 Developer Portal Modal */}
      <OAuthDeveloperModal
        isOpen={isOAuthDevOpen}
        onClose={() => setIsOAuthDevOpen(false)}
        activeEmail={activeEmail}
      />

      {/* Account Switcher Sheet (Multi-Account Manager) */}
      <AccountSwitcherSheet
        isOpen={isAccountSwitcherOpen}
        onClose={() => setIsAccountSwitcherOpen(false)}
        activeEmail={activeEmail}
        user={user}
        onSwitchAccount={handleSwitchAccount}
        onOpenSettings={() => setIsSettingsOpen(true)}
        onOpenOAuthDev={() => setIsOAuthDevOpen(true)}
        onOpenAdmin={isMiracleAdmin ? () => setIsAdminOpen(true) : undefined}
        onOpenHeroPage={(section) => {
          setViewMode('hero');
          setHeroInitialSection(section);
        }}
        onOpenAuth={(mode) => {
          setAuthMode(mode || 'login');
          setIsAuthOpen(true);
        }}
        onLogout={handleLogout}
        onLogoutAll={handleLogoutAll}
        darkMode={darkMode}
      />

      {/* Settings Modal (2FA & Devices) */}
      <SettingsModal
        isOpen={isSettingsOpen}
        onClose={() => setIsSettingsOpen(false)}
        activeEmail={activeEmail}
        user={user}
        onUserUpdated={(u) => {
          setUser(u);
          setStoredUser(u);
        }}
        darkMode={darkMode}
        onToggleDarkMode={toggleDarkMode}
        initialTab={settingsInitialTab}
      />

      {/* Admin Panel Modal */}
      <AdminPanelModal
        isOpen={isAdminOpen && isMiracleAdmin}
        onClose={() => setIsAdminOpen(false)}
        currentUser={user}
      />
    </div>
  );
}
